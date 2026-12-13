/*
 * OSC in, over UDP.
 *
 * The reason this lives in the server and not in a panel is not a preference:
 * **there is no UDP in any browser**, by any route, and there never has been.
 * The MIDI mapping escaped the same trap because serving from loopback makes
 * the page a secure context and Web MIDI then works directly. Nothing does
 * that for UDP. So a show-control input has to be a process, and this process
 * is already the local host the control-surface tooling assumes.
 *
 * ```text
 *   QLab / TouchOSC / Companion / a lighting desk
 *        │  UDP :8000
 *        ▼
 *   this file  ──decode──▶ mynah's OSC resolver ──▶ store paths
 *        │                       (../src/core/osc-dictionary.js widens it)
 *        ▼  AWJ, TCP 10606
 *   the switcher
 * ```
 *
 * ## Why it writes over AWJ rather than through a browser tab
 *
 * The whole point of an OSC input is that it works when nobody is looking at
 * it. A cue fires at 20:03 whether or not an operator happens to have a Web
 * RCS tab open, so routing through a page would make the feature conditional
 * on something nobody would think to check. AWJ is the vendor's own control
 * protocol, it needs no browser, and `awj.js` explains why a write-only,
 * connection-per-exchange AWJ path does not violate the single-source-of-truth
 * rule the store mirror depends on.
 *
 * **This means the device's AWJ port has to be on.** It can be switched off in
 * the Web RCS security settings, and when it is, every OSC message fails with
 * the same connection error. Worth checking first.
 *
 * ## Off by default, and bound to loopback unless told otherwise
 *
 * An open UDP port that fires takes on a video switcher is not something to
 * turn on for someone. It is off until enabled in Settings, and the address it
 * binds is a deliberate choice there too: `127.0.0.1` accepts only what is on
 * this machine, and anything else is the operator saying they want the network
 * to be able to drive the switcher. The setting says so in as many words.
 *
 * ## Variables: `@` yes, `$` no
 *
 * A numeric argument may be a variable or a sum — `"@gap"`, `"@gap * 3"` —
 * resolved by mynah through the `variables` resolver this is handed (the
 * Variables plugin's server half). Only **user** variables answer here, and
 * only those whose definitions reach nothing but numbers and other user
 * variables: a **system** variable (`$S1.width`) is read off the store
 * mirror, which this process does not hold, so it is refused with that
 * reason — the same asymmetry, for the same reason, as `preview` and
 * `program` below. Typed at the Console, the same address resolves `$`
 * names, because the page has the store.
 *
 * ## No replies, and no bundles going out
 *
 * This receives; it does not answer. OSC has no acknowledgement in the shape
 * anything here would use, the device does not acknowledge a write either, and
 * a reply to a spoofable UDP packet is a way of telling an unknown host that
 * something is listening. Incoming bundles *are* unpacked, because senders
 * emit them routinely.
 */

import dgram from 'node:dgram';

import { resolveOsc, LIVEPREMIER, MIDRA } from '../src/vendor/mynah-lang.mjs';
import { oscAddressFor } from '../src/core/contributions.js';
import { paramsFor } from '../src/core/osc-dictionary.js';
import { NLC, MNG } from '../src/core/dialect.js';
import { toAwj } from '../src/core/paths.js';
import { exchange, AWJ_PORT } from './awj.js';

export const DEFAULT_OSC_PORT = 8000;

/* ------------------------------------------------------------------ decode */

/** OSC pads every string and blob to a multiple of four bytes. */
const pad = (n) => (n + 3) & ~3;

function readString(buf, at) {
  let end = at;
  while (end < buf.length && buf[end] !== 0) end++;
  if (end >= buf.length) throw new Error('unterminated string');
  return { value: buf.toString('utf8', at, end), next: at + pad(end - at + 1) };
}

/**
 * Decode one OSC packet into a flat list of messages.
 *
 * Bundles are flattened rather than preserved. Their timetags are dropped on
 * purpose: honouring one would mean holding a take until a clock this process
 * does not share says so, and a video cue that fires late because two machines
 * disagree about the time is a worse failure than one that fires now. Senders
 * that need timing have a cue stack of their own.
 */
export function decode(buf) {
  if (buf.length < 4) throw new Error('too short to be OSC');

  if (buf.toString('utf8', 0, 7) === '#bundle') {
    const out = [];
    let at = 16; /* '#bundle\0' is 8, the timetag another 8 */
    while (at + 4 <= buf.length) {
      const size = buf.readInt32BE(at);
      at += 4;
      if (size <= 0 || at + size > buf.length) break;
      /* An unreadable element must not lose the rest of the bundle. */
      try { out.push(...decode(buf.subarray(at, at + size))); } catch { /* skip */ }
      at += size;
    }
    return out;
  }

  const addr = readString(buf, 0);
  if (!addr.value.startsWith('/')) throw new Error('an OSC address starts with /');

  /* The type tag is optional in OSC 1.0, and some senders omit it for a
     message with no arguments. A missing one means exactly that. */
  if (addr.next >= buf.length) return [{ address: addr.value, args: [], types: '' }];

  const tags = readString(buf, addr.next);
  if (!tags.value.startsWith(',')) return [{ address: addr.value, args: [], types: '' }];

  const args = [];
  let at = tags.next;
  for (const tag of tags.value.slice(1)) {
    switch (tag) {
      case 'i': args.push(buf.readInt32BE(at)); at += 4; break;
      case 'f': args.push(buf.readFloatBE(at)); at += 4; break;
      case 'd': args.push(buf.readDoubleBE(at)); at += 8; break;
      /* int64 via BigInt, narrowed: no address in this dictionary takes a
         number a double cannot hold, and a BigInt downstream would break
         comparisons that read perfectly well. */
      case 'h': args.push(Number(buf.readBigInt64BE(at))); at += 8; break;
      case 's':
      case 'S': { const s = readString(buf, at); args.push(s.value); at = s.next; break; }
      case 'b': { const n = buf.readInt32BE(at); args.push(buf.subarray(at + 4, at + 4 + n)); at += 4 + pad(n); break; }
      case 'T': args.push(true); break;
      case 'F': args.push(false); break;
      case 'N': args.push(null); break;
      /* Impulse — a bang with no value. Read as a press, which is what a
         sender emitting one means by it. */
      case 'I': args.push(1); break;
      default: throw new Error(`unsupported OSC type tag "${tag}"`);
    }
  }
  /* The tags travel with the message: a number read from `i` and one read
     from `f` are both numbers here, and some senders mean different things by
     them — grandMA3 sends a fader's position as `sif` and a knob's nudge to the
     same fader as `sii`. */
  return [{ address: addr.value, args, types: tags.value.slice(1) }];
}

/* --------------------------------------------------------------- dispatch */

/**
 * The screen or aux an address acts on, as `S2` / `A1`, or null.
 *
 * A memory's label and delete are the bank's business, not the
 * destination's — `/lp/screen/2/memory/5/label` names screen 2 only because
 * that is where the address space keeps memories — so they are not asked
 * about.
 */
export function destinationOf(address) {
  const m = /^\/lp\/(screen|aux)\/(\d+)(\/.*)?$/.exec(String(address || ''));
  if (!m) return null;
  if (/^\/memory\/[^/]+\/(label|delete)\/?$/.test(m[3] || '')) return null;
  return `${m[1] === 'aux' ? 'A' : 'S'}${Number(m[2])}`;
}

/**
 * What one decoded message does, from address to switcher write — the path a
 * UDP packet takes, for anything else in this process that has an OSC message
 * in hand. The grandMA3 plugin is one: it turns a desk's playback feedback
 * into this app's own addresses and sends them here, so they meet the same
 * refusals a packet would (`preview`/`program` over UDP, a release, a `$`
 * variable) rather than a second copy of those rules.
 *
 * Moved out of `createOscServer` (2026-10-30) unchanged; the server is now
 * this plus a socket.
 *
 * @param {object} opts  `createOscServer`'s, less the socket's: `deviceHost`,
 *   `addresses`, `log`, `awjPort`, `awj`, `variables`
 * @param {(name: string) => void} [opts.onPlatform]  the platform's name, once
 *   the switcher has been asked which it is
 * @returns {{ dispatch(msg: {address: string, args: unknown[]}): Promise<object> }}
 *   `dispatch` answers what became of the message — `{address, args, summary?,
 *   writes?, paths?, error?}` — and never throws: a failure is an `error`.
 */
export function createOscDispatcher({
  deviceHost,
  addresses = () => [],
  log = () => {},
  awjPort = AWJ_PORT,
  awj = null,
  variables = null,
  onPlatform = () => {},
}) {
  const talk = (host, messages) => (awj ? awj(messages) : exchange({ host, port: awjPort, messages }));

  /*
   * Which platform the switcher is, asked of the switcher.
   *
   * This process holds no store mirror, so it cannot tell a Pulse 4K from an
   * Aquilon the way the page does. It can ask: `system/@props/platformLabel`
   * is the vendor naming its own platform on Midra 4K / Alta 4K, and does
   * not exist on LivePremier — the device answers a missing path with a null
   * frame. One AWJ exchange, remembered per host, forgotten when the host
   * changes (re-pointing at a backup frame mid-show must not keep the old
   * answer). A failure to ask is a failure to send, reported as such; it is
   * never resolved by assuming.
   */
  const known = { host: null, platform: null };
  const IDENTITY = {
    /* LivePremier keeps identity per frame; a Midra or Alta names its platform. */
    nlc: 'DeviceObject/system/$device/@items/1/@props/dev',
    mng: 'DeviceObject/system/@props/platformLabel'
  };
  async function platformFor(host) {
    if (known.host === host && known.platform) return known.platform;
    const replies = await talk(host, [{ op: 'get', path: IDENTITY.nlc }, { op: 'get', path: IDENTITY.mng }]);
    /* A path the device has answers with that path echoed and a value; one it
       does not have answers with an empty path and null. Matching on the
       echoed path is what makes this a fact about the device rather than a
       guess about a string. */
    const answered = (path) => replies.find((r) => r.path === path && typeof r.value === 'string' && r.value !== '');
    const nlc = answered(IDENTITY.nlc);
    const mng = answered(IDENTITY.mng);
    if (!nlc && !mng) throw new Error('it answered neither identity path — is AWJ enabled on it?');
    const platform = nlc ? LIVEPREMIER : MIDRA;
    known.host = host;
    known.platform = platform;
    onPlatform(platform.name);
    log(`OSC: ${host} is ${platform.name} (${(nlc || mng).value}) — addresses resolve for it`);
    return platform;
  }

  /*
   * Whether a destination is in service, asked of the switcher.
   *
   * A Midra has four screens and four auxes whether or not any are set up,
   * and it accepts a take or a recall to one that is not: on 2026-12-13 a
   * Pulse 4K (3.3.10) with screens 2-4 disabled in its applied preconfig did
   * exactly that from the Console, and both screens stuck mid-transition
   * until a reboot. This process holds no store, so it asks — one AWJ get,
   * remembered for a couple of seconds so a fader's stream does not pay a
   * round trip per packet. Only an explicit "no" refuses: a device that does
   * not answer the path is let through as before, rather than guessed at.
   */
  const SERVICE_TTL_MS = 2000;
  const service = new Map();
  async function inService(host, platform, id) {
    const key = `${host}|${id}`;
    const hit = service.get(key);
    if (hit && Date.now() - hit.at < SERVICE_TTL_MS) return hit.verdict;
    const dialect = platform === MIDRA ? MNG : NLC;
    const probe = dialect.serviceProbe(id);
    if (!probe) return null;
    const paths = probe.paths.map(toAwj);
    const replies = await talk(host, paths.map((path) => ({ op: 'get', path })));
    const values = paths.map((path) => {
      const r = replies.find((x) => x.path === path);
      return r ? r.value : undefined;
    });
    const verdict = probe.inService(values);
    service.set(key, { at: Date.now(), verdict });
    return verdict;
  }

  async function dispatch(msg) {
    const seen = { address: msg.address, args: msg.args };
    /*
     * A plugin's half of the address space, answered before the switcher is
     * consulted at all.
     *
     * ⚠️ These addresses are **the plugins' own**, not mynah's — mynah
     * describes the switcher, and has no business describing a router in
     * front of it or anything else a plugin talks to. A contribution may still
     * decline an address (null), which is how an address it does not
     * recognise falls through to the switcher untouched.
     *
     * No switcher is required. A matrix route does not touch the device, so
     * refusing it because no frame is configured, or because the frame is
     * unreachable, would be refusing it for a reason that has nothing to do
     * with it.
     */
    const owner = oscAddressFor(addresses(), msg.address);
    if (owner) {
      let answer;
      try {
        answer = await owner.handle(msg.address, msg.args, { types: msg.types });
      } catch (err) {
        answer = { ok: false, error: err && err.message ? err.message : String(err) };
      }
      if (answer) {
        if (!answer.ok) return { ...seen, summary: answer.summary, error: answer.error || 'refused' };
        return { ...seen, summary: answer.summary, writes: answer.count || 0 };
      }
    }

    /*
     * Resolved from the decoded message, never from a rendered line.
     *
     * `resolveOsc` takes an address and already-typed arguments, which is what
     * came off the wire. Rendering the message back to text and re-parsing it
     * would lose exactly the things OSC bothers to type — a float that happens
     * to be whole would come back an int, and a string argument with a space
     * in it would come back as two arguments. A memory label is a string with
     * spaces in it.
     *
     * No `buffer` fact is supplied, so `preview` and `program` are refused
     * with their own explanation rather than guessed at. That is the right
     * answer and not a gap: this process holds no store mirror, the take state
     * is device state, and a fader that landed in whichever buffer happened to
     * be live would be the exact failure rule 5 exists to prevent. A sender
     * that wants a live layer addresses the buffer — /a, /b, /c.
     */
    const host = deviceHost();
    if (!host) return { ...seen, error: 'no switcher configured' };

    /*
     * A button release is recognised before the switcher is consulted. Rule 2
     * of the dictionary — a trigger with a zero argument is the release half
     * of a press — holds on both platforms, and a release that had to wait on
     * an AWJ round trip, or failed because the box was unreachable, would be
     * logged as an error for doing exactly the right thing. Resolving against
     * LivePremier's spelling is enough to see it: a release is an empty op
     * list either way, and anything that is not a release is resolved again
     * below, for the platform that is really there.
     */
    let platform = known.host === host ? known.platform : null;
    if (!platform) {
      const probe = resolveOsc(msg, { params: paramsFor(LIVEPREMIER), platform: LIVEPREMIER });
      if (probe.ok && probe.ops.length === 0) return { ...seen, summary: probe.summary, writes: 0 };
    }

    /* Spelled for the switcher that is actually there. The first packet after
       a start, or after re-pointing, pays one AWJ round trip to find out. */
    if (!platform) {
      try {
        platform = await platformFor(host);
      } catch (err) {
        return { ...seen, error: `could not identify ${host}: ${err.message}` };
      }
    }

    /* Asked only for a message with a string argument — the only place a
       variable can be — so a fader's stream of floats never waits on it. */
    let vars;
    if (variables && msg.args.some((a) => typeof a === 'string')) {
      try {
        const resolve = await variables();
        if (resolve) vars = { resolve };
      } catch (err) {
        log(`OSC: variables could not be read: ${err.message}`);
      }
    }

    const resolved = resolveOsc(msg, { params: paramsFor(platform), platform, vars });

    if (!resolved.ok) return { ...seen, error: resolved.errors[0].message };

    if (resolved.ops.length === 0) {
      /* A button release. Logged rather than dropped, so a surface sending
         something correctly ignored still shows up when someone is wondering
         why nothing happened. */
      return { ...seen, summary: resolved.summary, writes: 0 };
    }

    /* Not to a destination the switcher has out of service — see `inService`. */
    const dest = destinationOf(msg.address);
    if (dest) {
      let verdict;
      try {
        verdict = await inService(host, platform, dest);
      } catch (err) {
        return { ...seen, error: `could not ask ${host} whether ${dest} is in service: ${err.message}` };
      }
      if (verdict === false) return { ...seen, error: `${dest} is not in service on this switcher — not sent` };
    }

    try {
      await talk(host, resolved.ops.map((op) => ({ op: 'replace', path: op.path.toAwj(), value: op.value })));
      return {
        ...seen,
        summary: resolved.summary,
        writes: resolved.ops.length,
        paths: resolved.ops.map((op) => op.path.toAwj()),
      };
    } catch (err) {
      return { ...seen, error: err.message };
    }
  }

  return {
    /** Never throws: whatever goes wrong comes back as the answer's `error`. */
    async dispatch(msg) {
      try {
        return await dispatch(msg);
      } catch (err) {
        return { address: msg.address, args: msg.args, error: err && err.message ? err.message : String(err) };
      }
    },
  };
}

/* ------------------------------------------------------------------- server */

/**
 * Listen for OSC and drive a switcher with it.
 *
 * @param {object} opts
 * @param {number} [opts.port]        UDP port to bind
 * @param {string} [opts.address]     interface to bind. Loopback by default.
 * @param {() => string|null} opts.deviceHost  the current switcher, read per
 *   message rather than captured — the operator can re-point at a backup frame
 *   without restarting anything, and an OSC input that kept driving the old box
 *   afterwards would be the worst possible version of that feature.
 * @param {(entry: object) => void} [opts.onActivity]  every message and what
 *   became of it, for the console log
 * @param {(msg: string) => void} [opts.log]
 * @param {(messages: object[]) => Promise<object[]>} [opts.awj]  one AWJ
 *   exchange — the OSC input plugin hands its own `ctx.awj`, which knows how
 *   the app reaches the switcher. Without one, a connection is opened to
 *   `deviceHost()` on the AWJ port, which is what the tests do. `deviceHost`
 *   is still asked either way: it says whether there is a switcher at all, and
 *   which one the platform was learned from.
 * @param {() => Array<{prefix: string, handle: Function}>} [opts.addresses]
 *   the address subtrees plugins answer — `oscAddress` contributions, see
 *   `src/core/contributions.js`. Read per message, so a plugin switched on or
 *   off changes what is answered without rebinding the socket. Matrix
 *   Routing's `/lp/matrix/…` is one.
 * @param {() => Promise<Function|null>} [opts.variables]  a resolver for
 *   variables in arguments, `(name, kind) => answer`, asked per message so a
 *   definition changed in the panel applies to the next packet. Null, or
 *   absent, and every variable is refused.
 */
export function createOscServer({
  port = DEFAULT_OSC_PORT,
  address = '127.0.0.1',
  deviceHost,
  addresses = () => [],
  onActivity = () => {},
  log = () => {},
  /* The device's AWJ port. Fixed by the vendor; overridable so a test can
     stand a fake device up on an ephemeral port. */
  awjPort = AWJ_PORT,
  awj = null,
  variables = null,
}) {
  const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  const state = {
    listening: false, port, address, received: 0, sent: 0, failed: 0, lastError: null,
    /* Which platform addresses are being spelled for, once the switcher has
       been asked — see `platformFor`. Shown on the settings page. */
    platform: null
  };
  const dispatcher = createOscDispatcher({
    deviceHost, addresses, log, awjPort, awj, variables,
    onPlatform: (name) => { state.platform = name; },
  });

  socket.on('error', (err) => {
    state.lastError = err.message;
    log(`OSC: ${err.message}`);
    /* A bind failure leaves the socket unusable. Reported through state rather
       than thrown, because it happens asynchronously after `start()` returned
       and there is nobody left holding a promise to reject. */
    try { socket.close(); } catch { /* already gone */ }
    state.listening = false;
  });

  socket.on('message', (packet, rinfo) => {
    state.received++;
    const from = `${rinfo.address}:${rinfo.port}`;

    let messages;
    try {
      messages = decode(packet);
    } catch (err) {
      state.failed++;
      return note({ from, address: '(undecodable)', error: err.message });
    }

    for (const msg of messages) {
      void dispatcher.dispatch(msg).then((entry) => {
        if (entry.error) state.failed++;
        else state.sent += entry.writes || 0;
        note({ from, ...entry });
      });
    }
  });

  function note(entry) {
    const full = { at: Date.now(), ...entry };
    if (entry.error) log(`OSC ${entry.address} from ${entry.from}: ${entry.error}`);
    try { onActivity(full); } catch { /* a listener must not take the socket down */ }
  }

  return {
    state,

    /**
     * Bind, and settle either way. A bind that fails (EADDRINUSE, EACCES, an
     * address this machine does not have) rejects with the socket's own
     * error — until 2026-12-13 it was reported only through `state` and the
     * promise never settled, which wedged the OSC input plugin's apply queue:
     * every later settings change waited behind it until LPP restarted.
     */
    start() {
      return new Promise((resolve, reject) => {
        const failed = (err) => reject(err);
        socket.once('error', failed);
        socket.bind(port, address, () => {
          socket.off('error', failed);
          state.listening = true;
          state.lastError = null;
          /* The bound port, not the requested one. They differ when 0 was
             asked for, and the settings page prints this — a page saying
             "listening on :0" would be worse than saying nothing. */
          const bound = socket.address();
          state.port = bound.port;
          state.address = bound.address;
          log(`OSC listening on ${state.address}:${state.port} — writes go out over AWJ on ${AWJ_PORT}`);
          resolve(state);
        });
      });
    },

    stop() {
      return new Promise((resolve) => {
        if (!state.listening) return resolve();
        state.listening = false;
        socket.close(() => resolve());
      });
    },
  };
}

const fmt = (v) => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? `<${v.length}B>` : String(v));
