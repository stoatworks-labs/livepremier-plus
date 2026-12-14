/*
 * Slide Sender — the plugin's server half, and all of it: a PowerPoint add-in
 * asks this app what sizes the switcher draws at and sends it pictures.
 *
 *   GET     /__lpp/slide-sender/manifest.xml          the add-in's manifest, for this port
 *   GET     /__lpp/slide-sender/photoshop.ccx         the Photoshop panel, to double-click
 *   GET     /__lpp/plugins/slide-sender/pane/…         the add-in's pane (plain files)
 *   GET     /__lpp/slide-sender/api/targets          sizes, library, places
 *   POST    /__lpp/slide-sender/api/send?place=…&stem=…   a PNG in, where it went out
 *   OPTIONS /__lpp/slide-sender/api/*                CORS preflight (the dev server)
 *
 * ## Why here, and why the pane is served from here too
 *
 * The switcher's API is plain HTTP on its own address and answers no CORS, so
 * an add-in cannot call it. This app is already on the machine, already knows
 * the switcher, and already has the library and still logic in `src/core/`.
 *
 * The pane itself is served by this app as well, from `pane/` in this folder
 * (the add-in's build, copied in by its `scripts/export-to-lpp.sh`), and
 * PowerPoint loads it from `http://localhost`. A pane hosted on HTTPS cannot
 * do the job on a Mac: PowerPoint's WebKit refuses every request from an
 * HTTPS page to `http://localhost` or `127.0.0.1` ("Load failed", nothing
 * leaves the machine; measured on PowerPoint for Mac 16, macOS 26), while
 * PowerPoint for Mac does load a pane from plain `http://localhost`. Served
 * from here, the pane and these routes are one origin: no CORS, no
 * certificate, no hosting, and the pane always matches this app's routes.
 *
 * ## How it reaches the switcher — and why that is allowed
 *
 * AGENTS.md says the server opens AWJ only for one-shot exchanges and never
 * mirrors state. This keeps to it:
 *
 *   - **The store is read whole, per request, and thrown away.** `GET
 *     /api/stores/device` is what the Web RCS hydrates from; it is not a
 *     subscription and nothing here keeps it past the answer (a LivePremier's
 *     is ~120 MB and takes ~3 s; a send reads it fresh, because a plan made on
 *     an old one could upload over a slot someone has just filled).
 *   - **The upload is the vendor's own HTTP route**, as the page's is.
 *   - **Reads-back and writes are one AWJ exchange each** (`server/awj.js`),
 *     opened and closed. Nothing here touches the store mirror.
 *
 * ## Who may call it
 *
 * The routes write to a switcher, so a cross-site page must not reach them.
 * A request carrying an `Origin` is answered only for this app's own origin
 * (the pane served from `pane/`), `DEFAULT_ORIGINS` (the add-in's dev server)
 * and the plugin's `origins` setting; a preflight from anywhere else is
 * refused, and so the browser never sends the request.
 * `Access-Control-Allow-Private-Network` is said for Chromium's Private
 * Network Access, which asks before a page calls a loopback address.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { exchange } from '../../server/awj.js';
import { toAwj } from '../../src/core/paths.js';
import { DeviceStore } from '../../src/core/device-store.js';
import {
  readTargets, planSend, fileNameFor, slotStatusPaths, normaliseSettings, originAllowed, manifestFor
} from './core.js';

export const settings = { normalise: normaliseSettings, changed: () => false };

/** The built pane's manifest, as the add-in wrote it: every URL on port 8536. */
const MANIFEST = fileURLToPath(new URL('./pane/manifest.xml', import.meta.url));

/*
 * The Photoshop panel (ps-slide-sender), packaged: a UXP plugin bundles its
 * own files, so this app only hands out the package. The panel sends no
 * Origin, so the routes below answer it as they answer curl.
 */
const CCX = fileURLToPath(new URL('./photoshop/slide-sender.ccx', import.meta.url));

const STORE_TIMEOUT_MS = 30000;
const UPLOAD_TIMEOUT_MS = 120000;
const IMPORT_MS = 60000;
/* A 16384×8192 PNG with alpha can be large; the library refuses past its own limit. */
const MAX_BYTES = 160 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A PNG's size from its IHDR, or null if it is not a PNG. */
export function pngSize(buf) {
  if (!buf || buf.length < 24 || !buf.subarray(0, 8).equals(PNG)) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

export default function activate(ctx, { fetchImpl = fetch, awj = exchange } = {}) {
  const device = () => {
    const d = ctx.device();
    if (!d) throw new ctx.HttpError(409, 'LivePremier Plus is not pointed at a switcher. Choose one on its setup page.');
    return d;
  };
  const awjHost = () => String(device()).split(':')[0];
  const awjPort = () => ctx.settings.get().awjPort;

  async function readStore() {
    let res;
    try {
      res = await fetchImpl(`http://${device()}/api/stores/device`, { signal: AbortSignal.timeout(STORE_TIMEOUT_MS) });
    } catch (err) {
      throw new ctx.HttpError(502, `could not read the switcher at ${device()}: ${err.message}`);
    }
    if (!res.ok) throw new ctx.HttpError(502, `the switcher answered ${res.status} for its store`);
    const store = new DeviceStore();
    store.hydrate(await res.json());
    return store;
  }

  async function get(paths) {
    const replies = await awj({ host: awjHost(), port: awjPort(), messages: paths.map((p) => ({ op: 'get', path: toAwj(p) })) });
    const byPath = new Map(replies.filter((r) => r && r.path).map((r) => [r.path, r.value]));
    return paths.map((p) => byPath.get(toAwj(p)));
  }

  const write = (writes) => (writes.length
    ? awj({ host: awjHost(), port: awjPort(), messages: writes.map((w) => ({ op: 'replace', path: toAwj(w.path), value: w.value })) })
    : Promise.resolve([]));

  async function upload(buf, name, slot) {
    let res;
    for (let attempt = 0; attempt < 5; attempt++) {
      const form = new FormData();
      if (slot != null) form.append('librarySlot', String(slot));
      form.append('FILES', new Blob([buf], { type: 'image/png' }), name);
      res = await fetchImpl(`http://${device()}/api/device/images/upload`, { method: 'POST', body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) });
      /* 503: another upload is running; the switcher takes one at a time. */
      if (res.status !== 503) break;
      await sleep(1500);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new ctx.HttpError(502, `the switcher refused the upload: ${res.status}${text ? ` ${text.slice(0, 120)}` : ''}`);
    }
    let answer = null;
    try { answer = await res.json(); } catch { answer = null; }
    const status = answer && typeof answer === 'object' ? String(answer[name] ?? Object.values(answer)[0] ?? '') : '';
    if (!/^FINISH/.test(status)) throw new ctx.HttpError(502, `the switcher did not import ${name}: ${status || 'no answer'}`);
    return status;
  }

  /** Wait until a library slot holds `name`; Midra may also have put it in a later slot. */
  async function landed(platform, candidates, name) {
    const until = Date.now() + IMPORT_MS;
    while (Date.now() < until) {
      const paths = candidates.flatMap((s) => { const p = slotStatusPaths(platform, s); return [p.isValid, p.fileName]; });
      const values = await get(paths);
      for (let i = 0; i < candidates.length; i++) {
        if (values[2 * i] === true && values[2 * i + 1] === name) return candidates[i];
      }
      await sleep(250);
    }
    return null;
  }

  /* One send at a time: each plans against the store as the last left it. */
  let queue = Promise.resolve();
  const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

  async function send({ placeId, stem, buf }) {
    const size = pngSize(buf);
    if (!size) throw new ctx.HttpError(415, 'send the picture as a PNG');
    const store = await readStore();
    const name = fileNameFor(stem);
    const plan = planSend(store, { placeId, name, stem });
    if (!plan.ok) throw new ctx.HttpError(409, plan.problems.join(' '));
    const { limits } = readTargets(store).library;
    if (size.width > limits.maxWidth || size.height > limits.maxHeight || size.width * size.height > limits.maxPixels) {
      throw new ctx.HttpError(413, `${size.width}×${size.height} is larger than the library takes (${limits.maxWidth}×${limits.maxHeight}, ${limits.maxPixels} pixels)`);
    }
    if (buf.length > limits.maxBytes) throw new ctx.HttpError(413, `the picture is ${Math.round(buf.length / 1048576)} MB; the library takes ${Math.round(limits.maxBytes / 1048576)} MB`);

    const started = Date.now();
    const status = await upload(buf, name, plan.uploadSlot);
    /* Midra picks the slot itself: the predicted one, else one a little past
       it if something else took the predicted one meanwhile. */
    const candidates = plan.platform === 'midra'
      ? Array.from({ length: 6 }, (_, i) => plan.slot + i)
      : [plan.slot];
    const slot = await landed(plan.platform, candidates, name);
    if (slot == null) throw new ctx.HttpError(504, `the switcher finished importing ${name} but no library slot reports it`);

    await write(plan.writes(slot));
    let emptied = null;
    if (plan.old != null && plan.old !== slot) {
      await write(plan.deletes(plan.old));
      emptied = plan.old;
    }
    ctx.log(`${name} (${size.width}×${size.height}) → library slot ${slot}${plan.place.id !== 'library' ? `, ${plan.place.label}` : ''}${emptied != null ? `, emptied slot ${emptied}` : ''} in ${Date.now() - started} ms`);
    return { ok: true, name, status, slot, place: plan.place.id, label: plan.place.label, emptied, width: size.width, height: size.height };
  }

  /* ------------------------------------------------------------- routes */

  const cors = (req, res) => {
    const origin = req.headers.origin;
    if (!origin) return true;
    /* The pane this app serves: same origin, so no CORS headers wanted. */
    if (origin === `http://${req.headers.host}`) return true;
    if (!originAllowed(origin, ctx.settings.get())) return false;
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'origin');
    return true;
  };

  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  async function readBody(req, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw new ctx.HttpError(413, `the picture is over ${Math.round(limit / 1048576)} MB`);
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  /* The add-in's manifest, its URLs pointed at the port this app answers on. */
  ctx.route('GET', '/manifest.xml', async (req, res) => {
    let xml;
    try { xml = await readFile(MANIFEST, 'utf8'); }
    catch { throw new ctx.HttpError(404, 'the add-in pane is not in this build (plugins/slide-sender/pane/)'); }
    const self = ctx.selfAddress(req);
    const port = self && self.port ? self.port : 8536;
    const body = manifestFor(xml, port);
    res.writeHead(200, {
      'content-type': 'application/xml; charset=utf-8',
      'content-disposition': 'attachment; filename="slide-sender.xml"',
      'cache-control': 'no-store'
    });
    res.end(body);
  });

  ctx.route('GET', '/photoshop.ccx', async (req, res) => {
    let body;
    try { body = await readFile(CCX); }
    catch { throw new ctx.HttpError(404, 'the Photoshop panel is not in this build (plugins/slide-sender/photoshop/)'); }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="Slide Sender.ccx"',
      'content-length': body.length,
      'cache-control': 'no-store'
    });
    res.end(body);
  });

  ctx.mount('/api', async (req, res, { url, rest }) => {
    const route = rest.split('?')[0];
    if (!cors(req, res)) return json(res, 403, { error: `${req.headers.origin} may not use Slide Sender. Add it under the plugin's origins setting if it should.` });

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-private-network': 'true',
        'access-control-max-age': '600'
      });
      return res.end();
    }

    try {
      if (req.method === 'GET' && route === '/targets') {
        const store = await readStore();
        return json(res, 200, { device: ctx.device(), app: 'LivePremier Plus', ...readTargets(store) });
      }
      if (req.method === 'POST' && route === '/send') {
        if (!/^image\/png\b/i.test(String(req.headers['content-type'] || ''))) throw new ctx.HttpError(415, 'send the picture as image/png');
        const placeId = String(url.searchParams.get('place') || 'library');
        const stem = String(url.searchParams.get('stem') || '').slice(0, 100);
        const buf = await readBody(req, MAX_BYTES);
        const out = await serial(() => send({ placeId, stem, buf }));
        return json(res, 200, out);
      }
      return json(res, 404, { error: 'not found' });
    } catch (err) {
      const status = err instanceof ctx.HttpError ? err.status : 500;
      if (status >= 500) ctx.log(`${req.method} ${route}: ${err.message}`);
      if (!res.headersSent) return json(res, status, { error: err.message });
      res.destroy();
    }
  });
}
