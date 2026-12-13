/*
 * Console — the command line, inside Web RCS.
 *
 * Four languages on one line, and which one a line is written in is settled
 * before anything is sent. The default is to work it out from the line's own
 * shape; Settings can pin it to one, and any line may declare its own with a
 * leading word.
 *
 *   Recall Screen 1 Memory 5                                        Mynah
 *   R Sc 1 Th 4 Me 5 Pre
 *   AWJ DeviceObject/$screenAuxGroup/@items/S1/control/@props/xTake = true
 *   {"path":["device","screenAuxGroupList",…],"value":true}         JSON
 *   /lp/screen/1/take                                               OSC
 *
 * Mynah is the language for driving a show. The other three are for the times
 * a show is not going well — a path out of a packet capture, a frame out of a
 * browser's network panel, an address a lighting desk is already sending —
 * each of which an operator already has in front of them, and translating one
 * by hand costs a typo on a live frame.
 *
 * ## This panel owns no grammar
 *
 * Every token, rule and device path comes from `../vendor/mynah-lang.mjs`,
 * which is mynah's own build output — all four languages, not just the first.
 * This file is a front-end: it collects keystrokes, shows what the parser
 * thinks, and hands compiled ops to the session. If a command means the wrong
 * thing, the fix is in mynah.
 *
 * That matters more than it sounds. Mynah's compiler and this repo's `CMD`
 * builder were derived independently, and they emit **byte-identical** store
 * paths for the commands both know — `Take Screen 1` and
 * `Recall Screen 1 Memory 5` agree segment for segment. Two independent
 * derivations agreeing is the strongest evidence either is right, and it is
 * only true while nobody re-types the grammar here. The same holds on Midra
 * 4K: mynah's `MIDRA` platform and this repo's `core/dialect.js` were written
 * against the same captures and `test/vendor.test.js` pins that they agree.
 *
 * ## Where a compiled line goes
 *
 * Nearly always the same place: `session.send()`, riding the vendor's own
 * socket, whichever language it was typed in. `Path` holds both spellings of
 * one address, so an AWJ message converts to a store write and lands at the
 * identical node.
 *
 * Two cases leave that way instead through `POST /__lpp/awj`, a real TCP
 * 10606 socket opened by the server process:
 *
 *  - the operator chose that transport for AWJ in Settings, because they want
 *    the message on the wire in the form they typed it;
 *  - the line contains a `{"op":"get",…}`, which nothing else can answer. The
 *    Web RCS socket is a stream of changes, not a request and its answer.
 *
 * ## Nothing is sent until Enter
 *
 * The line parses as you type, purely for feedback. Compilation and sending
 * happen on Enter and nowhere else, because a half-typed `Take Screen 1` is a
 * prefix of a command that puts something on air.
 *
 * ## Variables
 *
 * `$S1.width` and `@gap` stand wherever a number goes in Mynah and in an OSC
 * argument — the grammar is mynah's, the values are the Variables plugin's.
 * The panel asks the `variables` service for a fresh resolver on every run
 * and hands it to mynah as `vars`, so a line is resolved against the store as
 * it is at Enter, not as it was when the panel opened. The preview names what
 * each variable on the line reads right now, beside the summary, so an
 * operator sees `$S1.width = 1920` before they commit to it.
 *
 * With the plugin off nobody provides the service, and a line with a variable
 * in it is refused saying so — not with mynah's general "needs a host", which
 * would send someone looking for a host.
 *
 * ## The sticky scope, where a line asks for one
 *
 * Mynah's `Select Screen 1 + 3` sends nothing: it sets a scope that later
 * lines inherit (`Take`, `Recall Memory 5`), and `Clear` takes the line first
 * and then, on an empty line, the scope — as mynah's own app does. The tab and
 * the popout have never kept one, and still don't: a line typed there means
 * what it always meant. A line made with `stickyScope` keeps one; the desk's
 * keypad is built on it (TAKE is `Take` for the scope), and asks for its line
 * through the `console` service (`client.js`).
 */

import { h, button, icon, isEnter } from '../../src/ui/dom.js';
import { panel } from '../../src/ui/shell.js';
import {
  run, parse, declared, sniff, completions, shortestForm, KEYWORDS, LANGUAGE_LABELS
} from '../../src/vendor/mynah-lang.mjs';
import { variablesIn } from '../../src/core/expr.js';
import { PARAMS, paramsFor, mynahPlatform } from '../../src/core/osc-dictionary.js';
import { presetBanks, listDestinations } from '../../src/core/screens.js';
import { bankFor, listSlots } from '../../src/core/memories.js';
import { dialectFor } from '../../src/core/dialect.js';
import { DEFAULT_SETTINGS } from '../../src/core/settings.js';
import { oscAddressFor } from '../../src/core/contributions.js';

/* The window this pops out into: `popout.html`, beside this file in the
   plugin's folder, which the plugin host serves while the plugin is on. */
const POPOUT = new URL('./popout.html', import.meta.url).href;

const HISTORY_MAX = 100;
const LOG_MAX = 200;

/** What a variable resolves to when the Variables plugin is not running. */
const VARIABLES_OFF = {
  resolve: () => ({ ok: false, error: 'the Variables plugin is switched off — Preconfig ▸ LivePremier Plus → Plugins' })
};

/**
 * The variables a line names, where they can be variables at all: in a Mynah
 * line outside its quoted labels, and in an OSC line's arguments. Never in AWJ
 * or JSON, whose paths are full of `$screen` and `@items`.
 */
function namedIn(language, body) {
  if (language === 'mynah') return variablesIn(body.replace(/"[^"]*"?/g, ''));
  if (language === 'osc') return variablesIn(body.trim().split(/\s+/).slice(1).join(' '));
  return [];
}

/**
 * A sticky scope in words: `Screen 1 + 3 Layer 2`. Mynah's selection is
 * `{ targets: [{kind, n}], layers? }`.
 */
export function describeScope(selection) {
  if (!selection) return '';
  const run = (word, ns) => (ns.length ? `${word} ${ns.join(' + ')}` : '');
  const of = (kind) => selection.targets.filter((t) => t.kind === kind).map((t) => t.n);
  return [
    run('Screen', of('screen')),
    run('Aux', of('aux')),
    run('Layer', selection.layers || [])
  ].filter(Boolean).join(' ');
}

/**
 * Whether a compiled line changes what is on air.
 *
 * Mynah's ops carry a path and not the buffer it lands in, so this reads the
 * parsed command: a Take, a Recall or Set that says Program in so many words,
 * and the audio matrix, which has no preview to land in. Everything else —
 * a recall or a set with no buffer named, which mynah sends to preview, a
 * store, a delete — leaves program alone. Null for the raw languages, whose
 * paths this does not try to read: "can't tell" is not "no".
 */
export function reachesProgram(result, body, ctx = {}) {
  if (!result || result.ok === false) return null;
  if (result.language !== 'mynah') return null;
  if (result.fn === 'Take') return true;
  let parsed;
  try { parsed = parse(body, { platform: ctx.platform, vars: ctx.vars }); } catch { return null; }
  if (!parsed || !parsed.ok) return null;
  const cmd = parsed.command;
  if (cmd.audio) return true;
  return (cmd.fn === 'Recall' || cmd.fn === 'Set') && cmd.mode === 'PROGRAM';
}

/** The mynah functions that put something on, or take something off, a destination. */
const GUARDED = new Set(['Recall', 'Take', 'Set', 'Store']);

/**
 * Why a compiled line must not be sent, or null when it may.
 *
 * Two things the compiler cannot know and the store can:
 *
 * - **A destination that is not in service.** A Midra has four screens and
 *   four auxes whether or not any are set up, so mynah compiles `Take
 *   Screen 2` for every one of them. On 2026-12-13 a Pulse 4K (3.3.10) with
 *   screens 2-4 disabled in its applied preconfig accepted a Recall and a
 *   Take to Screen 2 and a Take to Screen 3, and both screens stuck
 *   mid-transition until a reboot. `isUsed` is the dialect's word for it,
 *   and the Variables plugin already refuses `$S2…` in the same words.
 * - **A recall of an empty memory.** `status/pp/isValid` false is the
 *   device saying nothing was saved there; the Memories panel already
 *   disables Recall for it.
 *
 * Only what the store has reported is refused: a destination or slot it has
 * not heard of is let through, as before, rather than guessed at. Mynah lines
 * only — the raw languages are paths, and a path into the preconfig is how a
 * screen gets switched on in the first place.
 */
export function refusal(result, body, ctx = {}, store = null) {
  if (!store || !result || result.ok === false || result.language !== 'mynah') return null;
  if (!GUARDED.has(result.fn)) return null;
  let parsed;
  try { parsed = parse(body, { platform: ctx.platform, vars: ctx.vars }); } catch { return null; }
  if (!parsed || !parsed.ok) return null;
  const cmd = parsed.command;
  if (cmd.audio) return null;
  const scope = cmd.scope || {};

  /* The targets as mynah resolves them: the line's own, else the sticky scope. */
  let targets = [
    ...((scope.screens && scope.screens.values) || []).map((n) => ({ kind: 'screen', n })),
    ...((scope.auxes && scope.auxes.values) || []).map((n) => ({ kind: 'aux', n }))
  ];
  if (!targets.length && ctx.selection && Array.isArray(ctx.selection.targets)) targets = ctx.selection.targets;
  const idOf = (t) => `${t.kind === 'aux' ? 'A' : 'S'}${t.n}`;

  const dests = listDestinations(store, { includeUnused: true });
  const off = targets.map(idOf).filter((id) => {
    const d = dests.find((x) => x.id === id);
    return d && !d.isUsed;
  });
  if (off.length) {
    return `${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} not in service on this switcher — not sent`;
  }

  if (result.fn === 'Recall' && cmd.memory !== undefined) {
    const empty = (kind) => {
      const slot = listSlots(store, kind).find((s) => s.slot === Number(cmd.memory));
      return !!slot && !slot.isValid;
    };
    if (scope.master) {
      if (empty('master')) return `Master memory ${cmd.memory} is empty — nothing to recall, not sent`;
      return null;
    }
    const kinds = new Set(targets.map((t) => (
      scope.layers ? 'layer' : (t.kind === 'aux' && bankFor('aux', store) ? 'aux' : 'screen'))));
    for (const kind of kinds) {
      if (empty(kind)) {
        const bank = kind === 'screen' ? '' : `${kind[0].toUpperCase()}${kind.slice(1)} `;
        return `${bank}Memory ${cmd.memory} is empty — nothing to recall, not sent`;
      }
    }
  }
  return null;
}

/**
 * @param {object} opts
 * @param {boolean} [opts.popoutEnabled] show the Pop out button. False inside
 *   the popout itself, which has nowhere further to go.
 * @param {() => object|null} [opts.variables] the `variables` service, asked
 *   per run — null while the Variables plugin is off
 * @param {boolean} [opts.stickyScope] keep mynah's sticky scope — `Select`
 *   sets it, `Clear` on an empty line clears it. Off for the tab and the
 *   popout; see the note at the top of this file.
 */
export function createConsolePanel({
  session, onRefresh = () => {}, popoutEnabled = true, variables = () => null,
  /* `(cmds) => null | Promise<{ok, message?}>` — Preview lock's, when it is on. */
  hold = null,
  stickyScope = false
} = {}) {
  /* Kept outside render() so a repaint driven by device traffic does not wipe
     what the operator is halfway through typing. */
  const state = {
    line: '',
    caret: 0,
    history: [],
    historyAt: -1,
    log: [],
    error: null,
    hint: null,
    /* Held here rather than fetched per keystroke. Refreshed when the panel
       mounts and whenever the settings page says it changed, so the tab and
       the popped-out window cannot drift apart on which language is chosen. */
    settings: { ...DEFAULT_SETTINGS },
    /* What the line currently being typed is being read as. Shown live,
       because a line read as the wrong language produces an error about a
       character rather than about a command, and that reads like the
       operator's own typo. */
    language: null,
    /* The address subtrees plugins answer — Matrix Routing's `/lp/matrix/`
       among them — as the server lists them. A line under one of these is the
       plugin's, not mynah's. */
    addresses: [],
    /* What each variable on the line being typed reads right now:
       `[{ text, answer }]`. Shown beside the summary. */
    vars: [],
    /* Mynah's sticky scope, `{ targets, layers? }`, while `stickyScope` keeps
       one. Null is no scope. */
    selection: null,
    /* What Enter would do with the line as it stands: `{ language, fn, ops,
       reads, summary, program }`, `program` being true, false or null for
       can't tell. Null while the line does not compile. The tab draws none
       of it; the desk's screen says it in words before Enter. */
    outcome: null
  };

  /** Which subtrees the plugins answer. Asked once; switching a plugin applies on reload. */
  async function loadAddresses() {
    try {
      const res = await fetch('/__lpp/addresses', { cache: 'no-store' });
      if (res.ok) state.addresses = (await res.json()).addresses || [];
    } catch { /* without the list, every line is mynah's — as it always was */ }
  }
  void loadAddresses();

  /** Pull the settings from the process that owns them. */
  async function loadSettings() {
    try {
      const res = await fetch('/__lpp/settings', { headers: { 'Cache-Control': 'no-cache' } });
      if (!res.ok) return;
      const body = await res.json();
      if (body && body.settings) { state.settings = body.settings; onRefresh(); }
    } catch {
      /* The defaults are usable. A console that refused to open because a
         settings fetch failed would be the worse outcome by a distance. */
    }
  }
  void loadSettings();

  /**
   * Which preset buffer a typed `preview` or `program` names, right now.
   *
   * The one device fact the languages need and cannot work out alone: those
   * two words name whichever buffer is pending or live, and a take swaps
   * them. Answered from the store mirror when the device has said, and
   * `undefined` when it has not — at which point the command is refused with
   * that reason rather than landing a layer move in the wrong buffer.
   */
  function bufferForMode(target, mode) {
    const id = target.kind === 'screen' ? `S${target.n}` : `A${target.n}`;
    const banks = presetBanks(session.store, id);
    if (!banks.reported) return undefined;
    return mode === 'PROGRAM' ? banks.program : banks.preview;
  }

  /*
   * Which switcher the line is for. Mynah compiles the same grammar for
   * LivePremier and for Midra 4K / Alta 4K; the store says which this is, and
   * mynah is told rather than left to assume. Before the store has arrived
   * the dialect is null and LivePremier is assumed — the only writes that can
   * happen then are ones typed into a console with no device behind it.
   */
  const platform = () => mynahPlatform(dialectFor(session.store));

  /**
   * A screen's canvas in pixels, for `Size 50%` and friends.
   *
   * The second device fact the compiler asks for. From the store's own
   * destination list, which already falls back to 1920×1080 where a screen
   * has not reported a size — undefined only when the store has nothing.
   */
  function canvasFor(target) {
    const id = target.kind === 'screen' ? `S${target.n}` : `A${target.n}`;
    const dest = listDestinations(session.store, { includeUnused: true }).find((d) => d.id === id);
    return dest && dest.canvas ? { w: dest.canvas.width, h: dest.canvas.height } : undefined;
  }

  /*
   * Both device facts go to both dialects. The OSC resolver reads
   * `osc.buffer`; mynah's `Set` — a layer parameter, or on a Midra a screen's
   * audio layer — reads `facts.buffer` and `facts.canvas`. Until 0.7.0 only
   * the first was supplied, so every mynah `Set` typed here was refused with
   * "needs a live connection" while the connection was live beside it.
   */
  /*
   * Where `$` and `@` get their values: a resolver fresh from the Variables
   * plugin, made per run so it reads the store as it is now.
   */
  function varsFor() {
    let service = null;
    try { service = variables(); } catch { service = null; }
    if (!service) return VARIABLES_OFF;
    return { resolve: service.resolver() };
  }

  const runContext = () => ({
    language: state.settings.consoleLanguage,
    platform: platform(),
    facts: { buffer: bufferForMode, canvas: canvasFor },
    osc: { params: paramsFor(platform()), buffer: bufferForMode },
    vars: varsFor(),
    /* Mynah reads `selection` only where a line names no target of its own. */
    selection: stickyScope && state.selection ? state.selection : undefined
  });

  /**
   * What the compiler actually said.
   *
   * A failed run is `{ok:false, errors:[{message}]}` — there is no `.error`,
   * and reading for one meant every refusal in the language showed as the bare
   * words "cannot compile" for as long as this panel has existed. The
   * compiler's messages are the useful part: they name which end of a patch is
   * the wrong way round, or how far past the end of a destination a run would
   * have gone.
   */
  function compileError(result) {
    const first = result && result.errors && result.errors[0];
    return (first && first.message) || 'cannot compile';
  }

  function note(kind, text, detail, label) {
    state.log.unshift({ at: Date.now(), kind, text, detail, label });
    if (state.log.length > LOG_MAX) state.log.length = LOG_MAX;
  }

  /**
   * Parse for feedback only.
   *
   * A failure while typing is completely normal — every command is a sequence
   * of invalid prefixes until its last word — so this never shows an error for
   * an incomplete line, only for one the parser can say something useful about.
   *
   * The detected language is settled here too. It is only shown when the
   * operator has left the choice on `All`; with a language pinned there is
   * nothing being decided and a label saying so would be noise.
   */
  function preview(text) {
    state.error = null;
    state.hint = null;
    state.language = null;
    state.vars = [];
    state.outcome = null;
    if (!text.trim()) return;

    const head = declared(text);
    const reading = head.language ||
      (state.settings.consoleLanguage === 'all' ? sniff(head.body) : state.settings.consoleLanguage);
    if (state.settings.consoleLanguage === 'all') {
      state.language = head.language
        ? `${LANGUAGE_LABELS[reading]} (declared)`
        : LANGUAGE_LABELS[reading];
    }

    const ctx = runContext();
    /* Each variable on the line, as it reads now — the same resolver the run
       below is handed, so the two cannot disagree. One still being typed at
       the end of the line is not complained about: `$S1.wi` is on its way to
       being `$S1.width`, as a half-typed keyword is on its way to a word. */
    const seen = new Set();
    const named = namedIn(reading, head.body);
    const typing = head.body.trimEnd() === head.body && named.length && head.body.endsWith(named[named.length - 1].text)
      ? named[named.length - 1] : null;
    for (const v of named) {
      const key = v.text.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let answer;
      try { answer = ctx.vars.resolve(v.name, v.sigil === '$' ? 'system' : 'user'); } catch (err) { answer = { ok: false, error: err.message }; }
      if (!answer && v === typing) continue;
      state.vars.push({ text: v.text, answer: answer || { ok: false, error: 'unknown' } });
    }

    let result;
    try { result = run(text, ctx); } catch { return; }
    if (!result) return;

    if (result.ok === false) {
      const first = (result.errors || [])[0];
      /* "Unknown keyword" on the final, still-being-typed word is noise —
         every Mynah command is a sequence of invalid prefixes until it is
         finished. The raw languages carry no spans, so their errors have no
         end to compare and are shown as soon as they are known, which is
         right: half a JSON object is not a prefix of anything useful. */
      const atEnd = first && first.end !== undefined && first.end >= text.trimEnd().length;
      if (first && !atEnd) state.error = first.message;
      return;
    }

    if (result.summary) state.hint = result.summary;
    state.outcome = {
      language: result.language,
      fn: result.fn || null,
      ops: (result.ops || []).length,
      reads: (result.reads || []).length,
      summary: result.summary || '',
      program: reachesProgram(result, head.body, ctx)
    };

    /* Said before Enter: the same refusal Enter would meet. */
    const why = refusal(result, head.body, ctx, session.store);
    if (why) state.error = why;

    /* Said before Enter, because the alternative is a command that appears to
       run and then reports nothing back. */
    if (result.reads.length > 0 && result.ops.length === 0) {
      state.hint = `${result.summary} — answered over a real AWJ socket`;
    }
  }

  /**
   * Execute the line. This and `runCommand` are the only paths that write to
   * the device.
   */
  function execute() {
    const text = state.line.trim();
    if (!text) return;

    state.history.unshift(text);
    if (state.history.length > HISTORY_MAX) state.history.length = HISTORY_MAX;
    state.historyAt = -1;

    submit(text);
    finish();
  }

  /**
   * Run a command exactly as if it had been typed, and leave the line alone.
   *
   * A hardware key, as in mynah's own app: the desk's TAKE runs `Take` for the
   * sticky scope whatever is half-typed on the line, and the line is still
   * there afterwards. It goes the same way a typed line does — Preview lock,
   * the AWJ socket for a get, a plugin's address — and is logged the same way.
   */
  function runCommand(text) {
    const line = String(text || '').trim();
    if (!line) return;
    submit(line);
    onRefresh();
  }

  /**
   * Mynah's Clear: the line, and on an empty line the scope.
   *
   * The order is the point — a mistyped command is never one key away from
   * also losing the scope it was going to act on.
   */
  function clear() {
    if (state.line.trim()) {
      state.line = '';
      preview('');
    } else if (state.selection) {
      state.selection = null;
      note('ok', 'Clear', 'scope cleared', LANGUAGE_LABELS.mynah);
    }
    onRefresh();
  }

  /** Put a line in the field as if it had been typed there. */
  function setLine(text) {
    state.line = String(text ?? '');
    state.historyAt = -1;
    preview(state.line);
    onRefresh();
  }

  /** Compile one line and send it by the route it needs. Leaves the line alone. */
  function submit(text) {
    /*
     * An address a plugin answers — Matrix Routing's `/lp/matrix/…`, or
     * anybody's — which is not mynah's.
     *
     * Handed to the server rather than resolved here, so that a line typed at
     * this keyboard and the identical address arriving over UDP take the same
     * code path — see the `/osc/run` route. Recognised by prefix before
     * `run()` sees it, because mynah would rightly reject an address from a
     * grammar it does not have and the operator would read that as their own
     * typo.
     */
    const address = text.split(/\s+/)[0];
    if (oscAddressFor(state.addresses, address)) {
      void viaPlugin(text);
      return;
    }

    let result;
    const ctx = runContext();
    try { result = run(text, ctx); } catch (err) {
      note('error', text, err.message);
      return;
    }
    if (!result || result.ok === false) {
      note('error', text, compileError(result));
      return;
    }

    const label = LANGUAGE_LABELS[result.language] || result.language;

    /* A destination out of service, or an empty memory: refused here, not
       left to the device, which accepts both — see `refusal`. */
    const why = refusal(result, declared(text).body, ctx, session.store);
    if (why) {
      note('error', text, why, label);
      return;
    }
    const ops = result.ops || [];
    const reads = result.reads || [];

    /* Mynah's sticky scope, on a line that keeps one: a Select sends nothing
       and becomes the scope, and a Clear run on Enter clears it. */
    if (stickyScope && result.language === 'mynah') {
      if (result.fn === 'Clear') {
        const had = state.selection;
        state.selection = null;
        note('ok', text, had ? 'scope cleared' : 'no scope to clear', label);
        return;
      }
      if (result.selection) {
        state.selection = result.selection;
        note('ok', text, `scope is ${describeScope(state.selection) || 'empty'}`, label);
        return;
      }
    }

    if (!ops.length && !reads.length) {
      /* An OSC button release compiles to nothing, and that is correct rather
         than empty. Its own summary says so; anything else genuinely had
         nothing to send. */
      note('warn', text, result.summary || 'nothing to send', label);
      return;
    }

    /*
     * A recall into a preview that is mid-take would load the buffer fading
     * up to program. With Preview lock on, `hold` says so, and the whole line
     * waits for the take to land — or is not sent at all if it never does.
     * Its row is written now and amended, like an AWJ-socket send's.
     */
    const wait = hold ? hold(ops.map((op) => ({ path: op.path.toWs(), value: op.value }))) : null;
    if (wait) {
      const entry = { at: Date.now(), kind: 'warn', text, detail: 'waiting for the take to land before recalling into preview…', label };
      state.log.unshift(entry);
      if (state.log.length > LOG_MAX) state.log.length = LOG_MAX;
      wait.then((r) => {
        if (r && r.ok) {
          state.log.splice(state.log.indexOf(entry), 1);
          dispatch(text, result, label, ' (after the take)');
        } else {
          entry.kind = 'error';
          entry.detail = `not sent — ${(r && r.message) || 'the take did not land'}`;
        }
        onRefresh();
      });
      return;
    }

    dispatch(text, result, label, '');
  }

  /** Send a compiled line by the route it needs. */
  function dispatch(text, result, label, after) {
    const ops = result.ops || [];
    const reads = result.reads || [];

    /* A read can only be answered on a real socket, and an AWJ message goes
       out on one when the operator asked for that. Everything else rides the
       vendor's connection — see the note at the top of this file. */
    const wantsSocket =
      reads.length > 0 ||
      (result.language === 'awj' && state.settings.awjTransport === 'socket');

    if (wantsSocket) {
      void viaAwjSocket(text, result, label);
      return;
    }

    /* `toWs()` is mynah's own store-path form, and it is the same shape
       core/paths.js builds. Sent through the session so these writes ride the
       vendor's socket like every other one — no second connection. */
    let sent = 0;
    for (const op of ops) {
      try {
        if (session.send({ path: op.path.toWs(), value: op.value })) sent++;
      } catch (err) {
        note('error', text, 'send failed: ' + err.message, label);
        return;
      }
    }

    /* Reported as sent, never as confirmed: this protocol answers nothing, and
       a tick on a command that changed nothing is worse than no feedback. */
    note(sent === ops.length ? 'ok' : 'warn', text,
      `${result.summary || 'sent'} — ${sent}/${ops.length} write${ops.length === 1 ? '' : 's'} sent${after}`,
      label);
  }

  /**
   * Send a line over a real AWJ socket, through the server process.
   *
   * The reply is the whole reason for the route: a `get` has nowhere to answer
   * from on the vendor's socket, which carries changes rather than answers.
   *
   * The log entry is written first and then amended, because this is the only
   * path in the panel that takes measurable time — a command that vanished for
   * two seconds and then reappeared would read as a dropped keystroke.
   */
  /**
   * A line under an address a plugin answers, run by the server.
   *
   * The arguments are split off the address and typed loosely: a port list
   * like `1-4` has to survive as a string, and a bare number has to arrive as
   * a number. So a token that is entirely digits becomes one, and everything
   * else stays text — the same distinction an OSC sender makes with its type
   * tags, and the one Matrix Routing's addresses expect.
   */
  async function viaPlugin(text) {
    const [address, ...rest] = text.split(/\s+/);
    const args = rest.map((token) => (/^\d+$/.test(token) ? Number(token) : token));

    const entry = { at: Date.now(), kind: 'warn', text, detail: 'sending…', label: 'OSC' };
    state.log.unshift(entry);
    if (state.log.length > LOG_MAX) state.log.length = LOG_MAX;
    onRefresh();

    try {
      const res = await fetch('/__lpp/addresses/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ address, args })
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) {
        entry.kind = 'error';
        entry.detail = body.error || `refused — HTTP ${res.status}`;
      } else {
        /* Sent, never confirmed — the same rule the whole driver layer keeps.
           A router acknowledges receipt of a crosspoint and not the making of
           one; the Matrix Routing panel shows what actually moved. */
        entry.kind = 'ok';
        entry.detail = `${body.summary || 'done'}`
          + (Number.isInteger(body.count) ? ` — ${body.count} sent` : '');
      }
    } catch (err) {
      entry.kind = 'error';
      entry.detail = `failed: ${err.message}`;
    }
    onRefresh();
  }

  async function viaAwjSocket(text, result, label) {
    const messages = [
      ...result.ops.map((op) => ({ op: 'replace', path: op.path.toAwj(), value: op.value })),
      ...result.reads.map((r) => ({ op: 'get', path: r.path.toAwj() }))
    ];

    const entry = { at: Date.now(), kind: 'warn', text, detail: 'AWJ 10606 — sending…', label };
    state.log.unshift(entry);
    if (state.log.length > LOG_MAX) state.log.length = LOG_MAX;
    onRefresh();

    try {
      const res = await fetch('/__lpp/awj', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages })
      });
      const body = await res.json().catch(() => ({}));

      if (!res.ok) {
        entry.kind = 'error';
        entry.detail = body.error || `AWJ failed — HTTP ${res.status}`;
      } else if (body.replies && body.replies.length) {
        entry.kind = 'ok';
        entry.detail = body.replies
          .map((r) => `${r.path} = ${JSON.stringify(r.value)}`)
          .join('   ');
      } else if (result.reads.length) {
        /* A get that answered nothing. Not a failure of ours — the likeliest
           cause is a path this firmware does not have, and AWJ says so by
           saying nothing at all. */
        entry.kind = 'warn';
        entry.detail = 'no reply — the path may not exist on this firmware';
      } else {
        /* A replace is answered with silence on this protocol too. Saying it
           was sent is the honest reading; whether the device liked it is a
           question only a get can answer. */
        entry.kind = 'ok';
        entry.detail = `${result.summary} — sent on TCP 10606, which does not acknowledge a write`;
      }
    } catch (err) {
      entry.kind = 'error';
      entry.detail = `AWJ failed: ${err.message}`;
    }
    onRefresh();
  }

  function finish() {
    state.line = '';
    state.error = null;
    state.hint = null;
    state.outcome = null;
    onRefresh();
  }

  function recallHistory(delta) {
    if (!state.history.length) return;
    const next = state.historyAt + delta;
    if (next < 0) { state.historyAt = -1; state.line = ''; }
    else {
      state.historyAt = Math.min(next, state.history.length - 1);
      state.line = state.history[state.historyAt];
    }
    preview(state.line);
    onRefresh();
  }

  /** Complete the word under the caret, when exactly one keyword matches. */
  function complete() {
    const words = state.line.split(/\s+/);
    const last = words[words.length - 1];
    if (!last) return;
    let options = [];
    try { options = completions(last) || []; } catch { return; }
    if (options.length === 1) {
      words[words.length - 1] = options[0].keyword ?? options[0];
      state.line = words.join(' ') + ' ';
      preview(state.line);
    } else if (options.length > 1) {
      state.hint = options.slice(0, 8).map((o) => o.keyword ?? o).join('  ');
    }
    onRefresh();
  }

  function onKeyDown(ev) {
    if (isEnter(ev)) { ev.preventDefault(); execute(); return; }
    if (ev.key === 'Tab') { ev.preventDefault(); complete(); return; }
    if (ev.key === 'ArrowUp') { ev.preventDefault(); recallHistory(+1); return; }
    if (ev.key === 'ArrowDown') { ev.preventDefault(); recallHistory(-1); return; }
    if (ev.key === 'Escape') { ev.preventDefault(); state.line = ''; state.error = null; state.hint = null; onRefresh(); }
    /* Everything else is ordinary typing. Crucially, the keystroke must not
       reach the vendor's own shortcut handling from inside our field. */
    ev.stopPropagation();
  }

  function render() {
    const input = h('input', {
      class: 'wru-input wru-console-input',
      type: 'text',
      value: state.line,
      placeholder: 'Recall Screen 1 Memory 5',
      spellcheck: 'false',
      autocomplete: 'off',
      onInput: (ev) => { state.line = ev.target.value; preview(state.line); paintFeedback(); },
      onKeyDown
    });

    const feedback = h('div', { class: 'wru-console-feedback aw-flex-row-center-v aw-gap-col-small' });
    function paintFeedback() {
      feedback.textContent = '';
      /* The language first, so the verdict sits to the left of the message it
         produced. An error from a line that was read as the wrong language is
         only diagnosable if the two are side by side. */
      if (state.language) {
        feedback.append(h('span', { class: 'wru-tag wru-console-lang', text: state.language }));
      }
      if (state.error) {
        feedback.append(h('span', { class: 'wru-tag wru-warn', text: state.error }));
      } else if (state.hint) {
        feedback.append(h('span', { class: 'wru-tag', text: state.hint }));
      }
      /* What each variable reads, after the verdict — `$S1.width = 1920`, or
         why it reads nothing, in the resolver's own words. */
      for (const v of state.vars) {
        const a = v.answer;
        const text = a.ok
          ? `${v.text} = ${typeof a.value === 'string' ? `"${a.value}"` : String(Number.isInteger(a.value) ? a.value : Number(a.value.toFixed(4)))}`
          : `${v.text}: ${a.error}`;
        feedback.append(h('span', { class: ['wru-tag', 'wru-console-var', a.ok ? '' : 'wru-warn'], text }));
      }
    }
    paintFeedback();

    const body = h('div', { class: 'aw-flex-col aw-gap-row-medium' },
      h('div', { class: 'wru-console-line aw-flex-row-center-v aw-gap-col-small' },
        h('span', { class: 'wru-console-caret aw-text-tertiary', text: '>' }),
        input),
      feedback,
      h('div', { class: 'aw-font-overline aw-text-tertiary', text: 'History' }),
      state.log.length
        ? h('div', { class: 'wru-console-log aw-flex-col' }, state.log.map(logRow))
        : h('div', { class: 'wru-empty', text: 'Nothing run yet. Enter executes; Tab completes; ↑ recalls.' }));

    /*
     * Focus after the panel is in the document, or the caret goes nowhere —
     * but only when the operator is not somewhere else.
     *
     * This used to take the caret on every repaint, which is every frame the
     * switcher sends: with the Console open, a vendor field beside it — the
     * transition time, say — lost the caret to the Console about once a
     * second, and a line being edited in the middle had its caret thrown to the
     * end each time. Keeping the caret across a repaint is `keep-focus.js`'s
     * job now; this only puts it in the line when it is nowhere worth keeping.
     */
    queueMicrotask(() => {
      const doc = input.ownerDocument;
      const now = doc && doc.activeElement;
      if (now === input) return;
      const elsewhere = now && now !== doc.body && now.matches && now.matches('input, textarea, select, [contenteditable]');
      if (elsewhere) return;
      try { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } catch { /* not mounted after all */ }
    });

    return panel({ toolbar: toolbar(), body });
  }

  function logRow(entry) {
    const tone = entry.kind === 'ok' ? 'wru-console-ok'
      : entry.kind === 'warn' ? 'wru-console-warn' : 'wru-console-err';
    return h('div', { class: ['wru-console-row', tone] },
      /* Which language this line actually ran as. Kept on the row rather than
         only on the live feedback, because the question "why did that not do
         what I meant" is usually asked about a line several commands back. */
      entry.label
        ? h('span', { class: 'wru-tag wru-console-lang', text: entry.label })
        : null,
      h('code', { class: 'wru-console-cmd', text: entry.text }),
      h('span', { class: 'wru-console-detail aw-text-secondary', text: entry.detail || '' }));
  }

  /**
   * Open the big console in a window of its own.
   *
   * Reused rather than re-opened: a second click focuses the window that is
   * already up. Two of these would each hold a reference to this session and
   * each run their own snapshot clock, which is twice the traffic to the
   * switcher for one operator.
   *
   * The popout is not offered inside the popout — `popout` is only defined
   * where there is somewhere to pop out *from*.
   */
  let child = null;
  function popOut() {
    if (child && !child.closed) { child.focus(); return; }
    child = window.open(POPOUT, 'lpp-console',
      'width=1400,height=900,menubar=no,toolbar=no,location=no');
    if (!child) {
      note('warn', 'pop out', 'the browser blocked the window — allow pop-ups for this address');
      onRefresh();
    }
  }

  function toolbar() {
    const live = session.state === 'live';
    return h('div', { class: 'aw-flex-row-center-v aw-gap-col-medium' },
      h('div', { class: 'aw-font-subtitle-1', text: 'Console' }),
      h('span', {
        class: ['wru-tag', live ? '' : 'wru-warn'],
        text: live ? 'connected' : session.state
      }),
      stickyScope
        ? h('span', {
          class: 'wru-tag',
          title: 'The sticky scope: Select sets it, Clear on an empty line clears it',
          text: state.selection ? `Scope: ${describeScope(state.selection)}` : 'No scope'
        })
        : null,
      h('div', { style: { flex: '1' } }),
      popoutEnabled
        ? button('Pop out', {
          iconId: 'set-layer-to-fullscreen-18',
          title: 'Open the console in its own window, with screen previews and the command dictionary',
          onClick: popOut
        })
        : null,
      button('Clear', { onClick: () => { state.log = []; onRefresh(); }, variant: 'ghost' }));
  }

  /*
   * The settings page broadcasts on this after a save.
   *
   * The console exists in two windows at once — the tab and the popout — and
   * a change made on the settings page has to reach both. A DOM event on
   * `window` is enough for the tab; the popout listens on its opener's window,
   * which is the same object it already drives the session through.
   */
  const onSettings = (ev) => {
    if (ev && ev.detail) { state.settings = ev.detail; onRefresh(); }
    else void loadSettings();
  };
  /* No window under test: the panel is then only ever typed at. */
  if (typeof window !== 'undefined') {
    window.addEventListener('lpp:settings', onSettings);
    try {
      if (window.opener && window.opener !== window) {
        window.opener.addEventListener('lpp:settings', onSettings);
      }
    } catch { /* a cross-origin opener is not ours to listen to */ }
  }

  /** Put text into the line at its end — the variables shelf in the popout. */
  function insert(text) {
    const sep = state.line && !/\s$/.test(state.line) ? ' ' : '';
    state.line = state.line + sep + text;
    preview(state.line);
    onRefresh();
  }

  /* `execute` and `runContext` are exposed so a test can type a line at the
     panel and see what it sends, without a DOM: the facts the compiler is
     handed are the part that went unexercised for a year. `preview` likewise,
     for what the feedback line says before Enter. */
  return {
    render, state, popOut, reloadSettings: loadSettings, execute, runContext, preview, insert,
    runCommand, clear, setLine,
    /** The sticky scope in words, or '' with none. */
    scope: () => describeScope(state.selection)
  };
}

/** The keyword table, for a help view. Exposed so tests can assert on it. */
export const keywordCount = () => (Array.isArray(KEYWORDS) ? KEYWORDS.length : Object.keys(KEYWORDS).length);
export { shortestForm, icon };
