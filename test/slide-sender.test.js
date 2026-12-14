/*
 * Slide Sender: the sizes and places a PowerPoint add-in is shown, the rules
 * a send keeps, and the routes' CORS — against captures of the LivePremier
 * 6.2.73 and Midra 4K 3.2.29 simulators. The sends themselves were run on
 * both simulators (2026-12-14) and are not repeated here: they need a
 * switcher.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import http from 'node:http';

import { DeviceStore } from '../src/core/device-store.js';
import { ROOT } from '../src/core/paths.js';
import {
  readTargets, planSend, fileNameFor, isOurs, labelFor, normaliseSettings, originAllowed, DEFAULT_ORIGINS, manifestFor
} from '../plugins/slide-sender/core.js';
import activate, { pngSize } from '../plugins/slide-sender/server.js';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(here, 'fixtures', name), 'utf8'));

function merge(a, b) {
  if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in out ? merge(out[k], v) : v;
  return out;
}

function lpStore() {
  const s = new DeviceStore();
  s.hydrate(['sim-6.2.73-identity.json', 'sim-6.2.73-screens.json', 'sim-6.2.73-destinations.json',
    'sim-6.2.73-outputs.json', 'sim-6.2.73-backgrounds.json', 'sim-6.2.73-image-library.json'].map(fixture).reduce(merge, {}));
  return s;
}

function midraStore() {
  const s = new DeviceStore();
  s.hydrate(fixture('midra-3.2.29-backgrounds.json'));
  return s;
}

/* ---------------------------------------------------------------- names */

test('file names: prefixed, cleaned, unique per send', () => {
  const a = fileNameFor('Título: Lower third / v2', 0);
  assert.equal(a, 'pptx-Titulo-Lower-third-v2-0.png');
  assert.ok(isOurs(a));
  assert.ok(!isOurs('logo.png'));
  assert.equal(fileNameFor('', 36), 'pptx-slide-10.png');
  assert.notEqual(fileNameFor('x', 1), fileNameFor('x', 2));
  assert.ok(labelFor('A very long slide title indeed').length <= 16);
});

/* ------------------------------------------------------------ LivePremier */

test('LivePremier: sizes are the screens in service with their outputs', () => {
  const t = readTargets(lpStore());
  assert.equal(t.platform, 'livepremier');
  assert.ok(t.sizes.length > 0);
  for (const s of t.sizes) {
    assert.ok(s.canvas.width > 0 && s.canvas.height > 0, `${s.id} has a canvas`);
    for (const o of s.outputs) assert.ok(o.raster.width > 0 && o.raster.height > 0);
  }
  assert.equal(t.places[0].id, 'library');
  assert.ok(t.places.some((p) => p.kind === 'still'), 'stills are offered');
});

test('LivePremier: a free still takes a send into a clean slot, and is pointed at it', () => {
  const store = lpStore();
  const still = readTargets(store).places.find((p) => p.kind === 'still' && p.ok);
  assert.ok(still, 'the capture has a free still');
  const plan = planSend(store, { placeId: still.id, name: 'pptx-a-1.png', stem: 'Title' });
  assert.equal(plan.ok, true, plan.problems && plan.problems.join(' '));
  assert.equal(plan.uploadSlot, plan.slot);
  assert.equal(plan.old, null);
  const w = plan.writes(plan.slot);
  const key = still.id.split(':')[1];
  assert.deepEqual(w.map((x) => x.path.slice(-1)[0]), ['mode', 'source', 'rescale', 'label']);
  assert.deepEqual(w[0].path.slice(0, 4), [ROOT, 'stillList', 'items', key]);
  assert.equal(w[1].value, plan.slot);
});

test('LivePremier: a still on program, or showing someone else’s picture, is refused', () => {
  const store = lpStore();
  const still = readTargets(store).places.find((p) => p.kind === 'still' && p.ok);
  const key = still.id.split(':')[1];
  store.set([ROOT, 'stillList', 'items', key, 'status', 'pp', 'isOnProgram'], true);
  let t = readTargets(store).places.find((p) => p.id === still.id);
  assert.equal(t.ok, false);
  assert.equal(t.why, 'on program');
  assert.equal(planSend(store, { placeId: still.id, name: 'pptx-x-1.png' }).ok, false);

  const store2 = lpStore();
  const slot = readTargets(store2).library.total > 0 ? 1 : null;
  store2.set([ROOT, 'stillList', 'library', 'bankList', 'items', String(slot), 'status', 'pp', 'isValid'], true);
  store2.set([ROOT, 'stillList', 'library', 'bankList', 'items', String(slot), 'status', 'pp', 'fileName'], 'sponsor.png');
  store2.set([ROOT, 'stillList', 'items', key, 'control', 'pp', 'mode'], 'IMAGE');
  store2.set([ROOT, 'stillList', 'items', key, 'control', 'pp', 'source'], slot);
  t = readTargets(store2).places.find((p) => p.id === still.id);
  assert.equal(t.ok, false);
  assert.match(t.why, /sponsor\.png/);
});

test('LivePremier: a still showing our picture is replaced, and the old slot emptied after', () => {
  const store = lpStore();
  const still = readTargets(store).places.find((p) => p.kind === 'still' && p.ok);
  const key = still.id.split(':')[1];
  store.set([ROOT, 'stillList', 'library', 'bankList', 'items', '1', 'status', 'pp', 'isValid'], true);
  store.set([ROOT, 'stillList', 'library', 'bankList', 'items', '1', 'status', 'pp', 'fileName'], 'pptx-old-1.png');
  store.set([ROOT, 'stillList', 'items', key, 'control', 'pp', 'mode'], 'IMAGE');
  store.set([ROOT, 'stillList', 'items', key, 'control', 'pp', 'source'], 1);
  store.set([ROOT, 'stillList', 'items', key, 'status', 'pp', 'isValid'], true);
  const plan = planSend(store, { placeId: still.id, name: 'pptx-new-2.png' });
  assert.equal(plan.ok, true, plan.problems.join(' '));
  assert.equal(plan.old, 1);
  assert.notEqual(plan.slot, 1);
  assert.deepEqual(plan.deletes(1).map((w) => w.value), [false, true]);
});

/* ------------------------------------------------------------------ Midra */

test('Midra: sizes and Foreground/Background Images per screen', () => {
  const t = readTargets(midraStore());
  assert.equal(t.platform, 'midra');
  assert.ok(t.sizes.some((s) => s.id === 'S2' && s.canvas.width === 1024 && s.canvas.height === 640));
  assert.ok(t.places.some((p) => p.id === 'frg:S1:1' && p.kind === 'foreground'));
  assert.ok(t.places.some((p) => p.id === 'bkg:S1:1' && p.kind === 'background'));
  const frg = t.places.find((p) => p.id === 'frg:S2:1');
  assert.deepEqual(frg.size, { width: 1024, height: 640 });
});

test('Midra: a Foreground Image a program top layer shows is refused', () => {
  const store = midraStore();
  /* The capture's S1 program buffer is DOWN. */
  store.set([ROOT, 'screenList', 'items', '1', 'presetList', 'items', 'DOWN', 'top', 'source', 'pp', 'frame'], '2');
  const t = readTargets(store).places.find((p) => p.id === 'frg:S1:2');
  assert.equal(t.ok, false);
  assert.equal(t.why, 'on program');
  /* Preview is fine. */
  store.set([ROOT, 'screenList', 'items', '1', 'presetList', 'items', 'DOWN', 'top', 'source', 'pp', 'frame'], 'NONE');
  store.set([ROOT, 'screenList', 'items', '1', 'presetList', 'items', 'UP', 'top', 'source', 'pp', 'frame'], '2');
  assert.equal(readTargets(store).places.find((p) => p.id === 'frg:S1:2').ok, true);
});

test('Midra: an upload that would land under another frame is refused', () => {
  const store = midraStore();
  store.set([ROOT, 'screenList', 'items', '2', 'backFrameList', 'items', '4', 'control', 'pp', 'librarySlot'], '1');
  const plan = planSend(store, { placeId: 'frg:S1:3', name: 'pptx-a-1.png' });
  assert.equal(plan.ok, false);
  assert.match(plan.problems.join(' '), /slot 1.*S2 BKG4/);
  assert.equal(planSend(store, { placeId: 'library', name: 'pptx-a-1.png' }).ok, false);
});

test('Midra: a frame showing our picture is repointed, mode 1:1, then the old slot emptied', () => {
  const store = midraStore();
  /* Slot 7: in this capture S1 BKG1 points at slot 1, and a slot another frame shows is never emptied. */
  const lib = [ROOT, 'stillLibrary', 'bankList', 'items', '7', 'status', 'pp'];
  store.set([...lib, 'isValid'], true);
  store.set([...lib, 'fileName'], 'pptx-old-1.png');
  /* And slot 1 holds S1 BKG1's picture, so the upload lands past it. */
  store.set([ROOT, 'stillLibrary', 'bankList', 'items', '1', 'status', 'pp', 'isValid'], true);
  store.set([ROOT, 'stillLibrary', 'bankList', 'items', '1', 'status', 'pp', 'fileName'], 'background.png');
  const frame = [ROOT, 'screenList', 'items', '1', 'topFrameList', 'items', '3', 'control', 'pp'];
  store.set([...frame, 'librarySlot'], '7');
  store.set([...frame, 'mode'], 'CENTERED');
  const plan = planSend(store, { placeId: 'frg:S1:3', name: 'pptx-new-2.png', stem: 'Lower third' });
  assert.equal(plan.ok, true, plan.problems.join(' '));
  assert.notEqual(plan.slot, 7);
  assert.equal(plan.old, 7);
  assert.deepEqual(plan.writes(plan.slot).map((w) => [w.path.slice(-1)[0], w.value]), [['mode', '1_1'], ['librarySlot', String(plan.slot)], ['label', 'Lower third']]);

  /* Someone else's picture is left alone. */
  store.set([...lib, 'fileName'], 'logo.png');
  const t = readTargets(store).places.find((p) => p.id === 'frg:S1:3');
  assert.equal(t.ok, false);
  assert.match(t.why, /logo\.png/);
});

/* ------------------------------------------------------------- settings */

test('settings: AWJ port and extra origins, cleaned', () => {
  assert.deepEqual(normaliseSettings({}), { awjPort: 10606, origins: [] });
  const s = normaliseSettings({ awjPort: 10610, origins: ['https://example.com/', 'javascript:alert(1)', 'https://example.com'] });
  assert.deepEqual(s, { awjPort: 10610, origins: ['https://example.com'] });
  assert.ok(originAllowed(DEFAULT_ORIGINS[0], s));
  assert.ok(originAllowed('https://example.com', s));
  assert.ok(!originAllowed('https://evil.example', s));
  assert.ok(!originAllowed(undefined, s));
});

test('pngSize reads IHDR and refuses what is not a PNG', () => {
  const b = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b);
  b.writeUInt32BE(3840, 16);
  b.writeUInt32BE(1080, 20);
  assert.deepEqual(pngSize(b), { width: 3840, height: 1080 });
  assert.equal(pngSize(Buffer.from('GIF89a........................')), null);
});

/* ------------------------------------------------------------------ CORS */

async function withServer(fn) {
  class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
  let mount;
  const routes = {};
  activate({
    device: () => '127.0.0.1:1',
    settings: { get: () => normaliseSettings({}) },
    HttpError,
    log: () => {},
    mount: (_p, h) => { mount = h; },
    route: (_m, p, h) => { routes[p] = h; },
    selfAddress: (req) => ({ host: '127.0.0.1', port: Number(String(req.headers.host).split(':')[1]), loopback: true })
  }, { fetchImpl: async () => { throw new Error('no switcher in tests'); } });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (routes[url.pathname]) {
      try { await routes[url.pathname](req, res); }
      catch (e) { res.writeHead(e.status || 500); res.end(e.message); }
      return;
    }
    mount(req, res, { url, rest: req.url.replace(/^\/api/, '') });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try { await fn(base); } finally { server.close(); }
}

test('CORS: the add-in’s origin gets a preflight with Private Network Access; others get 403', async () => {
  await withServer(async (base) => {
    let r = await fetch(`${base}/send`, { method: 'OPTIONS', headers: { origin: DEFAULT_ORIGINS[0], 'access-control-request-private-network': 'true' } });
    assert.equal(r.status, 204);
    assert.equal(r.headers.get('access-control-allow-origin'), DEFAULT_ORIGINS[0]);
    assert.equal(r.headers.get('access-control-allow-private-network'), 'true');
    r = await fetch(`${base}/send`, { method: 'OPTIONS', headers: { origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    r = await fetch(`${base}/send?place=library`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'image/png' }, body: 'x' });
    assert.equal(r.status, 403);
    /* Not a PNG content type: refused before anything reaches a switcher. */
    r = await fetch(`${base}/send`, { method: 'POST', headers: { origin: DEFAULT_ORIGINS[0], 'content-type': 'application/octet-stream' }, body: 'x' });
    assert.equal(r.status, 415);
    assert.equal(r.headers.get('access-control-allow-origin'), DEFAULT_ORIGINS[0]);
    /* No switcher behind it: a 502 that says so. */
    r = await fetch(`${base}/targets`);
    assert.equal(r.status, 502);
  });
});

test('CORS: the pane this app serves is its own origin, and needs no entry', async () => {
  await withServer(async (base) => {
    const self = new URL(base).origin;
    const r = await fetch(`${base}/send`, { method: 'POST', headers: { origin: self, 'content-type': 'application/octet-stream' }, body: 'x' });
    assert.equal(r.status, 415);
    assert.equal(r.headers.get('access-control-allow-origin'), null);
  });
});

test('the manifest is served for the port this app answers on', async () => {
  const xml = '<a href="http://localhost:8536/__lpp/plugins/slide-sender/pane/taskpane.html"/><i src="http://localhost:8536/__lpp/plugins/slide-sender/pane/icons/icon-16.png"/>';
  assert.equal(manifestFor(xml, 8536), xml);
  const moved = manifestFor(xml, 9100);
  assert.ok(!moved.includes(':8536'));
  assert.equal(moved.split('http://localhost:9100/__lpp/plugins/slide-sender/pane/').length, 3);
  assert.throws(() => manifestFor('<a href="https://elsewhere.example/taskpane.html"/>', 9100), /does not point/);
  await withServer(async (base) => {
    const r = await fetch(`${new URL(base).origin}/manifest.xml`);
    const port = new URL(base).port;
    if (r.status === 404) return; // the pane is not built into this checkout
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /xml/);
    const body = await r.text();
    assert.ok(body.includes(`http://localhost:${port}/__lpp/plugins/slide-sender/pane/taskpane.html`));
    assert.ok(!body.includes('localhost:8536'));
  });
});

test('the Photoshop panel is served as a .ccx to double-click', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${new URL(base).origin}/photoshop.ccx`);
    if (r.status === 404) return; // the panel is not built into this checkout
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-disposition'), /\.ccx/);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.equal(buf.readUInt32LE(0), 0x04034b50); // a zip
    assert.ok(buf.includes(Buffer.from('manifest.json')));
  });
});
