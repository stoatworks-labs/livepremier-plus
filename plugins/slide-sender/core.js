/*
 * Slide Sender — what a PowerPoint add-in may ask of the switcher, worked out
 * from a store snapshot. No I/O: `server.js` fetches the store, uploads and
 * writes; this file says what the switcher has, where a picture may go, and
 * which writes put it there.
 *
 * The add-in (`stoatworks-labs/pptx-slide-sender-addin`) shows two things:
 *
 *   - **Sizes**: every screen and aux canvas in service, with the outputs on
 *     it — raster and place on the canvas — so a deck can be made at exactly
 *     the size the switcher draws.
 *   - **Places** a picture can be sent to: the image library alone, and the
 *     frames that show a library picture — a still on a LivePremier, a
 *     Foreground or Background Image on a Midra 4K or Alta 4K.
 *
 * ## The rules a send keeps
 *
 * - **Never on program.** A place whose picture is on the program bus right
 *   now is refused, whatever it shows. Preview is allowed: that is where a
 *   picture is looked at.
 * - **Only a place that is empty, or that shows a picture this plugin sent.**
 *   A picture of ours is named `pptx-…`. Anything else on a still or a frame
 *   is someone's logo, and is not ours to replace.
 * - **Replacing never blanks.** A new picture goes into an empty library
 *   slot, the place is pointed at it, and only then is the old slot emptied —
 *   and only when it was ours and nothing else points at it. Timer Image's
 *   ping-pong, for the same reason.
 * - **An upload never lands under somebody else's frame.** On a Midra the
 *   switcher picks the slot (the lowest empty one, even one a frame points
 *   at); a send whose predicted slot another frame points at is refused. On a
 *   LivePremier the slot is named, and only a clean one is used (`uploadSlots`
 *   without `assigned`).
 */

import { ROOT } from '../../src/core/paths.js';
import { dialectFor, MNG, NLC } from '../../src/core/dialect.js';
import { listDestinations, presetBanks } from '../../src/core/screens.js';
import { screenOutputs } from '../../src/core/pitch.js';
import {
  readLibrary as nlcLibrary, readStills, stillsOnBus, uploadSlots, stillName,
  stillWrites, libraryDeletePath, pulse, LABEL_MAX, CAPACITY_FORMAT
} from '../../src/core/stills.js';
import {
  readLibrary as mngLibrary, nextSlots, framesOn, libraryDeleteWrites as mngDeleteWrites
} from '../../src/core/library-mng.js';

const pp = (node) => (node && typeof node === 'object' && node.pp) || {};
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Four Foreground and four Background Images per screen on a Midra. */
export const FRAME_COUNT = 4;

/** What a picture of ours is called: `pptx-<stem>-<time>.png`. */
export const PREFIX = 'pptx-';
export const isOurs = (fileName) => String(fileName || '').startsWith(PREFIX);

/**
 * A file name for a picture: the prefix, the stem the add-in gave (a slide's
 * title, say) cut to letters, digits and dashes, and a base-36 time so two
 * sends of one slide never share a name — a slot is found again by its name.
 */
export function fileNameFor(stem, now = Date.now()) {
  const clean = String(stem || 'slide')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'slide';
  return `${PREFIX}${clean}-${now.toString(36)}.png`;
}

/** A label for a still or a frame, from the stem, cut to what the switcher keeps. */
export const labelFor = (stem) => String(stem || '').trim().slice(0, LABEL_MAX);

/** The platform a store is from: `'livepremier'`, `'midra'`, or null before it says. */
export function platformOf(store) {
  const d = store && store.ready ? dialectFor(store) : null;
  if (d === NLC) return 'livepremier';
  if (d === MNG) return 'midra';
  return null;
}

/* ------------------------------------------------------------------ sizes */

/**
 * Every screen and aux in service, with its canvas and the outputs on it:
 * `[{ id, kind, label, canvas: {width, height}, outputs: [{ key, raster:
 * {width, height}, canvas: {x, y, width, height}, state, rotation }] }]`.
 * An output's `canvas` rectangle is its footprint on the screen canvas; its
 * `raster` is the picture it drives.
 */
export function readSizes(store) {
  if (!platformOf(store)) return [];
  return listDestinations(store)
    .filter((d) => (d.kind === 'screen' || d.kind === 'aux') && d.canvas && d.canvas.width > 0 && d.canvas.height > 0)
    .map((d) => ({
      id: d.id,
      kind: d.kind,
      label: d.label || '',
      canvas: { width: d.canvas.width, height: d.canvas.height },
      outputs: screenOutputs(store, d.id)
        .filter((o) => o.pxWidth > 0 && o.pxHeight > 0)
        /* A grouped follower, clone or duplicate shows another output's
           picture: it is not a size of its own. */
        .filter((o) => !o.state || o.state === 'USED')
        .map((o) => ({
          key: String(o.key),
          raster: { width: o.pxWidth, height: o.pxHeight },
          canvas: { x: o.canvasX, y: o.canvasY, width: o.footprintWidth || o.pxWidth, height: o.footprintHeight || o.pxHeight },
          state: o.state || null,
          rotation: o.rotation && o.rotation !== 'NONE' ? String(o.rotation) : null
        }))
    }));
}

/* ----------------------------------------------------------------- places */

/** The library, in one shape for both platforms. */
function library(store) {
  const p = platformOf(store);
  const lib = p === 'midra' ? mngLibrary(store) : nlcLibrary(store);
  const byslot = new Map(lib.slots.map((s) => [s.slot, s]));
  return { ...lib, byslot, free: lib.slots.filter((s) => s.free).length, total: lib.slots.length };
}

const fileIn = (lib, slot) => {
  const s = lib.byslot.get(Number(slot));
  return s && !s.free ? s : null;
};

/* --------------------------- LivePremier: stills */

/** The size a still's capacity holds, when the switcher says it in a format name we know. */
function stillSize(capability) {
  const f = CAPACITY_FORMAT[capability];
  if (f === 'HDTV_1080P') return { width: 1920, height: 1080 };
  if (f === 'UHDTV_2160P') return { width: 3840, height: 2160 };
  if (f === 'COMPUTER_5120_2880_RB') return { width: 5120, height: 2880 };
  return null;
}

function nlcPlaces(store, lib) {
  const bus = stillsOnBus(store);
  return readStills(store).filter((s) => s.fitted).map((s) => {
    const shows = s.mode === 'IMAGE' && Number.isInteger(s.source) ? fileIn(lib, s.source) : null;
    let why = null;
    if (!s.enabled || s.outOfService) why = 'out of service in the applied preconfig';
    else if (bus.get(s.key) === 'program') why = 'on program';
    else if (s.onOutput) why = `claimed by output ${s.onOutput}`;
    else if (s.inSet) why = 'in a background set';
    else if (!s.free && !(shows && isOurs(shows.fileName))) why = shows ? `shows ${shows.fileName}` : 'in use';
    return {
      id: `still:${s.key}`,
      kind: 'still',
      label: stillName(s),
      size: stillSize(s.capability),
      shows: shows ? shows.fileName : null,
      onPreview: bus.get(s.key) === 'preview',
      ok: !why,
      why
    };
  });
}

/* --------------------------- Midra / Alta: frames */

const screenKey = (id) => String(id).replace(/^S/, '');
const screenPath = (id, ...tail) => [ROOT, 'screenList', 'items', screenKey(id), ...tail];
const LISTS = { foreground: 'topFrameList', background: 'backFrameList' };
const WORD = { foreground: 'Foreground Image', background: 'Background Image' };
const ABBR = { foreground: 'FRG', background: 'BKG' };

export const framePath = (kind, screen, frame, prop) =>
  screenPath(screen, LISTS[kind], 'items', String(frame), 'control', 'pp', prop);

/** The screens that have frames, with their canvas. */
function mngScreens(store) {
  return listDestinations(store).filter((d) => d.kind === 'screen');
}

/** Whether a screen's program buffer shows a frame. */
function frameOnProgram(store, kind, screen, frame) {
  const prog = presetBanks(store, screen).program;
  if (!prog) return false;
  if (kind === 'foreground') {
    return String(pp(store.get(screenPath(screen, 'presetList', 'items', prog, 'top', 'source'))).frame ?? 'NONE') === String(frame);
  }
  const set = String(pp(store.get(screenPath(screen, 'presetList', 'items', prog, 'background', 'source'))).set ?? 'NONE');
  if (set === 'NONE') return false;
  const node = store.get(screenPath(screen, 'backgroundSetList', 'items', set)) || {};
  const want = `PRESET_FRAME_${frame}`;
  if (pp(node.control).singleContent === want) return true;
  const outs = (node.outputList && node.outputList.items) || {};
  return Object.values(outs).some((o) => pp(o && o.control).multiContent === want);
}

function mngPlaces(store, lib) {
  const out = [];
  for (const d of mngScreens(store)) {
    for (const kind of ['foreground', 'background']) {
      const items = store.get(screenPath(d.id, LISTS[kind], 'items')) || {};
      for (let k = 1; k <= FRAME_COUNT; k++) {
        const node = items[String(k)];
        if (!node) continue;
        const ctl = pp(node.control);
        const slot = String(ctl.librarySlot ?? 'NONE');
        const shows = slot !== 'NONE' ? fileIn(lib, slot) : null;
        let why = null;
        if (frameOnProgram(store, kind, d.id, k)) why = 'on program';
        else if (shows && !isOurs(shows.fileName)) why = `shows ${shows.fileName}`;
        out.push({
          id: `${ABBR[kind].toLowerCase()}:${d.id}:${k}`,
          kind,
          screen: d.id,
          frame: k,
          label: `${d.id} ${WORD[kind]} ${k}${ctl.label ? ` “${ctl.label}”` : ''}`,
          /* A frame is shown 1:1 on the screen's canvas. */
          size: { width: d.canvas.width, height: d.canvas.height },
          shows: shows ? shows.fileName : null,
          ok: !why,
          why
        });
      }
    }
  }
  return out;
}

/**
 * Everything the add-in shows: the platform, the sizes, the library and the
 * places a picture can go.
 */
export function readTargets(store) {
  const platform = platformOf(store);
  if (!platform) return { platform: null, sizes: [], library: null, places: [] };
  const lib = library(store);
  const places = [
    { id: 'library', kind: 'library', label: 'Image library only', size: null, shows: null, ok: true, why: null },
    ...(platform === 'midra' ? mngPlaces(store, lib) : nlcPlaces(store, lib))
  ];
  return {
    platform,
    sizes: readSizes(store),
    library: { free: lib.free, total: lib.total, limits: lib.limits },
    places
  };
}

/* ------------------------------------------------------------------ a send */

/**
 * What sending a picture named `name` to `placeId` will do, or why it may
 * not:
 *
 *   { ok, problems, platform, place, slot, uploadSlot, old, writes(slot), deletes }
 *
 * - `uploadSlot`: the slot named in the upload (LivePremier), else null;
 * - `slot`: where the picture is expected to land (LivePremier: that slot;
 *   Midra: the switcher's choice, predicted);
 * - `writes(slot)`: the writes that point the place at the slot it landed in;
 * - `old`: the slot of ours the place showed, emptied after it has moved, or
 *   null; `deletes(old)` the writes that empty it.
 */
export function planSend(store, { placeId, name, stem }) {
  const platform = platformOf(store);
  const problems = [];
  if (!platform) return { ok: false, problems: ['The switcher has not said what it is yet.'] };
  const lib = library(store);
  const targets = readTargets(store);
  const place = targets.places.find((p) => p.id === placeId) || null;
  if (!place) return { ok: false, problems: [`There is no ${placeId} on this switcher.`] };
  if (!place.ok) problems.push(`${place.label} is ${place.why}.`);
  const label = labelFor(stem);

  if (platform === 'livepremier') {
    const [first] = uploadSlots(store);
    if (!first) problems.push('The image library has no clean empty slot.');
    const slot = first ? first.slot : null;
    let old = null;
    let writes = () => [];
    if (place.kind === 'still') {
      const key = placeId.split(':')[1];
      const still = readStills(store).find((s) => s.key === key);
      if (still && still.mode === 'IMAGE' && Number.isInteger(still.source)) {
        const shows = fileIn(lib, still.source);
        const others = readStills(store).filter((s) => s.key !== key && s.mode === 'IMAGE' && s.source === still.source);
        if (shows && isOurs(shows.fileName) && !others.length) old = still.source;
      }
      /* Downscale to capacity only if it has to: a picture made at the
         still's size goes in untouched. */
      writes = (landed) => stillWrites(key, landed, label, 'SCALE_TO_CAPABILITY');
    }
    return {
      ok: !problems.length,
      problems,
      platform,
      place,
      name,
      uploadSlot: slot,
      slot,
      old,
      writes,
      deletes: (s) => pulse(libraryDeletePath(s))
    };
  }

  /* Midra 4K / Alta 4K */
  const [predicted] = nextSlots(lib, 1);
  if (predicted === undefined) problems.push(`The image library is full (${lib.total} slots).`);
  let old = null;
  let writes = () => [];
  if (place.kind === 'foreground' || place.kind === 'background') {
    const { kind, screen, frame } = place;
    const cur = String(store.get(framePath(kind, screen, frame, 'librarySlot')) ?? 'NONE');
    if (cur !== 'NONE') {
      const shows = fileIn(lib, cur);
      const others = framesOn(store, cur).filter((x) => !(x.list === LISTS[kind] && x.screen === screen && Number(x.index) === frame));
      if (shows && isOurs(shows.fileName) && !others.length) old = Number(cur);
    }
    if (predicted !== undefined) {
      const others = framesOn(store, predicted).filter((x) => !(x.list === LISTS[kind] && x.screen === screen && Number(x.index) === frame));
      if (others.length) problems.push(`The upload would land in empty library slot ${predicted}, which ${others.map((o) => o.name).join(', ')} ${others.length === 1 ? 'points' : 'point'} at — it would show this picture there too. Point ${others.length === 1 ? 'it' : 'them'} elsewhere, or fill the slot.`);
    }
    writes = (landed) => {
      const w = [];
      if (store.get(framePath(kind, screen, frame, 'mode')) !== '1_1') w.push({ path: framePath(kind, screen, frame, 'mode'), value: '1_1' });
      w.push({ path: framePath(kind, screen, frame, 'librarySlot'), value: String(landed) });
      if (label) w.push({ path: framePath(kind, screen, frame, 'label'), value: label });
      return w;
    };
  } else if (predicted !== undefined) {
    const others = framesOn(store, predicted);
    if (others.length) problems.push(`The upload would land in empty library slot ${predicted}, which ${others.map((o) => o.name).join(', ')} ${others.length === 1 ? 'points' : 'point'} at — it would show this picture there. Point ${others.length === 1 ? 'it' : 'them'} elsewhere, or fill the slot.`);
  }
  return {
    ok: !problems.length,
    problems,
    platform,
    place,
    name,
    uploadSlot: null,
    slot: predicted ?? null,
    old,
    writes,
    deletes: (s) => mngDeleteWrites(s)
  };
}

/** The library slot's status leaves a send reads back over AWJ. */
export const slotStatusPaths = (platform, slot) => {
  const base = platform === 'midra'
    ? [ROOT, 'stillLibrary', 'bankList', 'items', String(slot), 'status', 'pp']
    : [ROOT, 'stillList', 'library', 'bankList', 'items', String(slot), 'status', 'pp'];
  return { isValid: [...base, 'isValid'], fileName: [...base, 'fileName'] };
};

/* ------------------------------------------------------------------ CORS */

/**
 * Origins other than this app's own that may call the routes: the add-in's
 * dev server, which `scripts/sideload-mac.sh --dev` points PowerPoint at. The
 * pane itself is served by this app, so it needs no entry.
 */
export const DEFAULT_ORIGINS = ['http://localhost:3100'];

/** The pane's address in a manifest the add-in wrote for port 8536. */
const PANE_AT_8536 = 'http://localhost:8536/__lpp/plugins/slide-sender/pane';

/**
 * The add-in's manifest for this app on `port`: the add-in writes it for the
 * default port, and an app on another one has to say so, or PowerPoint asks
 * the wrong port for the pane. Refuses a manifest that points anywhere else.
 */
export function manifestFor(xml, port) {
  if (!xml.includes(PANE_AT_8536)) throw new Error(`the pane's manifest does not point at ${PANE_AT_8536}`);
  return xml.split(PANE_AT_8536).join(`http://localhost:${port}/__lpp/plugins/slide-sender/pane`);
}

const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/;

export function normaliseSettings(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const port = Number(input.awjPort);
  const extra = Array.isArray(input.origins) ? input.origins : [];
  return {
    /* AWJ is 10606 on every switcher; a simulator may listen elsewhere. */
    awjPort: Number.isInteger(port) && port > 0 && port < 65536 ? port : 10606,
    origins: [...new Set(extra.map((o) => String(o).trim().replace(/\/+$/, '')).filter((o) => ORIGIN.test(o)))]
  };
}

/** Whether a page at `origin` may call these routes. */
export const originAllowed = (origin, settings) =>
  !!origin && [...DEFAULT_ORIGINS, ...((settings && settings.origins) || [])].includes(origin);
