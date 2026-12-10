/*
 * The Pixelhue panel supervisor.  ** PREVIEW **
 *
 * Holds one console link, feeds it a model of the switcher, and turns what it
 * reports back into writes. `core.js` beside this has the reasoning for the
 * model-and-intents shape; `ucenter.js` has the one for holding a socket open;
 * `server.js` puts it on the app as a plugin.
 *
 * ## It reads the switcher in bursts, and holds nothing open on it
 *
 * There is no store mirror in this process — `server/osc.js` says so and
 * refuses `preview`/`program` for exactly that reason. A panel needs rather
 * more than OSC does: screen names, input names, memory names, and, before
 * every source change, which preset letter is preview.
 *
 * All of it is read with `server/awj.js`'s `exchange()` — a burst of `get`s on
 * one connection, which is then closed. **This deliberately does not open a
 * subscription**, and that is not an oversight:
 *
 * - The rule in `awj.js` stands until something needs to beat it, and a
 *   refresh-on-demand panel does not.
 * - A letter read at the moment of the write is a fact about the device. A
 *   letter read from a mirror is our opinion of it, and the whole app is
 *   careful about that distinction.
 * - It costs one round trip per source change on a local network. That is
 *   cheaper than the class of bug a stale mirror produces.
 *
 * What this gives up is **live tally**: a memory recalled from the Web RCS, or
 * a take fired from the front panel, does not relight the console's keys until
 * the next refresh. That is the honest limit of the preview, it is written
 * down in `docs/PIXELHUE.md`, and closing it is what a scoped subscription
 * would be *for* — at which point `awj.js`'s argument has to be beaten
 * properly, in writing, the way `plugins/matrix-routing/routers/` did.
 */

import { EventEmitter } from 'node:events';
import { lookup } from 'node:dns/promises';

import { exchange, AWJ_PORT } from '../../server/awj.js';
import { ConsoleSwitcher, sentDetail } from '../../server/console-switcher.js';
import { UCenterLink } from './ucenter.js';
import { GridLink, letGoNote, levelled } from './grid-link.js';
import { SwitcherServer, facingAddress } from './switcher-server.js';
import { screensFrom, newSerial, newToken } from './switcher.js';
import {
  initialView as initialGridView, clampView, turnPage, gridCells, renderKey, pressIntent, pageMatches, wirePage,
  ROW_NAMES, LAYERS as LAYER_ROW, LONG_PRESS_MS,
} from './grid.js';
import { commandsFor } from '../../src/core/commands.js';
import { toAwj } from '../../src/core/paths.js';
import {
  businessModel, readIntent, writesFor, tbarWrites, Selection, commandName, CONSOLE_MODELS,
  linkFor, silentNote, MIDI_BINDINGS, readMidi, midiWrite, layerParam,
  stepLayer, companionLocation, backupRequest, SILENT_KEY_MODES, COMMAND, TAKE_CUT_MODES, takeCutNote, consoleModel, AREA,
} from './core.js';
import {
  mappedIntent, controlForKeyMode, controlById, actionOf, intentOf, resolvedMap,
} from './mapping.js';

export { CONSOLE_MODELS };

/* How much of a switcher to ask about. Bounded on purpose: these are `get`s in
   one burst, and a LivePremier has 24 screens and a thousand memory slots, of
   which a console with an eight-key bus wants the first few pages.

   Inputs and stills are not bounded that way: every one the vendor's source
   picker offers is kept, wherever it is numbered (`sourcesWanted` in
   `server/console-switcher.js` says why). Until 2026-11-05 this read IN_1 to
   IN_24 and a U5 mini on a bigger frame stopped there. A U5's model still
   publishes its own first 64 (`core.js`). */
const SCREENS = 24;
const INPUTS = 256;
const MEMORIES = 32;
const MASTERS = 32;
const LAYERS = 16;
const STILLS = 192;
/* A fader or encoder gesture with no move for this long is over; its history
   line is written then, not once per step. */
const GESTURE_IDLE_MS = 500;
/* A key that reports no command is only acted on when none followed it this
   long — SOURCE BACKUP shares its key with functions that do report one. */
const SILENT_KEY_WAIT_MS = 400;
/* An open page renews its claim to run page-side actions this often; a claim
   this old has lapsed (the page was closed). */
const RUNNER_LEASE_MS = 12000;
const HISTORY = 40;
/* The level each kind of history line is logged at; anything carrying an error is a warning. */
const NOTE_LEVEL = { starting: 'info', connected: 'info', disconnected: 'info', stopped: 'info', silent: 'warn', heard: 'info' };
/* A held key repeats about every 125 ms. A repeat after a gap this long is
   the start of a new hold. */
const REPEAT_GAP_MS = 400;

/* A console that has lost the model shows a panel with no labels. Noticing
   that and publishing again is bounded so two publishers on one UCenter cannot
   hammer each other: at most one republish in this window. */
const REPUBLISH_MIN_MS = 3000;
/* A key-state batch this long is a whole-panel redraw, not a key press. */
const FULL_REDRAW_KEYS = 40;
/* A T-bar stroke with no report for this long is over. */
const STROKE_IDLE_MS = 2000;

export class PixelhueSupervisor extends EventEmitter {
  #link = null;
  #config = null;
  #dialect = null;
  #facts = null;
  #names = new Set();
  #lastRepublish = 0;
  #republishTimer = null;
  /* Whether the model was last held back, for a mini bound to this app as its switcher (`refresh`). */
  #modelHeld = false;
  /* When Bind last bound the console to this app, this run: until its LCD app has read this
     app's screens since, the card asks for a restart. */
  #boundAt = null;
  /* The key grid let go while a console bound here starts (`#holdGrid`): {since, lcdFrom, timer}. */
  #gridHold = null;
  #stroke = null;
  #sourceKind = 'LIVE';
  #locked = false;
  #controls = new Map();
  #settings = {};
  #silentKeys = new Map();
  /* keyCode → keyMode for page 0 of the console's function areas, from its own
     key map: what the mapping page draws a U5's function block from (`layout.js`). */
  #keyModes = null;
  #keyDownAt = new Map();
  #lastCommandAt = 0;
  #lastInput = null;
  #runner = null;
  /* What the console shows on each key, as it last said: key code →
     `{text, state, page}`. The Pixelhue Mapping page draws from it. */
  #keys = new Map();
  #lastPress = null;
  #repeatAt = new Map();
  /* A U5 mini's key grid (`grid.js`, `grid-link.js`): the link, which page each
     row shows and whether SAVE TO / DEL is armed, what each key was last drawn
     as, and which keys are down. Null on a U5 or U5 Pro, which label their own. */
  #grid = null;
  #gridView = initialGridView();
  #gridDrawn = new Map();
  #gridDown = new Map();
  #drawing = false;
  #drawAgain = false;
  #gridError = null;
  /* Whether this link has ever reported TAKE (531) and CUT (532). On a mini
     nobody knows yet whether it will (`takeCutNote`). */
  #seen = { take: false, cut: false };
  #takeCutKeys = new Map();
  #takeCutSaid = false;
  /* A redraw once a take from the grid has had time to land, for the tally. */
  #settleTimer = null;
  /* A U5 mini's switcher, when this app plays it (`switcher.js`): the sockets, the host they
     answer, this app's address on its network, and what the mini's binding said when last read. */
  #switcher = null;
  #switcherHost = null;
  #switcherError = null;
  #facing = null;
  #binding = null;
  /* `{serial, token, previous}`, kept by `store`: who this app is to the console, and the
     binding Bind replaced, so Unbind can put it back. */
  #identity = null;
  #factsAt = 0;
  #factsReading = null;

  /**
   * @param {object} opts
   * @param {() => string|null} opts.deviceHost  the switcher, as the proxy knows it
   */
  constructor({
    deviceHost = () => null, awjPort = AWJ_PORT, log = () => {}, companion = () => null, settings = null,
    consolePort = null, grid = {}, switcher = {}, store = null,
  } = {}) {
    super();
    /* The switcher's socket options, for tests and the rig (`ports`, `bindAddress`, `pingMs`), and
       where its identity and the replaced binding are kept: `{load(), save(doc)}`, or null for none. */
    this.switcherOptions = switcher;
    this.store = store;
    this.deviceHost = deviceHost;
    /* For tests: the console's control port instead of the model's, and the
       key grid's link options (`port`, `reconnectMs`…) — as `awjPort` is. */
    this.consolePort = consolePort;
    this.gridOptions = grid;
    /* The Companion plugin's service, asked for per use: it may be switched
       on or off under a running panel. */
    this.companion = companion;
    /* Settings read per use. `apply` is only called for a change to the link
       fields (`pixelhueChanged`), so a transport change would never arrive. */
    this.settingsNow = settings;
    this.awjPort = awjPort;
    this.log = levelled(log);
    this.switcher = new ConsoleSwitcher({
      deviceHost: () => this.deviceHost(),
      awjPort,
      limits: { screens: SCREENS, inputs: INPUTS, memories: MEMORIES, masters: MASTERS, layers: LAYERS, stills: STILLS },
    });
    this.selection = new Selection();
    this.history = [];
  }

  /* --------------------------------------------------------------- lifecycle */

  /**
   * Bring the link into line with the settings. Idempotent and diff-based, the
   * same as `MatrixSupervisor.apply` — renaming nothing must not drop a panel
   * an operator is holding.
   */
  async apply(settings) {
    /* Transport and the rest are read per use, so a change to them needs no
       redial — only the link fields below do. */
    this.#settings = settings || {};
    const want = settings && settings.pixelhueEnabled && settings.pixelhueHost
      ? {
        host: settings.pixelhueHost,
        model: settings.pixelhueModel,
        /* Port, socket path and client type are the model's: a mini is not
           the same service as a U5, and does not answer the U5's path. */
        ...linkFor(settings.pixelhueModel),
        ...(this.consolePort ? { port: this.consolePort } : {}),
      }
      : null;
    const switcherWas = this.#switcher;
    await this.#applySwitcher(want);

    const same = want && this.#config
      && want.host === this.#config.host && want.port === this.#config.port
      && want.wsPath === this.#config.wsPath && want.clientType === this.#config.clientType;
    if (same) {
      this.#config = want;
      if (this.#switcher !== switcherWas && consoleModel(want.model).grid) void this.#readBinding();
      return this.describe();
    }

    const was = Boolean(this.#link);
    if (this.#link) { await this.#link.stop(); this.#link = null; }
    this.#releaseGrid({ start: false });
    if (this.#grid) { await this.#grid.stop(); this.#grid = null; }
    this.#config = want;
    this.selection.reset();
    this.#sourceKind = 'LIVE';
    this.#locked = false;
    this.#keys = new Map();
    this.#keyModes = null;
    this.#lastPress = null;
    this.#gridView = initialGridView();
    this.#gridDrawn = new Map();
    this.#gridDown = new Map();
    this.#seen = { take: false, cut: false };
    this.#takeCutKeys = new Map();
    this.#takeCutSaid = false;
    this.#binding = null;
    this.#modelHeld = false;
    /* "stopped" at every start of an app with no console is not news; one that was driving one is. */
    if (!want) { this.#note({ kind: 'stopped', quiet: !was }); return this.describe(); }

    const link = new UCenterLink({
      host: want.host, port: want.port, wsPath: want.wsPath, clientType: want.clientType, log: this.log,
    });
    this.#link = link;
    link.on('open', () => {
      this.#note({ kind: 'connected' });
      void this.#readKeyMap();
      /* The binding is read on every mini, mode on or off: a mini left bound to this app with the
         mode off is said on the card, with Unbind. And it is read BEFORE the first publish: a mini
         bound to this app as its switcher is handed no model (`refresh`). */
      void (async () => {
        if (consoleModel(want.model).grid) await this.#readBinding();
        await this.refresh();
      })();
    });
    link.on('close', () => this.#note({ kind: 'disconnected' }));
    /* An open socket that never hears a key: said in the history and the log,
       in words, because on a mini it is the next thing likely to go wrong. */
    link.on('silent', (q) => this.#note({ kind: 'silent', error: silentNote(want.model, q) }));
    link.on('heard', ({ after }) => this.#note({
      kind: 'noted', note: `key reports arriving — the first came ${Math.round(after / 1000)} s after the socket opened`,
    }));
    link.on('failure', (err) => this.#note({ kind: 'error', error: err.message }));
    link.on('command', (report) => { void this.#onCommand(report); });
    link.on('keystate', (items) => {
      this.#watchForWipe(items);
      this.#watchSilentKeys(items);
      this.#watchTakeCut(items);
      this.#mirrorKeys(items);
    });
    link.on('tbar', (report) => this.#onTbar(report));
    link.on('midi', (report) => this.#onMidi(report));
    link.start();
    this.#note({ kind: 'starting', host: want.host, port: want.port, model: want.model, url: link.wsUrl });
    /* A mini's bus keys are its LCD app's, not its control service's: this app
       draws them over the console's Companion surface instead (`grid.js`). */
    if (consoleModel(want.model).grid) this.#startGrid(want.host);
    return this.describe();
  }

  #startGrid(host) {
    const grid = new GridLink({ host, log: this.log, ...this.gridOptions });
    this.#grid = grid;
    this.#gridError = null;
    grid.on('open', () => {
      this.#gridError = null;
      this.#gridDrawn = new Map();
      this.#note({
        kind: 'connected',
        note: `drawing on the console's key grid (${grid.host}:${grid.port}) — switch each bus row to Companion with its `
          + 'area-switch key to see it; this takes the grid from the console\'s own Companion until it is let go',
      });
      void this.#drawGrid();
    });
    grid.on('close', ({ byConsole }) => {
      this.#note({
        kind: 'disconnected',
        note: byConsole ? 'the console closed the key grid connection' : 'the key grid connection dropped',
      });
      /* Most likely the console restarting: it must find its switcher's screens before the grid is taken again. */
      if (this.#playing()) this.#holdGrid();
    });
    grid.on('failure', (err) => {
      /* Once per cause: a console that is off would otherwise fill the history every 3 s. */
      if (err.message === this.#gridError) { this.log.debug(`key grid: ${err.message} (again)`); return; }
      this.#gridError = err.message;
      this.#note({ kind: 'error', error: `key grid: ${err.message}` });
    });
    grid.on('letgo', (info) => this.#note({ kind: 'error', error: letGoNote(info) }));
    grid.on('press', (key) => { void this.#onGridKey(key); });
    grid.start();
  }

  /*
   * ⚠️ **The key grid waits while a console bound here as its switcher starts.** With this app
   * connected to its 17100 grid as it starts, a mini's LCD app never picks up its switcher's
   * screens: it logs in to this app and polls, but never reads `screen/list-thumb`, its SCREEN
   * row stays empty and its TAKE goes nowhere. With the grid let go it reads them within 5 s,
   * and taking the grid afterwards does no harm (rig, 2026-11-06). So once the console is bound
   * here, a dropped grid (a console restarting, most likely) is let go until its LCD app has
   * read this app's screens. A console that only dropped the connection never reads them again,
   * so after GRID_HOLD_MS of its LCD app talking without reading them the grid is taken anyway.
   */
  #holdGrid() {
    if (this.#gridHold) return;
    const grid = this.#grid;
    this.#grid = null;
    if (grid) void grid.stop();
    const { gridHoldCheckMs = GRID_HOLD_CHECK_MS } = this.switcherOptions;
    this.#gridHold = { since: Date.now(), lcdFrom: null, timer: setInterval(() => this.#checkGridHold(), gridHoldCheckMs) };
    if (this.#gridHold.timer.unref) this.#gridHold.timer.unref();
    this.#note({
      kind: 'noted',
      note: 'key grid let go until the console has read this app’s screens: holding it while the console starts '
        + 'leaves its SCREEN row empty',
    });
    this.emit('activity', null);
  }

  #checkGridHold() {
    const hold = this.#gridHold;
    if (!hold) return;
    const { gridHoldMs = GRID_HOLD_MS, gridAfterScreensMs = GRID_AFTER_SCREENS_MS } = this.switcherOptions;
    const last = this.#switcher ? this.#switcher.last : null;
    const read = last && last.screens && last.screens.at >= hold.since ? last.screens : null;
    if (last && last.lcdAt && last.lcdAt >= hold.since && !hold.lcdFrom) hold.lcdFrom = last.lcdAt;
    if (read && Date.now() - read.at < gridAfterScreensMs) return;
    if (read || !this.#playing()) { this.#releaseGrid(); return; }
    if (hold.lcdFrom && Date.now() - hold.lcdFrom >= gridHoldMs) {
      this.#note({
        kind: 'noted',
        note: `the console has not read this app’s screens in ${Math.round(gridHoldMs / 1000)} s; taking the key grid back. `
          + 'If its SCREEN row is empty, restart the console',
      });
      this.#releaseGrid();
    }
  }

  /** End a hold, and take the grid again if this is still a mini's panel. */
  #releaseGrid({ start = true } = {}) {
    const hold = this.#gridHold;
    if (!hold) return;
    clearInterval(hold.timer);
    this.#gridHold = null;
    if (start && !this.#grid && this.#config && consoleModel(this.#config.model).grid) this.#startGrid(this.#config.host);
    this.emit('activity', null);
  }

  async stop() {
    clearTimeout(this.#settleTimer); this.#settleTimer = null;
    this.#releaseGrid({ start: false });
    await this.#stopSwitcher();
    if (this.#link) { await this.#link.stop(); this.#link = null; }
    if (this.#grid) { await this.#grid.stop(); this.#grid = null; }
    this.#config = null;
    this.selection.reset();
    clearTimeout(this.#republishTimer); this.#republishTimer = null;
    this.#endStroke();
  }

  /* ---------------------------------------- this app as a U5 mini's switcher */

  /**
   * Start, keep or stop the switcher this app plays for a U5 mini, so the
   * console's own TAKE and CUT keys come here (`switcher-server.js`). Only for a
   * mini, and only with `pixelhueSwitcher` on. Keyed by the console's host: the
   * console is the only peer it serves.
   */
  async #applySwitcher(want) {
    const host = want && consoleModel(want.model).grid && this.#settings.pixelhueSwitcher ? want.host : null;
    if (host && host === this.#switcherHost && this.#switcher) return;
    await this.#stopSwitcher();
    if (!host) return;
    this.#switcherHost = host;
    try {
      this.#identity = await this.#loadIdentity(true);
      const allowed = new Set(await addressesOf(host));
      const { facing = null, ports, bindAddress, pingMs } = this.switcherOptions;
      this.#facing = facing || await facingAddress(host).catch(() => null);
      const server = new SwitcherServer({
        allow: (ip) => allowed.has(ip),
        identity: () => this.#identity,
        screens: () => this.switcherScreens(),
        address: () => this.#facing,
        perform: (kind, ids, unknown) => this.consoleKey(kind, ids, unknown),
        log: this.log,
        ...(ports ? { ports } : {}),
        ...(bindAddress ? { bindAddress } : {}),
        ...(pingMs ? { pingMs } : {}),
      });
      this.#switcher = server;
      server.on('activity', () => this.emit('activity', null));
      server.on('login', (l) => {
        this.#note({ kind: 'connected', note: `the console logged in to this app as its switcher (${l && l.from ? l.from : host})` });
        void this.#readBinding();
      });
      server.on('screens', (r) => this.#note({
        kind: 'noted',
        note: `the console's LCD app read this app's ${r.count} screen${r.count === 1 ? '' : 's'}: its SCREEN keys select them now`,
      }));
      await server.start();
      const failed = [server.errors.http, server.errors.udp].filter(Boolean);
      if (failed.length) this.#note({ kind: 'error', error: `console TAKE/CUT: ${failed.join('; ')}` });
      else {
        this.#note({
          kind: 'starting',
          note: `answering as the console's switcher on ${this.#facing || 'this machine'} (TAKE/CUT, preview) — `
            + 'Bind on the Pixelhue card points the console at it',
        });
      }
    } catch (err) {
      this.#switcherError = err.message;
      this.#note({ kind: 'error', error: `console TAKE/CUT: ${err.message}` });
    }
  }

  async #stopSwitcher() {
    const server = this.#switcher;
    this.#switcher = null;
    this.#switcherHost = null;
    this.#switcherError = null;
    this.#facing = null;
    if (server) {
      server.removeAllListeners();
      await server.stop();
    }
  }

  /**
   * `{serial, token, previous}`: who this app is to the console, made once and
   * kept, so a restart does not strand a console holding the old token; and the
   * binding Bind replaced. Made only when the mode is turned on (`create`).
   */
  async #loadIdentity(create) {
    if (this.#identity) return this.#identity;
    const kept = this.store ? await this.store.load() : null;
    if (kept && /^LPP\d{9}$/.test(kept.serial || '') && kept.token) {
      this.#identity = { serial: kept.serial, token: kept.token, previous: kept.previous || null };
      return this.#identity;
    }
    if (!create) return null;
    this.#identity = { serial: newSerial(), token: newToken(), previous: null };
    if (this.store) await this.store.save(this.#identity);
    return this.#identity;
  }

  /**
   * The switcher's screens, as the console is told them. Its reads come
   * several times a second, so facts this young are reused and two reads at
   * once share one.
   */
  async switcherScreens() {
    if (!this.#facts || Date.now() - this.#factsAt > SWITCHER_FACTS_MS) {
      if (!this.#factsReading) this.#factsReading = this.readFacts().finally(() => { this.#factsReading = null; });
      try { await this.#factsReading; } catch (err) { if (!this.#facts) throw err; }
    }
    return screensFrom(this.#facts);
  }

  /**
   * The console's own TAKE or CUT, for the screens selected on its SCREEN keys.
   * Written as a TAKE or CUT from this app's own keys is (`#perform`, with the
   * lock), but for the console's screens, not this app's selection. What comes
   * back is what the console is answered: a refusal there shows nothing on the
   * console (`docs/PIXELHUE.md`), so the history is where it is said.
   */
  async consoleKey(kind, ids, unknown = []) {
    const name = `console ${kind.toUpperCase()}`;
    if (unknown.length) {
      this.#note({
        kind: 'noted', command: name,
        note: `left out screen ${unknown.join(', ')}: not one this app offered the console`,
      });
    }
    if (!ids.length) {
      this.#note({ kind: 'noted', command: name, note: 'refused — no screen of this switcher is selected on the console' });
      return { ok: false, error: 'no screen selected' };
    }
    if (!this.#dialect) {
      try { await this.readFacts(); } catch (err) {
        this.#note({ kind: 'error', command: name, error: err.message });
        return { ok: false, error: err.message };
      }
    }
    const result = await this.#perform({ kind }, name, { selected: ids });
    this.#settleGrid();
    return result || { ok: false, error: 'not sent' };
  }

  /**
   * Point the console at this app: keep what it was bound to, and the
   * addresses it searched, **before** writing anything, then add this app's
   * address and bind. A Bind on top of a kept binding keeps the first one, so
   * Unbind always goes back to what the console had before this app.
   *
   * The addresses are kept exactly as read. Until the rig run on 2026-11-06
   * they were kept without this app's own, and a console that already
   * searched it (the rig's did) lost it at Unbind.
   */
  async bindConsole() {
    const say = (error) => { this.#note({ kind: 'error', command: 'Bind', error }); return { ok: false, error }; };
    if (!this.#link) return say('no console is configured');
    if (!this.#switcher) return say('turn Console TAKE/CUT on first');
    if (!this.store) return say('this app has nowhere to keep the binding Bind replaces');
    const address = this.#facing;
    if (!address) return say(`no address on this machine faces ${this.#switcherHost}`);
    try {
      const identity = await this.#loadIdentity(true);
      const [bound, searched] = await Promise.all([this.#link.binding(), this.#link.deviceIps()]);
      const pair = (bound.list || [])[0] || {};
      const mini = pair.videoStationSn || await this.#link.nodeSerial();
      if (!mini) return say('the console did not say its own serial');
      if (!identity.previous) {
        const ours = pair.deviceSn === identity.serial;
        this.#identity = {
          ...identity,
          previous: {
            deviceSn: ours ? '' : String(pair.deviceSn || ''),
            videoStationSn: String(mini),
            ips: [...searched.ips],
            at: Date.now(),
          },
        };
        await this.store.save(this.#identity);
      }
      if (!searched.ips.includes(address)) await this.#link.setDeviceIps([...searched.ips, address]);
      await this.#link.setBinding(this.#identity.serial, mini);
      await this.#readBinding();
      if (!this.#binding || !this.#binding.ours) return say('the console was told, but still names another switcher');
      const was = this.#identity.previous.deviceSn;
      this.#boundAt = Date.now();
      /* It has to restart now, and must not find the grid held when it does. */
      this.#holdGrid();
      this.#note({
        kind: 'sent', command: 'Bind',
        note: `the console is bound to this app (${this.#identity.serial}); it was ${was ? `bound to ${was}` : 'bound to nothing'}, `
          + 'which Unbind puts back. Restart the console (switch it off and on): one bound while it runs keeps '
          + 'its SCREEN row empty until it restarts',
      });
      return { ok: true };
    } catch (err) {
      return say(err.message);
    }
  }

  /**
   * Put back what Bind replaced, read it back, and only then forget it. A
   * console rebound to another switcher since is left as it is. With nothing
   * kept, a console bound to this app is bound to nothing.
   */
  async unbindConsole() {
    const say = (error) => { this.#note({ kind: 'error', command: 'Unbind', error }); return { ok: false, error }; };
    if (!this.#link) return say('no console is configured');
    try {
      const identity = await this.#loadIdentity(false);
      const previous = identity && identity.previous;
      const [bound, searched] = await Promise.all([this.#link.binding(), this.#link.deviceIps()]);
      const pair = (bound.list || [])[0] || {};
      const ours = Boolean(identity) && pair.deviceSn === identity.serial;
      const mini = pair.videoStationSn || (previous && previous.videoStationSn) || await this.#link.nodeSerial();
      const address = this.#facing;

      if (!ours) {
        if (!previous) return say('the console is not bound to this app, and no binding is kept to put back');
        /* Someone bound it elsewhere since: theirs stands, and only an address Bind added goes. */
        if (address && searched.ips.includes(address) && !previous.ips.includes(address)) {
          await this.#link.setDeviceIps(searched.ips.filter((ip) => ip !== address));
        }
        await this.#forgetPrevious(identity);
        await this.#readBinding();
        this.#note({ kind: 'noted', command: 'Unbind', note: `the console is bound to ${pair.deviceSn || 'nothing'} now, not this app; left as it is` });
        return { ok: true };
      }

      /* With nothing kept, nobody knows whether this app's address was the console's own, so the
         addresses are left as they are and only the binding goes. */
      const want = previous || { deviceSn: '', videoStationSn: mini, ips: [...searched.ips] };
      await this.#link.setDeviceIps(want.ips);
      await this.#link.setBinding(want.deviceSn, want.videoStationSn || mini);
      const [after, ips] = await Promise.all([this.#link.binding(), this.#link.deviceIps()]);
      const back = (after.list || [])[0] || {};
      const same = String(back.deviceSn || '') === want.deviceSn && sameIps(ips.ips, want.ips);
      await this.#readBinding();
      if (!same) {
        return say(`the console did not take its old binding back (it names ${back.deviceSn || 'nothing'}); `
          + 'what it had is still kept — press Unbind again');
      }
      if (previous) await this.#forgetPrevious(identity);
      this.#boundAt = null;
      this.#releaseGrid();
      this.#note({ kind: 'sent', command: 'Unbind', note: `the console is bound to ${want.deviceSn || 'nothing'} again` });
      /* No longer its switcher: the console gets this app's model again. */
      void this.refresh();
      return { ok: true };
    } catch (err) {
      return say(err.message);
    }
  }

  async #forgetPrevious(identity) {
    this.#identity = { ...identity, previous: null };
    if (this.store) await this.store.save(this.#identity);
  }

  /** Which switcher the console names, and whether it is this app. */
  async #readBinding() {
    if (!this.#link) return;
    try {
      const identity = await this.#loadIdentity(false);
      const bound = await this.#link.binding();
      const pair = (bound.list || [])[0] || {};
      const deviceSn = String(pair.deviceSn || '');
      this.#binding = { deviceSn, ours: Boolean(identity && deviceSn && deviceSn === identity.serial), at: Date.now() };
    } catch (err) {
      this.#binding = { error: err.message, at: Date.now() };
    }
    this.emit('activity', null);
  }

  /** A take runs for its transition time: the grid's PGM / PVW is read again once it has had time to finish. */
  #settleGrid() {
    if (!this.#grid) return;
    clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => { this.#settleTimer = null; void this.#drawGrid(); }, TAKE_SETTLE_MS);
    if (this.#settleTimer.unref) this.#settleTimer.unref();
  }

  /* ------------------------------------------------------------- the switcher */

  /**
   * The switcher, read in two bursts (`server/console-switcher.js`, shared
   * with every console), with the input bus showing whichever kind of source
   * SIGNAL SOURCE last chose.
   */
  async readFacts() {
    const facts = await this.switcher.readFacts();
    this.#factsAt = Date.now();
    if (!facts.sourceKinds.includes(this.#sourceKind)) this.#sourceKind = 'LIVE';
    const { destinations, sources, presets, masters, layers, freeSlots, sourceKinds, deviceId } = facts;
    this.#dialect = facts.dialect;
    /* `masters` is drawn on a mini's key grid only; a U5's model has no bus for them. */
    this.#facts = {
      destinations, inputs: sources[this.#sourceKind], presets, masters: masters || [], layers, freeSlots, sourceKinds, deviceId,
    };
    return this.#facts;
  }

  /** The model for the facts in hand and the selection as it stands. */
  #modelFrom(facts) {
    return businessModel({
      ...facts,
      selection: {
        destinations: this.selection.list,
        layer: this.selection.layer,
        buffer: this.selection.buffer,
      },
    });
  }

  /** Read the switcher and hand the console a fresh model. */
  async refresh() {
    if (!this.#link) return null;
    try {
      const facts = await this.readFacts();
      const model = this.#modelFrom(facts);
      this.selection.restrict(model.screens.map((s) => s.uid));
      /* The grid does not wait on the publish: a mini draws from it, not from the model. */
      void this.#drawGrid();
      /*
       * ⚠️ A mini bound to this app as its switcher is handed no model. Its LCD app publishes
       * one itself, built from this app's screen list, and this app's would overwrite it: the
       * console's SCREEN row then selects nothing and its TAKE goes nowhere (rig, 2026-11-06).
       */
      if (this.#playing()) {
        if (!this.#modelHeld) {
          this.#modelHeld = true;
          this.#note({ kind: 'noted', note: 'not publishing a model: the console is bound to this app as its switcher, and its own LCD app publishes this app’s screens' });
        }
        return model;
      }
      this.#modelHeld = false;
      await this.#link.publish(model);
      this.#remember(model);
      await this.#bindControls();
      this.#note({
        kind: 'published',
        screens: model.screens.length,
        layers: model.layers.length,
        inputs: model.inputs.length,
        presets: model.presets.length,
      });
      return model;
    } catch (err) {
      this.#note({ kind: 'error', error: err.message });
      return null;
    }
  }

  /**
   * Bind the faders and encoders to this app. Without it UCenter drops their
   * moves; with it, each move arrives on tag 0x0010031c (see `MIDI_BINDINGS`).
   * Done on every publish, because the table is shared: PixelFlow binding its
   * own controls takes them away.
   */
  async #bindControls() {
    try {
      await this.#link.bindControls(MIDI_BINDINGS);
    } catch (err) {
      this.#note({ kind: 'error', error: `binding faders and encoders: ${err.message}` });
    }
  }

  /** The labels a panel showing our model carries — how a wipe is noticed. */
  #remember(model) {
    this.#names = new Set([...model.screens, ...model.inputs, ...model.presets]
      .map((o) => o.name).filter(Boolean));
  }

  /* The switcher reads below are `server/console-switcher.js`'s. */
  #read(paths) { return this.switcher.read(paths); }
  #readEach(ids, pathOf) { return this.switcher.readEach(ids, pathOf); }
  #fadedFor(ids) { return this.switcher.fadedFor(ids); }
  #freezeFor(ids) { return this.switcher.freezeFor(ids); }
  #lettersFor(ids) { return this.switcher.lettersFor(ids, this.selection.buffer); }

  /* ----------------------------------------------------------------- intents */

  async #onCommand(report) {
    const code = report && report.command;
    if (code) this.#lastCommandAt = Date.now();
    if (code === COMMAND.take) this.#seen.take = true;
    if (code === COMMAND.cut) this.#seen.cut = true;
    /* On a U5 the console keeps SAVE TO and DEL itself and reports 400 / 403.
       On a mini's key grid the memory keys are this app's, so it keeps them,
       from the console's own report of the key — if a mini reports it. */
    if (this.#grid && (code === COMMAND.presetSave || code === COMMAND.switchDel)) {
      const which = code === COMMAND.presetSave ? 'save' : 'del';
      this.#gridView = { ...this.#gridView, armed: this.#gridView.armed === which ? null : which };
      const word = which === 'save' ? 'SAVE TO' : 'DEL';
      this.#note({
        kind: 'noted', command: nameOf(code), code,
        note: this.#gridView.armed ? `${word} armed: the next memory key on the key grid ${which === 'save' ? 'stores' : 'deletes'}` : `${word} disarmed`,
      });
      void this.#drawGrid();
      return;
    }
    /* A function key goes through the mapping table (`mapping.js`); a bus
       key, a mode key and the rest are what the console says they are. */
    const mapped = mappedIntent(this.#current().pixelhueMap, code);
    if (mapped && mapped.repeat) {
      const now = Date.now();
      const last = this.#repeatAt.get(mapped.control) || 0;
      this.#repeatAt.set(mapped.control, now);
      if (now - last < REPEAT_GAP_MS) return;
    }
    const intent = mapped || readIntent(report);
    if (!intent) {
      this.#note({ kind: 'ignored', command: nameOf(code), code });
      return;
    }
    await this.#perform(intent, code);
  }

  /**
   * Act on one intent. `code` is the command that asked for it, or the name
   * of a key that reports none (MVR, SOURCE BACKUP) — it is only ever used to
   * say, in the history, which key did this.
   *
   * `selected` is a selection made somewhere else, used instead of this
   * app's and left out of it: the console's own SCREEN row, for a TAKE or CUT
   * that came here as its switcher (`consoleKey`).
   *
   * Resolves `{ok, error}` for an intent that writes or is refused, which the
   * switcher answers the console with; nothing for the rest.
   */
  async #perform(intent, code, { selected = null } = {}) {
    if (intent.kind === 'none') {
      const c = intent.control && controlById(intent.control);
      this.#note({ kind: 'noted', command: nameOf(code), code, note: `${c ? c.label : 'that key'} is mapped to nothing` });
      return;
    }

    /* LOCK PANEL (a long press) latches; while it is on, the panel changes
       nothing but the lock. */
    if (intent.kind === 'lock') {
      this.#locked = !this.#locked;
      this.#note({ kind: 'noted', command: nameOf(code), code, note: this.#locked ? 'panel locked' : 'panel unlocked' });
      return;
    }
    if (this.#locked) {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: 'ignored — the panel is locked' });
      return { ok: false, error: 'ignored — the panel is locked' };
    }

    if (intent.kind === 'sourceType') {
      const kinds = (this.#facts && this.#facts.sourceKinds) || ['LIVE'];
      const next = kinds[(kinds.indexOf(this.#sourceKind) + 1) % kinds.length] || 'LIVE';
      this.#sourceKind = next;
      this.#note({ kind: 'noted', command: nameOf(code), code, note: `input bus shows ${next.toLowerCase()} sources` });
      void this.refresh();
      return;
    }

    if (intent.kind === 'transport') { await this.#transport(intent.action, code); return; }
    if (intent.kind === 'page') { this.#toPage({ type: intent.type, paths: intent.paths }, intent.what, code); return; }
    if (intent.kind === 'inputBackup') { this.#openBackup(code); return; }
    if (intent.kind === 'companion') { await this.#pressCompanion(intent.location, code, 'Companion'); return; }
    if (intent.kind === 'layerStep') { this.#stepLayer(intent.to, code); return; }
    if (intent.kind === 'source' && this.#sourceKind === 'LIVE' && intent.input) this.#lastInput = intent.input;

    if (!selected && !this.selection.accepts(intent)) {
      this.#note({
        kind: 'noted',
        command: commandName(code),
        code,
        note: `refused — ${intent.destination || 'that screen'} is not one this app published`,
      });
      return;
    }

    const before = this.selection.describe();
    if (!selected) this.selection.apply(intent);
    const selectionMoved = JSON.stringify(before) !== JSON.stringify(this.selection.describe());
    const chosen = selected || this.selection.list;

    let action = intent;
    if (intent.kind === 'store' && !intent.slot) {
      /* SAVE TO on an EMPTY key reports no slot; the next free one is used
         and named, so the new memory shows on the bus. */
      const slot = this.#facts && this.#facts.freeSlots && this.#facts.freeSlots[0];
      if (!slot) {
        this.#note({ kind: 'noted', command: nameOf(code), code, note: `refused — no free memory slot in 1–${MEMORIES}` });
        return;
      }
      action = { ...intent, slot, label: `Memory ${slot}` };
    }

    let letters = new Map();
    let faded = new Map();
    let freeze = new Map();
    let times = new Map();
    let copyModes = new Map();
    try {
      if (intent.kind === 'source') letters = await this.#lettersFor(chosen);
      if (intent.kind === 'ftb' && this.#dialect) faded = await this.#fadedFor(chosen);
      if (intent.kind === 'freeze' && this.#dialect) freeze = await this.#freezeFor(chosen);
      if (intent.kind === 'time' && this.#dialect) times = await this.#readEach(chosen, (id) => this.#dialect.fadeTimePath(id));
      if (intent.kind === 'swap' && this.#dialect && this.#dialect.copyModePath) {
        copyModes = await this.#readEach(chosen, (id) => this.#dialect.copyModePath(id));
      }
    } catch (err) {
      this.#note({ kind: 'error', command: nameOf(code), code, error: err.message });
      return { ok: false, error: err.message };
    }

    const { writes, note } = writesFor(action, {
      dialect: this.#dialect,
      commands: commandsFor(this.#dialect),
      selected: chosen,
      layer: this.selection.layer,
      buffer: this.selection.buffer,
      letterFor: (id) => letters.get(id) || null,
      fadedOf: (id) => (faded.has(id) ? faded.get(id) : null),
      freezeOf: (id) => freeze.get(id) || null,
      timeOf: (id) => (times.has(id) ? Number(times.get(id)) : null),
      copyModeOf: (id) => (copyModes.has(id) ? copyModes.get(id) : null),
      sourceKind: this.#sourceKind,
    });

    if (!writes.length) {
      const picked = SELECTS.has(intent.kind) && selectionMoved
        ? `selected ${this.selection.list.join(' ') || 'nothing'}, layer ${this.selection.layer}` : note;
      this.#note({ kind: 'noted', command: nameOf(code), code, note: picked });
      if (selectionMoved) void this.#republish();
      return { ok: false, error: note };
    }

    const host = this.deviceHost();
    if (!host) {
      this.#note({ kind: 'error', command: nameOf(code), code, error: 'no switcher configured' });
      return { ok: false, error: 'no switcher configured' };
    }
    let result;
    try {
      await exchange({
        host,
        port: this.awjPort,
        messages: writes.map((w) => ({ op: 'replace', path: toAwj(w.path), value: w.value })),
      });
      this.#note({ kind: 'sent', command: nameOf(code), code, note, writes: writes.length, sent: sentDetail(writes) });
      result = { ok: true };
    } catch (err) {
      this.#note({ kind: 'error', command: nameOf(code), code, error: err.message });
      result = { ok: false, error: err.message };
    }
    /* A new memory, or an FTB / freeze lamp, is device state the model has to
       be read again for; a selection change only needs the model re-sent. */
    if (REREAD.has(intent.kind)) void this.refresh();
    else if (selectionMoved) void this.#republish();
    return result;
  }

  /* ------------------------------------------------------------ the T-bar */

  /**
   * One report from the lever. Where each selected destination rests is read
   * once, at the start of the stroke (`tbarWrites` says why); after that each
   * report becomes a write, one in flight at a time and the newest winning, so
   * a lever moved fast does not queue a backlog of stale positions.
   */
  #onTbar(report) {
    if (!this.#dialect || !this.selection.list.length) return;
    if (!this.#stroke) {
      this.#stroke = { ids: this.selection.list, rests: null, pending: null, busy: false, timer: null };
      void this.#readRests(this.#stroke);
    }
    const stroke = this.#stroke;
    stroke.pending = report;
    clearTimeout(stroke.timer);
    stroke.timer = setTimeout(() => this.#endStroke(), STROKE_IDLE_MS);
    if (stroke.timer.unref) stroke.timer.unref();
    void this.#pumpTbar();
  }

  async #readRests(stroke) {
    try {
      stroke.rests = await this.switcher.restsFor(stroke.ids);
      this.#note({ kind: 'noted', command: 'tbar', note: `T-bar stroke on ${stroke.ids.join(' ')}` });
    } catch (err) {
      this.#note({ kind: 'error', command: 'tbar', error: err.message });
      this.#endStroke();
      return;
    }
    void this.#pumpTbar();
  }

  async #pumpTbar() {
    const stroke = this.#stroke;
    if (!stroke || stroke.busy || !stroke.rests || !stroke.pending) return;
    const report = stroke.pending;
    stroke.pending = null;
    stroke.busy = true;
    const { writes, progress } = tbarWrites(report, {
      dialect: this.#dialect,
      selected: stroke.ids,
      restOf: (id) => stroke.rests.get(id) ?? null,
    });
    try {
      if (writes.length) {
        stroke.lastSent = sentDetail(writes);
        await exchange({
          host: this.deviceHost(),
          port: this.awjPort,
          messages: writes.map((w) => ({ op: 'replace', path: toAwj(w.path), value: w.value })),
        });
      }
    } catch (err) {
      this.#note({ kind: 'error', command: 'tbar', error: err.message });
    }
    stroke.busy = false;
    if (progress >= 1) {
      this.#note({
        kind: 'sent', command: 'tbar', note: `T-bar completed on ${stroke.ids.join(' ')}`, sent: stroke.lastSent || [],
      });
      this.#endStroke();
      return;
    }
    if (stroke.pending) void this.#pumpTbar();
  }

  #endStroke() {
    if (!this.#stroke) return;
    clearTimeout(this.#stroke.timer);
    this.#stroke = null;
  }

  /* ------------------------------------------------ page-side actions */

  /**
   * Take the lease on page-side actions — opening a page, the cue stack.
   * Every open page claims every few seconds; the first to claim keeps it
   * while it keeps claiming, and only it acts, so two open tabs do not fire
   * GO twice. Answers who holds it.
   */
  claimRunner(id) {
    const now = Date.now();
    if (!id) return this.#runner ? this.#runner.id : null;
    if (!this.#runner || this.#runner.id === id || now - this.#runner.at > RUNNER_LEASE_MS) {
      this.#runner = { id: String(id), at: now };
    }
    return this.#runner.id;
  }

  /** Hand an action to the page holding the lease, or say there is none. */
  #toPage(payload, what, code) {
    const r = this.#runner;
    if (!r || Date.now() - r.at > RUNNER_LEASE_MS) {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: `refused — no page is open to ${what}` });
      return false;
    }
    this.emit('page', { ...payload, runner: r.id });
    this.#note({ kind: 'sent', command: nameOf(code), code, note: `${what} (in the open page)` });
    return true;
  }

  #current() {
    return (this.settingsNow && this.settingsNow()) || this.#settings;
  }

  async #transport(action, code) {
    const st = this.#current();
    const target = st.pixelhueTransport || 'cues';
    if (target === 'off') {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: `cue ${action} — transport is off` });
      return;
    }
    if (target === 'companion') {
      const loc = companionLocation(action, st.pixelhueCompanionPage ?? 1, st.pixelhueCompanionRow ?? 0);
      await this.#pressCompanion(loc, code, `cue ${action}`);
      return;
    }
    this.#toPage({ type: 'transport', action }, `cue ${action}`, code);
  }

  /** One Companion button, through the Companion plugin's server. */
  async #pressCompanion(loc, code, what) {
    const svc = this.companion();
    if (!svc || !loc) {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: `${what} — the Companion plugin is off` });
      return;
    }
    const where = `${loc.pageNumber}/${loc.row}/${loc.column}`;
    try {
      const r = await svc.press([loc]);
      if (r && r.ok) this.#note({ kind: 'sent', command: nameOf(code), code, note: `${what} → Companion button ${where}` });
      else this.#note({ kind: 'error', command: nameOf(code), code, error: `Companion ${where}: ${(r && r.error) || 'refused'}` });
    } catch (err) {
      this.#note({ kind: 'error', command: nameOf(code), code, error: `Companion: ${err.message}` });
    }
  }

  /** The backup menu of the last input pressed on the panel, in the open page. */
  #openBackup(code) {
    const ask = backupRequest({ dialect: this.#dialect, input: this.#lastInput });
    if (!ask.payload) {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: ask.note });
      return;
    }
    this.#toPage(ask.payload, ask.what, code);
  }

  /** LAYER UP / DOWN: the selected layer moves through the active screen's. */
  #stepLayer(to, code) {
    const active = this.selection.list[this.selection.list.length - 1];
    if (!active) {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: 'no screen selected on the panel' });
      return;
    }
    const fitted = ((this.#facts && this.#facts.layers) || []).filter((l) => l.destination === active).map((l) => l.key);
    const next = stepLayer(fitted, this.selection.layer, to);
    if (!next) {
      this.#note({ kind: 'noted', command: nameOf(code), code, note: `${active} has no layers to step through` });
      return;
    }
    const moved = next !== this.selection.layer;
    this.selection.layer = next;
    this.#note({ kind: 'noted', command: nameOf(code), code, note: `layer ${next} of ${active} selected` });
    if (moved) void this.#republish();
  }

  /* ----------------------------------------- keys that report nothing */

  /** Which keys are MVR and SOURCE BACKUP on this console, from its own key map. */
  async #readKeyMap() {
    const model = CONSOLE_MODELS.find((m) => m.id === (this.#config && this.#config.model));
    if (!this.#link || !model || !model.modelId) return;
    try {
      const json = await this.#link.keyMap(model.modelId);
      const keys = new Map();
      const takeCut = new Map();
      const modes = {};
      for (const area of (json.data && json.data.areaList) || []) {
        for (const k of area.keyList || []) {
          const control = SILENT_KEY_MODES[k.keyMode] && controlForKeyMode(k.keyMode);
          if (control) keys.set(Number(k.keyCode), control.id);
          if (TAKE_CUT_MODES[k.keyMode]) takeCut.set(Number(k.keyCode), TAKE_CUT_MODES[k.keyMode]);
          if (Number(area.areaType) === AREA.custom && Number(k.pageIndex) === 0) modes[Number(k.keyCode)] = Number(k.keyMode);
        }
      }
      this.#silentKeys = keys;
      this.#takeCutKeys = takeCut;
      this.#keyModes = modes;
    } catch (err) {
      this.#note({ kind: 'error', error: `reading the console's key map: ${err.message}` });
    }
  }

  #watchSilentKeys(items) {
    if (!Array.isArray(items) || items.length !== 1 || !this.#silentKeys.size) return;
    const { key, state } = items[0] || {};
    const id = this.#silentKeys.get(Number(key));
    if (!id || (state !== 0 && state !== 1)) return;
    if (state === 0) { this.#keyDownAt.set(key, Date.now()); return; }
    const downAt = this.#keyDownAt.get(key) || Date.now();
    setTimeout(() => {
      if (this.#lastCommandAt >= downAt) return;
      const control = controlById(id);
      const action = actionOf(this.#current().pixelhueMap, control);
      const intent = intentOf(action);
      if (intent) void this.#perform({ ...intent, control: id, mapping: action }, control.label);
    }, SILENT_KEY_WAIT_MS).unref?.();
  }

  /**
   * TAKE or CUT pressed on the console with no take or cut reported after it.
   * On a U5 that never happens. On a mini it is the one way to know, rather
   * than guess, that the console kept the key to itself: its LCD app runs TAKE
   * and CUT against a Pixelhue switcher it is bound to (`docs/PIXELHUE.md`).
   * Said once per press, in words, and nothing is sent.
   */
  #watchTakeCut(items) {
    if (!Array.isArray(items) || items.length !== 1 || !this.#takeCutKeys.size) return;
    const { key, state } = items[0] || {};
    const which = this.#takeCutKeys.get(Number(key));
    if (!which || (state !== 0 && state !== 1)) return;
    if (state === 0) { this.#keyDownAt.set(key, Date.now()); return; }
    const downAt = this.#keyDownAt.get(key) || Date.now();
    setTimeout(() => {
      if (this.#lastCommandAt >= downAt) return;
      /* Bound to this app, the key came here as a take or cut (`consoleKey`), which said so. */
      if (this.#playing()) return;
      this.#note({
        kind: 'noted', command: which, code: which,
        note: `${which.toUpperCase()} pressed on the console (key ${key}), but the console reported no ${which} command `
          + `(${which === 'take' ? 531 : 532}) to this app, so nothing was sent to the switcher. ${takeCutNote(this.#config && this.#config.model)}`,
      });
    }, SILENT_KEY_WAIT_MS).unref?.();
  }

  /* ----------------------------------------------- faders and encoders */

  /**
   * One move of a bound fader or encoder. Each control keeps one write in
   * flight: a fader's newest position wins, an encoder's detents add up while
   * a write is out. The history gets one line per gesture, when it stops.
   */
  #onMidi(report) {
    if (this.#locked || !this.#dialect) return;
    const move = readMidi(report);
    if (!move) return;
    const key = `${move.control}.${move.index}`;
    if (actionOf(this.#current().pixelhueMap, key) === 'none') return;
    let c = this.#controls.get(key);
    if (!c) { c = { busy: false, pending: null, ticks: 0, last: null, timer: null }; this.#controls.set(key, c); }
    if (move.control === 'fader') c.pending = move;
    else { c.ticks += move.ticks; c.pending = { ...move, ticks: c.ticks }; }
    clearTimeout(c.timer);
    c.timer = setTimeout(() => {
      if (c.last) this.#note({ kind: 'sent', command: key, note: c.last.note, sent: c.last.sent });
      c.last = null;
    }, GESTURE_IDLE_MS);
    if (c.timer.unref) c.timer.unref();
    void this.#pumpControl(c);
  }

  async #pumpControl(c) {
    if (c.busy || !c.pending) return;
    const move = c.pending;
    c.pending = null;
    if (move.control === 'encoder') c.ticks = 0;
    c.busy = true;
    try {
      const destination = this.selection.list[this.selection.list.length - 1];
      if (!destination) return;
      const letters = await this.#lettersFor([destination]);
      const letter = letters.get(destination);
      const action = actionOf(this.#current().pixelhueMap, `${move.control}.${move.index}`);
      let current;
      if (move.control === 'encoder') {
        const spec = layerParam(this.#dialect, action);
        if (spec && letter) {
          const path = this.#dialect.layerParamPath(destination, letter, this.selection.layer, spec.path);
          const got = await this.#read([path]);
          current = Number(got.get(toAwj(path)));
        }
      }
      const w = midiWrite(move, {
        dialect: this.#dialect, destination, letter, layer: this.selection.layer, current, action,
      });
      if (!w.path) { c.last = { note: w.note, sent: [] }; return; }
      await exchange({
        host: this.deviceHost(),
        port: this.awjPort,
        messages: [{ op: 'replace', path: toAwj(w.path), value: w.value }],
      });
      c.last = { note: w.note, sent: sentDetail([w]) };
    } catch (err) {
      this.#note({ kind: 'error', command: `${move.control}.${move.index}`, error: err.message });
    } finally {
      c.busy = false;
      if (c.pending) void this.#pumpControl(c);
    }
  }

  /* ------------------------------------------------------ the key mirror */

  /**
   * What each key shows, for the Mapping page to draw. A one-key batch with
   * state 0 or 1 is a press (down / up), not a lamp, so it is kept apart —
   * the page lights the key it names for a moment.
   */
  #mirrorKeys(items) {
    if (!Array.isArray(items) || !items.length) return;
    if (items.length === 1 && (items[0].state === 0 || items[0].state === 1)) {
      if (items[0].state === 0) {
        this.#lastPress = { key: Number(items[0].key), at: Date.now() };
        this.emit('activity', null);
      }
      return;
    }
    for (const k of items) {
      if (!k || !Number.isFinite(Number(k.key))) continue;
      this.#keys.set(Number(k.key), { text: k.text || '', state: k.state, page: k.page });
    }
    this.emit('activity', null);
  }

  /* ---------------------------------------------------- a mini's key grid */

  #gridCtx(tally = null) {
    return {
      facts: this.#facts, selection: this.selection, view: this.#gridView, sourceKind: this.#sourceKind, tally,
    };
  }

  /**
   * Draw what changed on a mini's key grid. One pass at a time and the newest
   * wins, as the EC panel paints. The input row's tally is read for the active
   * screen's selected layer on each pass — a snapshot, like every lamp here.
   */
  async #drawGrid() {
    const grid = this.#grid;
    if (!grid || !grid.state.connected || !this.#facts) return;
    if (this.#drawing) { this.#drawAgain = true; return; }
    this.#drawing = true;
    try {
      do {
        this.#drawAgain = false;
        const active = this.selection.list[this.selection.list.length - 1];
        let tally = null;
        if (active && this.switcher.dialect) {
          try {
            tally = (await this.switcher.tallyFor([active], this.selection.layer)).get(active) || null;
          } catch { /* no tally is drawn as no tally */ }
        }
        const ctx = this.#gridCtx(tally);
        this.#gridView = clampView(this.#gridView, ctx);
        ctx.view = this.#gridView;
        const changed = gridCells(ctx).filter((c) => this.#gridDrawn.get(`${c.row},${c.column}`) !== c.sig);
        if (!changed.length) continue;
        const keys = changed.map((c) => ({ row: c.row, column: c.column, page: c.page, png: renderKey(c.face) }));
        if (!grid.draw(keys)) break;
        for (const c of changed) this.#gridDrawn.set(`${c.row},${c.column}`, c.sig);
      } while (this.#drawAgain);
    } catch (err) {
      this.#note({ kind: 'error', error: `drawing the key grid: ${err.message}` });
    } finally {
      this.#drawing = false;
    }
  }

  /**
   * A key on a mini's grid. Acted on at the release, which is when a long
   * press can be told from a short one, the way the console's own screen
   * keys are. What it does is `grid.js`'s; what it writes is `#perform`'s,
   * exactly as a U5's bus key.
   */
  async #onGridKey({ row, column, page, pressed }) {
    const at = `${row},${column}`;
    if (pressed) { this.#gridDown.set(at, Date.now()); return; }
    const downAt = this.#gridDown.get(at);
    this.#gridDown.delete(at);
    const held = downAt ? Date.now() - downAt : 0;
    const name = `grid ${ROW_NAMES[row] || `row ${row}`} ${column + 1}`;
    if (!this.#facts) { this.#note({ kind: 'noted', command: name, note: 'the switcher has not been read yet' }); return; }
    if (!pageMatches(this.#gridView, row, page)) {
      this.#note({
        kind: 'noted', command: name,
        note: `refused — the console says that key was on page ${page} of the ${ROW_NAMES[row]} row, which this app `
          + `has since redrawn as page ${wirePage(this.#gridView, row)}; press it again`,
      });
      return;
    }
    const ctx = this.#gridCtx();
    const intent = pressIntent(row, column, ctx, { long: held >= LONG_PRESS_MS });
    if (intent.kind === 'none') { this.#note({ kind: 'noted', command: name, note: intent.why }); return; }
    if (intent.kind === 'page') {
      this.#gridView = turnPage(this.#gridView, row, intent.delta, ctx);
      this.#note({ kind: 'noted', command: name, note: `${ROW_NAMES[row]} row on page ${wirePage(this.#gridView, row)}` });
      void this.#drawGrid();
      return;
    }
    if (intent.kind === 'store' || intent.kind === 'deletePreset') this.#gridView = { ...this.#gridView, armed: null };
    const activeBefore = this.selection.list[this.selection.list.length - 1];
    await this.#perform(intent, name);
    const active = this.selection.list[this.selection.list.length - 1];
    if (active !== activeBefore) {
      /* A new active screen brings its own layers: their row starts on its first page. */
      const pages = [...this.#gridView.pages];
      pages[LAYER_ROW] = 0;
      this.#gridView = { ...this.#gridView, pages };
    }
    if (active && !this.#takeCutSaid && !(this.#seen.take && this.#seen.cut)) {
      this.#takeCutSaid = true;
      this.#note({ kind: 'noted', command: name, note: takeCutNote(this.#config && this.#config.model, { switcher: this.#playing() }) });
    }
    void this.#drawGrid();
    if (intent.kind === 'take' || intent.kind === 'cut') this.#settleGrid();
  }

  /* ------------------------------------------------------ a wiped console */

  /**
   * ⚠️ The console's UCenter drops a published model when another PixelFlow
   * client connects — a whole-panel key-state redraw arrives with every label
   * gone — and says nothing to the publisher. Found 2026-09-23 by reloading
   * the virtual U5. So a whole-panel redraw carrying none of our labels means
   * publish again; bounded, because two publishers on one UCenter would
   * otherwise take turns forever.
   */
  #watchForWipe(items) {
    /* Bound to this app as its switcher, the console's own LCD app publishes, and a redraw of its
       model carries none of our labels by design: publishing again would fight it. */
    if (this.#playing()) return;
    if (!Array.isArray(items) || items.length < FULL_REDRAW_KEYS || !this.#names.size) return;
    if (items.some((k) => k && this.#names.has(k.text))) return;
    if (this.#republishTimer) return;
    const wait = Math.max(500, this.#lastRepublish + REPUBLISH_MIN_MS - Date.now());
    this.#republishTimer = setTimeout(() => {
      this.#republishTimer = null;
      this.#lastRepublish = Date.now();
      this.#note({ kind: 'noted', note: 'the console dropped the model; publishing it again' });
      void this.refresh();
    }, wait);
    if (this.#republishTimer.unref) this.#republishTimer.unref();
  }

  /** Re-send the model so the panel's lamps agree with the selection we hold. */
  async #republish() {
    if (!this.#link || !this.#facts || this.#playing()) return;
    void this.#drawGrid();
    try {
      const model = this.#modelFrom(this.#facts);
      await this.#link.publish(model);
      this.#remember(model);
    } catch (err) {
      this.#note({ kind: 'error', error: err.message });
    }
  }

  /* -------------------------------------------------------------- reporting */

  #note(entry) {
    const full = { at: Date.now(), ...entry };
    this.history.unshift(full);
    if (this.history.length > HISTORY) this.history.length = HISTORY;
    /* The card keeps the last few; the log keeps them all, in the card's words. Keys pressed
       are debug: a show presses hundreds, and what a report needs is when the links came and went. */
    const words = [entry.command, entry.note || entry.error || entry.kind].filter(Boolean).join(' — ');
    const level = entry.error ? 'warn' : (!entry.quiet && NOTE_LEVEL[entry.kind]) || 'debug';
    this.log[level](`panel: ${words}`);
    this.emit('activity', full);
  }

  describe() {
    return {
      preview: true,
      configured: !!this.#config,
      model: this.#config ? this.#config.model : null,
      host: this.#config ? this.#config.host : null,
      port: this.#config ? this.#config.port : null,
      /* The words for `link.silent`, so the card and the history agree. */
      silent: this.#link && this.#link.state.silent && this.#config
        ? silentNote(this.#config.model, this.#link.state.silent) : null,
      platform: this.#dialect ? this.#dialect.name : null,
      link: this.#link ? this.#link.state : null,
      selection: this.selection.describe(),
      sourceKind: this.#sourceKind,
      locked: this.#locked,
      transport: this.#current().pixelhueTransport || 'cues',
      runner: this.#runner && Date.now() - this.#runner.at <= RUNNER_LEASE_MS ? this.#runner.id : null,
      history: this.history.slice(0, 12),
      map: resolvedMap(this.#current().pixelhueMap),
      keys: Object.fromEntries(this.#keys),
      keyModes: this.#keyModes,
      lastPress: this.#lastPress,
      /* A mini's key grid, and whether this console has ever reported TAKE / CUT. */
      grid: this.#grid ? {
        ...this.#grid.state,
        letGo: this.#grid.state.letGo ? { ...this.#grid.state.letGo, note: letGoNote(this.#grid.state.letGo) } : null,
        pages: this.#gridView.pages.map((p) => p + 1),
        armed: this.#gridView.armed,
      } : this.#gridHold ? { connected: false, held: true, since: this.#gridHold.since } : null,
      takeCut: this.#grid || this.#gridHold ? { ...this.#seen, note: takeCutNote(this.#config && this.#config.model, { switcher: this.#playing() }) } : null,
      /* This app as a mini's switcher: off (null) unless the mode is on, but the binding is read
         on every mini, so a console left bound here with the mode off can be said and undone. */
      switcher: this.#switcher ? {
        ...this.#switcher.describe(),
        address: this.#facing,
        serial: this.#identity ? this.#identity.serial : null,
        error: this.#switcherError,
        boundAt: this.#boundAt,
        modelHeld: this.#modelHeld,
      } : null,
      binding: this.#binding ? { ...this.#binding, kept: Boolean(this.#identity && this.#identity.previous) } : null,
    };
  }

  /** Whether the console's own TAKE and CUT come here: the mode on, and the console bound to this app. */
  #playing() {
    return Boolean(this.#switcher && this.#binding && this.#binding.ours);
  }

}

/** A command's name for the history, or a silent key's own name. */
function nameOf(code) {
  return typeof code === 'string' ? code : commandName(code);
}

/* Intents after which the model must be read again, not just re-sent. */
const REREAD = new Set(['store', 'ftb', 'freeze', 'time', 'swap', 'deletePreset']);
/* How long after a TAKE or CUT on a mini's grid its tally is read again. */
const TAKE_SETTLE_MS = 1500;
/* The console reads its switcher's screens several times a second; facts this young answer it. */
const SWITCHER_FACTS_MS = 10000;
/* The key grid held while a console bound here starts (`#holdGrid`): checked this often, taken
   again this long after its LCD app has read the screens, and taken anyway once its LCD app has
   talked this long without reading them (it reads them within 5 s of starting, in the rig). */
const GRID_HOLD_CHECK_MS = 1000;
const GRID_AFTER_SCREENS_MS = 1500;
const GRID_HOLD_MS = 30000;

/** The IPv4 addresses a host names: the console's, which the switcher serves and nobody else. */
async function addressesOf(host) {
  try {
    const found = await lookup(host, { all: true, family: 4 });
    return found.length ? found.map((a) => a.address) : [host];
  } catch {
    return [host];
  }
}

const sameIps = (a, b) => a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',');
/* Intents that only move the panel's selection. */
const SELECTS = new Set(['select', 'activate', 'unselect', 'selectLayer']);

export const portFor = (model) => linkFor(model).port;
