/*
 * The two spellings of the device object model, and the one interface the
 * panels drive through.
 *
 * `core/platform.js` says there are two code families and that the object
 * model does not carry across them. This file is the consequence: every path
 * a panel reads or writes — a take, a fade time, a memory recall, which buffer
 * is on air — is asked of a *dialect*, and the dialect is chosen by which
 * family's tree the store actually contains. Nothing above this file spells a
 * collection name.
 *
 * ## The identifiers do not change; only the paths do
 *
 * A destination is `S<n>` or `A<n>` everywhere above this file, on both
 * families. That is the LivePremier spelling and it is kept on Midra 4K and
 * Alta 4K deliberately: a cue stack stores `targets: ['S1']`, the console
 * types `Screen 1`, and the panels' pickers show `S1`. Only the last step —
 * turning `S1` into a store path — differs, and it differs completely:
 *
 *   nlc   S1 -> screenAuxGroupList/items/S1          (one list for both kinds)
 *   mng   S1 -> transition/screenList/items/1        (two lists, numeric keys)
 *         A1 -> transition/auxiliaryScreenList/items/1
 *
 * So `S1` on a Midra means "screen 1" and never appears on the wire. Screen 1
 * and aux 1 on that platform are both keyed `1` in their own lists, which is
 * exactly why the kind has to live in the identifier and not in the key.
 *
 * ## Everything here was read off a running device, not the protocol guide
 *
 * The `nlc` half is the existing `core/paths.js` and `core/memories.js`,
 * verified on a live Aquilon C (6.2.73). The `mng` half was read off a live
 * Pulse 4K on firmware 3.3.10 (2026-09-12) and off the Midra 4K simulator
 * (3.2.29), whose store has the identical shape for every subtree named here.
 * The vendor's own bundle was read for the one rule that a store dump cannot
 * show — which of `UP`/`DOWN` is program — see `buffers()` below.
 *
 * ## What is the same across the families, and what is not
 *
 * Same: `PROGRAM`/`PREVIEW` as the two recall modes; `xTake`, `xCut`,
 * `xStepBack`, `xTakeAbort`, `xCopyProgramToPreview` as the transition
 * triggers; the six-valued transition status (`AT_UP`, `AT_DOWN`, four
 * in-flight states); `xRequest` as the recall trigger; save being the mirror
 * image of nothing (slot last on save, first on load); `isValid` meaning
 * "something is saved here"; `label` and `xDelete` on the slot.
 *
 * Different, and each one is a path a naive port would send into nowhere:
 *
 * - **Transition times.** nlc has `takeUpTime` and `takeDownTime`; mng has one
 *   `takeTime`. Both in tenths of a second. A fade is therefore *a list of
 *   writes*, and the cue engine asks for the list.
 * - **Preset buffers.** nlc holds three, lettered A/B/C, and which letter is
 *   up is itself device state (`presetUp`/`presetDown`). mng holds two, and
 *   they are literally named `UP` and `DOWN`, so the transition status names
 *   the buffer directly.
 * - **Banks.** nlc: `presetBank` (screens and auxes together, 1000 slots),
 *   `masterPresetBank` (500), `layerBank` (50). mng: `preset/bank` (screens,
 *   200), `preset/auxBank` (auxes, 200), `preset/masterBank` (50), and no
 *   layer bank at all. The slot metadata list is `bankList` on nlc and
 *   `slotList` on mng.
 * - **Which memory a buffer holds.** nlc publishes it in the bank
 *   (`presetBank/status/presetId/...`, keyed by letter); mng publishes it on
 *   the screen (`screenList/items/1/presetList/items/UP/status/pp/memoryId`).
 * - **Which destinations are in service.** nlc says `isUsed` on the group;
 *   mng says it in the *applied* preconfig —
 *   `preconfig/status/stateList/items/CURRENT/screenList/items/<n>/pp/enable`
 *   for screens and `.../auxiliaryScreenList/items/<n>/pp/mode !== 'DISABLE'`
 *   for auxes. Not the `preconfig/control` tree, which is what the operator
 *   has *staged*: a screen enabled there and not yet applied has no outputs.
 * - **Which layers are fitted.** nlc gates on the screen's own
 *   `layerList/items/<k>/status/pp/capability`; mng carries eight slots on
 *   every screen regardless and gates them in the same applied preconfig,
 *   `.../screenList/items/<n>/liveLayerList/items/<k>/pp/mode !== 'DISABLE'`.
 *   Same trap as `core/screens.js` describes: a preset carries geometry for
 *   every slot, fitted or not.
 */

import { ROOT } from './paths.js';
import { resolve as resolveLetters } from '../vendor/surface/preset.js';
import { layerParam, auxLayerParam } from '../vendor/surface/paths.js';
import lpCatalogue from '../vendor/surface/catalogue.json' with { type: 'json' };
import mngCatalogue from '../vendor/surface/catalogue-mng.json' with { type: 'json' };

const pp = (node) => (node && typeof node === 'object' ? node.pp : null) || {};
const num = (v) => (typeof v === 'number' ? v : null);
const text = (v) => (typeof v === 'string' ? v : null);
/** A rate in Hz from the store's own number, which is thousandths on nlc. */
const perSecond = (v, scale) => (typeof v === 'number' ? v / scale : null);

/** `S1` -> `{kind:'screen', n:'1'}`; `A2` -> `{kind:'aux', n:'2'}`. */
export function parseId(id) {
  const m = /^([SA])(\d+)$/.exec(String(id || ''));
  if (!m) return null;
  return { kind: m[1] === 'A' ? 'aux' : 'screen', n: m[2] };
}

/** The keys of a collection, in the device's order, existing items only. */
function keysOf(list) {
  const items = (list && list.items) || {};
  return Array.isArray(list && list.itemKeys) && list.itemKeys.length
    ? list.itemKeys.filter((k) => items[k])
    : Object.keys(items);
}

/**
 * The six transition states share one rule: the suffix names the end the
 * T-bar is at or came from. `RESTING` is the pair where there is no fade in
 * flight and therefore an honest answer to "which buffer is program".
 */
const RESTING = new Set(['AT_UP', 'AT_DOWN']);
const endsDown = (transition) => String(transition ?? 'AT_DOWN').endsWith('DOWN');

/* ================================================================== nlc */

/**
 * What each kind of LivePremier layer can be given, by the source's prefix —
 * `getAllowedLayerSourceTypes` in the 6.2.73 client bundle, with its
 * `NATIVESET` spelt `NATIVE` and `SCREEN_AUX` spelt `SCREEN`, as the
 * `INPUTLAYER_LOGIC` enum spells them.
 *
 * - A layer keyed `NATIVE` is the background layer, on a screen or an aux:
 *   a screen's takes only the background sets, an aux's nothing at all.
 * - An aux layer takes no colour; a screen layer does.
 * - A screen layer takes another screen only in split mode, which the vendor
 *   reads as `!isMixerModeEnabled` on the screen's own
 *   `layerList/items/<k>/status/pp`. Every fitted screen layer on the RS4
 *   (6.1.60) reads `true` and offers none; the 6.2.73 simulator had one of
 *   each on S1 (2026-10-16). An aux layer has no such flag and always may.
 */
const LAYER_SOURCE_TYPES = {
  screenBackground: ['NONE', 'NATIVE'],
  auxBackground: ['NONE'],
  screen: ['NONE', 'COLOR', 'LIVE', 'STILL'],
  screenSplit: ['NONE', 'COLOR', 'LIVE', 'STILL', 'SCREEN'],
  aux: ['NONE', 'LIVE', 'STILL', 'SCREEN']
};
const SOURCE_TYPES = new Set(Object.values(LAYER_SOURCE_TYPES).flat());

function layerSourceTypes(store, id, layer) {
  const aux = String(id).startsWith('A');
  if (String(layer) === 'NATIVE') return LAYER_SOURCE_TYPES[aux ? 'auxBackground' : 'screenBackground'];
  if (aux) return LAYER_SOURCE_TYPES.aux;
  const status = pp(store.get([ROOT, 'screenList', 'items', id, 'layerList', 'items', String(layer), 'status']));
  return LAYER_SOURCE_TYPES[status.isMixerModeEnabled ? 'screen' : 'screenSplit'];
}

/**
 * LivePremier. Every path here is byte-identical to what `core/paths.js` and
 * `core/memories.js` have always produced — the tests pin that — so the
 * existing verification on the Aquilon C carries over unchanged.
 */
export const NLC = {
  id: 'nlc',
  name: 'LivePremier',
  /** The buffers a layer path can address, in the device's own spelling. */
  bufferKeys: ['A', 'B', 'C'],

  /**
   * How many logical inputs and stills the platform numbers, fitted or not:
   * the 6.2.73 bundle's `INPUT_LOGIC` and `STILL_LOGIC` orders, and the
   * store's own `itemKeys` on the Aquilon C mini (2026-11-05: IN_1..IN_256
   * all answer, 8 of them real; 192 stills, 24 allocated). A reader with no
   * store (`server/console-switcher.js`) asks this far, because a frame's
   * inputs are not IN_1..IN_n: they follow its cards, and a DisplayPort card
   * running DP 1.2 takes its even-numbered ports, so the real ones can have
   * gaps and sit well past their count.
   */
  inputSlots: 256,
  stillSlots: 192,

  /** Auxiliaries and screens are one list for takes, two for memories. */
  listNameFor: (id) => (String(id).startsWith('A') ? 'auxiliaryList' : 'screenList'),

  takeControl: (id, prop) => [ROOT, 'screenAuxGroupList', 'items', id, 'control', 'pp', prop],
  takeStatus: (id, prop) => [ROOT, 'screenAuxGroupList', 'items', id, 'status', 'pp', prop],

  /**
   * How to ask the device, over AWJ, whether a destination is in service —
   * for a process with no store mirror (the OSC input). The same rule as
   * `destinations()`: the group's `isUsed`, or a `mode` other than DISABLED.
   * `inService` answers null when the device said nothing it can judge.
   */
  serviceProbe(id) {
    return {
      paths: [this.takeStatus(id, 'isUsed'), [ROOT, this.listNameFor(id), 'items', id, 'status', 'pp', 'mode']],
      inService([isUsed, mode]) {
        if (isUsed === true || (typeof mode === 'string' && mode !== 'DISABLED')) return true;
        if (isUsed === false || mode === 'DISABLED') return false;
        return null;
      }
    };
  },

  /** A destination's canvas, `sizeH` or `sizeV` in pixels — what `destinations` reads as `canvas`. */
  canvasSize: (id, prop) => [ROOT, NLC.listNameFor(id), 'items', id, 'status', 'size', 'pp', prop],

  /** The buffers' names, and where the memory each holds is read one at a time (`assignments` reads the store). */
  bufferLetters: Object.freeze(['A', 'B', 'C']),
  bufferMemory: (id, letter) => [ROOT, 'presetBank', 'status', 'presetId', NLC.listNameFor(id), 'items', id, 'presetList', 'items', letter, 'pp', 'id'],

  /** A fade time is written to both directions. Tenths of a second. */
  fadeCmds: (id, tenths) => [
    { path: NLC.takeControl(id, 'takeUpTime'), value: tenths },
    { path: NLC.takeControl(id, 'takeDownTime'), value: tenths }
  ],

  banks: [
    { kind: 'master', label: 'Master', scope: 'device', targets: 'none', slots: 500, root: ['masterPresetBank'] },
    /* One flat bank for screens AND auxes — `listNameFor` splits them only
       in the recall and save paths. */
    { kind: 'screen', label: 'Screen', scope: 'destination', targets: 'all', slots: 1000, root: ['presetBank'] },
    { kind: 'layer', label: 'Layer', scope: 'layer', targets: 'all', slots: 50, root: ['layerBank'] }
  ],

  /** Where a bank keeps its slot metadata: label, xDelete, isValid. */
  slotList: (bank) => [ROOT, ...bank.root, 'bankList'],

  /** The bank a recall of `kind` addressed at `id` really goes to. */
  bankFor(kind) {
    return this.banks.find((b) => b.kind === kind) || null;
  },

  recall(kind, slot, { mode, id, layer } = {}) {
    const bank = this.bankFor(kind);
    if (!bank || (mode !== 'PROGRAM' && mode !== 'PREVIEW')) return null;
    const base = [ROOT, ...bank.root, 'control', 'load', 'slotList', 'items', String(slot)];
    if (bank.scope === 'device') {
      return { path: [...base, 'presetList', 'items', mode, 'pp', 'xRequest'], value: true };
    }
    if (!id) return null;
    const dest = [...base, this.listNameFor(id), 'items', id, 'presetList', 'items', mode];
    if (bank.scope === 'destination') return { path: [...dest, 'pp', 'xRequest'], value: true };
    if (layer == null || layer === '') return null;
    return { path: [...dest, 'layerList', 'items', String(layer), 'pp', 'xRequest'], value: true };
  },

  save(kind, slot, { mode, id, layer } = {}) {
    const bank = this.bankFor(kind);
    if (!bank) return null;
    if (bank.scope === 'device') {
      return {
        path: [ROOT, ...bank.root, 'control', 'save', 'slotList', 'items', String(slot), 'pp', 'xRequest'],
        value: true
      };
    }
    if ((mode !== 'PROGRAM' && mode !== 'PREVIEW') || !id) return null;
    const from = [ROOT, ...bank.root, 'control', 'save', this.listNameFor(id), 'items', id, 'presetList', 'items', mode];
    const tail = ['slotList', 'items', String(slot), 'pp', 'xRequest'];
    if (bank.scope === 'destination') return { path: [...from, ...tail], value: true };
    if (layer == null || layer === '') return null;
    return { path: [...from, 'layerList', 'items', String(layer), ...tail], value: true };
  },

  label(kind, slot, label) {
    const bank = this.bankFor(kind);
    if (!bank) return null;
    return { path: [...this.slotList(bank), 'items', String(slot), 'control', 'pp', 'label'], value: String(label ?? '') };
  },

  delete(kind, slot) {
    const bank = this.bankFor(kind);
    if (!bank) return null;
    return { path: [...this.slotList(bank), 'items', String(slot), 'control', 'pp', 'xDelete'], value: true };
  },

  /** The save filters as the device has them, read and never written. */
  saveFiltersNode(store, kind, id) {
    const bank = this.bankFor(kind);
    if (!bank) return null;
    const base = [ROOT, ...bank.root, 'control', 'save'];
    return bank.scope === 'device'
      ? store.get(base)
      : (id ? store.get([...base, this.listNameFor(id), 'items', id]) : null);
  },

  /** One slot's status, in the shape `listSlots` reports. */
  slotStatus(status) {
    return {
      isValid: !!status.isValid,
      isShadow: !!status.isShadow,
      screens: Array.isArray(status.screenFilter) ? status.screenFilter : null,
      auxes: Array.isArray(status.auxFilter) ? status.auxFilter : null,
      width: status.screenAuxWidth ?? null,
      height: status.screenAuxHeight ?? null
    };
  },

  /**
   * Which letter is program and which is preview on a destination.
   *
   * The rule lives in `vendor/surface/preset.js` and nowhere else; this only
   * shapes its answer. `reported` says whether the device has named the
   * letters at all, and `settled` whether the T-bar is at an end.
   */
  buffers(store, id) {
    const group = store.get([ROOT, 'screenAuxGroupList', 'items', id]) || {};
    const control = pp(group.control);
    const status = pp(group.status);
    const resolved = resolveLetters(group);
    return {
      program: resolved?.program || 'A',
      preview: resolved?.preview || 'B',
      reported: !!(control.presetUp && control.presetDown),
      settled: resolved ? resolved.settled : !status.transition,
      transition: status.transition || null
    };
  },

  /** Which memory each buffer holds, keyed by the buffer's own name. */
  assignments(store, id) {
    const node = store.get([
      ROOT, 'presetBank', 'status', 'presetId', this.listNameFor(id), 'items', id, 'presetList'
    ]);
    const out = {};
    for (const [letter, entry] of Object.entries((node && node.items) || {})) {
      const props = pp(entry);
      out[letter] = {
        slot: Number.isFinite(props.id) ? props.id : null,
        unmodified: props.isNotModified !== false
      };
    }
    return out;
  },

  /**
   * Every screen and auxiliary the device knows about.
   *
   * `isUsed` is the group's word for a destination with outputs; `mode` is
   * DISABLED on an aux that is not set up. Both are honoured before drawing
   * an empty rectangle.
   */
  destinations(store) {
    const out = [];
    for (const [kind, listName] of [['screen', 'screenList'], ['aux', 'auxiliaryList']]) {
      const list = store.get([ROOT, listName]);
      const items = (list && list.items) || {};
      for (const id of keysOf(list)) {
        const node = items[id];
        const status = pp(node && node.status);
        const control = pp(node && node.control);
        const size = pp(node && node.status && node.status.size);
        const group = store.get([ROOT, 'screenAuxGroupList', 'items', id]) || {};
        const gStatus = pp(group.status);
        out.push({
          id, kind, listName,
          label: control.label || '',
          isUsed: gStatus.isUsed === true || (status.mode !== undefined && status.mode !== 'DISABLED'),
          mode: status.mode || null,
          layerCount: num(status.layerCount),
          outputCount: num(status.outputCount),
          canvas: {
            width: num(size.sizeH) > 0 ? size.sizeH : 1920,
            height: num(size.sizeV) > 0 ? size.sizeV : 1080,
            reported: num(size.sizeH) != null && num(size.sizeV) != null
          },
          transition: gStatus.transition || null,
          tbar: num(gStatus.tbarPosition) != null ? gStatus.tbarPosition / 65535 : null,
          /* `status/take` is OFF, TO_UP or TO_DOWN; anything but OFF is a
             fade in progress. Not published by mng at all. */
          isTransitioning: !!gStatus.take && gStatus.take !== 'OFF'
        });
      }
    }
    return out;
  },

  /**
   * The fitted layers of a destination — the slots the screen really has.
   *
   * The preset carries all 128; only the screen's own `layerList` knows which
   * are real, through `status/pp/capability`. NATIVE reads OFF on hardware
   * where it is not allocated and is correctly excluded.
   */
  fittedLayers(store, id) {
    const list = store.get([ROOT, this.listNameFor(id), 'items', id, 'layerList']);
    const items = (list && list.items) || {};
    const out = [];
    for (const key of keysOf(list)) {
      const cap = pp(items[key] && items[key].status).capability;
      if (!cap || cap === 'OFF') continue;
      out.push({ key: String(key), isNative: key === 'NATIVE', capability: cap });
    }
    return out;
  },

  /**
   * `fittedLayers`' question for a reader with no store: which paths to `get`
   * for slots 1..`max`, and which answer means fitted. The Pixelhue panel's
   * supervisor reads the switcher in bursts and holds no mirror.
   */
  layerProbe(id, max = 16) {
    return {
      slots: Array.from({ length: max }, (_, i) => String(i + 1)),
      path: (key) => [ROOT, this.listNameFor(id), 'items', id, 'layerList', 'items', String(key), 'status', 'pp', 'capability'],
      fitted: (v) => typeof v === 'string' && v !== '' && v !== 'OFF',
    };
  },

  /**
   * A destination's fade to black: a bool, `true` fades out. The Web RCS's
   * own FTB writes exactly this on every selected screen and aux (its
   * `handleFadeOut` / `handleFadeIn`), not the `xFadeOut` / `xFadeIn`
   * triggers beside it. Proved on the 6.2.73 simulator 2026-09-23.
   */
  fadeToBlackPath(id) {
    return [ROOT, this.listNameFor(id), 'items', id, 'control', 'fader', 'pp', 'fadeToBlack'];
  },

  /**
   * A screen layer's freeze: a LIST of preset destinations, `'UP'` and/or
   * `'DOWN'`, naming which buffer's copy of the layer is frozen. The Web RCS
   * freezes a layer by adding the destination of the preset it shows
   * (`axSetFreezePresetDestinationKeys`). Screens only; auxes have no layer
   * freeze here. Proved on the 6.2.73 simulator 2026-09-23.
   */
  layerFreezePath(id, key) {
    if (this.listNameFor(id) !== 'screenList') return null;
    return [ROOT, 'screenList', 'items', id, 'layerList', 'items', String(key), 'control', 'pp', 'freeze'];
  },

  /** Where to READ a destination's take time; `fadeCmds` writes it. Tenths. */
  fadeTimePath(id) {
    return NLC.takeControl(id, 'takeUpTime');
  },

  /**
   * The take group's `copyMode`: false, the default, swaps preview and
   * program on a take; true leaves preview holding a copy of what went on air.
   * A Pixelhue console's SWAP key is the same switch the other way up.
   */
  copyModePath(id) {
    return NLC.takeControl(id, 'copyMode');
  },

  /** Where one buffer's layer geometry lives, and how it is spelled. */
  layerGeometry(store, dest, buffer, key) {
    const node = store.get([ROOT, dest.listName, 'items', dest.id, 'presetList', 'items', buffer, 'layerList', 'items', String(key)]);
    if (!node) return null;
    const position = pp(node.position);
    const source = pp(node.source);
    const opacity = pp(node.opacity);
    return {
      posH: num(position.posH), posV: num(position.posV),
      sizeH: num(position.sizeH), sizeV: num(position.sizeV),
      anchor: position.anchor || 'MIDDLE_CENTER',
      source: source.inputNum || 'NONE',
      opacity: num(opacity.opacity)
    };
  },

  /**
   * One property of one layer, by the store tail the catalogue gives it.
   * Screens and auxiliaries live in different collections, so the id picks
   * the addresser; everything below the layer is identical.
   */
  layerParamPath(id, buffer, layer, tail) {
    const build = String(id).startsWith('A') ? auxLayerParam : layerParam;
    return build(id, buffer, layer, tail);
  },

  /**
   * One whole preset buffer of one destination — the node `layerList` hangs
   * off. The destination's id is its store key here; on Midra it is not.
   */
  bufferPath(id, buffer) {
    return [ROOT, this.listNameFor(id), 'items', id, 'presetList', 'items', buffer];
  },

  /**
   * The catalogue ids of the layer properties written by what they mean
   * rather than picked off the catalogue — a drag on the Edit page, an
   * emptied programmer. `sourceParam` below is the same idea for the source.
   * Position and size are one node here, and the position is the anchor's.
   */
  layerParams: {
    anchor: 'position.anchor',
    posH: 'position.posH',
    posV: 'position.posV',
    sizeH: 'position.sizeH',
    sizeV: 'position.sizeV',
    opacity: 'opacity.opacity'
  },

  /**
   * Whether the screen bank has an import and an export — a memory as a file,
   * written or read without a preset buffer. `presetBank/import` and
   * `presetBank/export`; `core/preset-file.js` is the format.
   */
  memoryFile: true,

  /**
   * Whether an input carries a backup: a source the switcher falls back to,
   * set from the input card's ⋮ menu on Screens / Aux. LivePremier keeps it
   * under `inputList/items/IN_<n>/backup` (the bundle's `$input/_item/backup`).
   */
  inputBackup: true,

  /**
   * Pitch compensation: the node under an output's `canvas` that holds the
   * ratios and their commit, and which screen an output belongs to. On
   * LivePremier both are on the output itself.
   */
  pitch: {
    node: 'cmd',
    screenOf: (store, outputKey) =>
      pp(store.get([ROOT, 'outputList', 'items', outputKey, 'canvas', 'status'])).usedInScreenAux || null
  },

  /**
   * The parameter catalogue for this platform's layers — generated by
   * awj-surface's tooling from a device's own bundle and store, vendored
   * whole. 67 parameters in twelve groups on LivePremier 6.2.73.
   */
  catalogue: lpCatalogue,
  /** The id of the property naming a layer's source, and the one reporting it. */
  sourceParam: 'source.inputNum',
  reportedSourceParam: 'source.status.inputNum',

  /** Only live inputs and stills have a picture to fetch. */
  snapshotUrl(source) {
    const m = /^(LIVE|STILL)_(\d+)$/.exec(String(source || ''));
    if (!m) return null;
    return `/api/device/snapshots/${m[1] === 'LIVE' ? 'inputs' : 'images'}/${m[2]}`;
  },

  /**
   * The same mapping read backwards: a snapshot URL to the source that owns it.
   *
   * This is how a card in the vendor's own Sources panel says which source it
   * is. Web RCS renders those cards with per-build hashed classes and no data
   * attribute naming the source — but every one of them fetches a picture,
   * and the picture's address is this table. Inverting it here keeps both
   * directions in one place, so a platform that numbers its snapshots
   * differently cannot have only half of the pair updated.
   */
  sourceFromSnapshot(url) {
    const m = /\/api\/device\/snapshots\/(inputs|images)\/(\d+)\b/.exec(String(url || ''));
    if (!m) return null;
    return (m[1] === 'inputs' ? 'LIVE_' : 'STILL_') + m[2];
  },

  sourceLabel(source) {
    const s = String(source || 'NONE');
    const m = /^(LIVE|STILL)_(\d+)$/.exec(s);
    if (m) return (m[1] === 'LIVE' ? 'IN' : 'IMG') + m[2];
    return s === 'NONE' ? '' : s.replace(/_/g, ' ');
  },

  /**
   * The sources a layer can be given, as the device has them right now.
   *
   * Two different gates, and using one for both is the trap:
   *
   * - An **input** is offered when `mapping/pp/isValid` is true, which is the
   *   card being fitted. On the Cmax that is 32 of 256, and the other 224 read
   *   `global: DISABLE` — the same answer, from the other end, so either would
   *   do. `isValid` is used because it is the same gate `core/connectors.js`
   *   uses for a plug and there is no reason for two.
   * - A **still** is offered when its own `status/pp/isValid` is true, which is
   *   an image being loaded into the slot. A still's `mapping` says nothing
   *   about that — all 192 slots exist on an empty device — so the input's gate
   *   would offer 192 blank pictures.
   *
   * ⚠️ Incomplete on purpose. The vendor's Sources panel has four tabs and
   * this is the first two: background sets (`BS1`..`BS8`) and screens-as-source
   * are layer sources too, and neither has a snapshot to draw. They are worth
   * adding and they are not worth guessing at.
   */
  sources(store) {
    const out = [];
    const inputs = store.get([ROOT, 'inputList']);
    for (const key of keysOf(inputs)) {
      const node = (inputs.items || {})[key];
      if (!pp(node && node.mapping).isValid) continue;
      const n = /^IN_(\d+)$/.exec(key);
      if (!n) continue;
      const value = 'LIVE_' + n[1];
      out.push({
        value,
        kind: 'input',
        label: pp(node && node.control).label || NLC.sourceLabel(value),
        snapshot: NLC.snapshotUrl(value)
      });
    }

    const stills = store.get([ROOT, 'stillList']);
    for (const key of keysOf(stills)) {
      const node = (stills.items || {})[key];
      if (!pp(node && node.status).isValid) continue;
      const value = 'STILL_' + key;
      out.push({
        value,
        kind: 'still',
        label: pp(node && node.control).label || NLC.sourceLabel(value),
        snapshot: NLC.snapshotUrl(value)
      });
    }
    return out;
  },

  /**
   * Whether the vendor's own source picker would offer a layer this value
   * now — the rule behind a source *dropdown*, as `sources()` is the one
   * behind a grid of pictures. Returns `(value) => boolean`.
   *
   * Read off the 6.2.73 client bundle (`allAvailableLayerSourcesSelector`):
   *
   * - `LIVE_<n>`: `inputList/items/IN_<n>/status/pp` says `isAvailable` and
   *   `isEnabled`, and the input's `global` in the **applied preconfig**
   *   (`preconfig/inputs/current/…/status/pp/global`) is `USED`. The Aquilon
   *   RS4 on 6.1.60 (2026-10-16) has 256 inputs and 24 pass; `mapping.isValid`
   *   picks the same 24 there, but the vendor's `GROUPED` and `AVAILABLE`
   *   inputs can have a card behind them and are still not offered, so this
   *   is not `sources()`' gate.
   * - `STILL_<n>`: the same three, against `stillList` and
   *   `preconfig/stills/current`. That is still capacity being allocated, not a
   *   picture being loaded: 48 on the RS4, one of them holding an image.
   *   ⚠️ The device list carries a `global` of its own and it is not the same
   *   fact — the 6.2.73 simulator reads `DISABLE` there for five allocated,
   *   empty stills its preconfig calls `USED`. The vendor asks the preconfig.
   * - `SCREEN_<n>`: `screenList/items/S<n>/status/pp/mode` is `FREESTYLE`.
   * - `NONE`, `COLOR` and the background sets (`NATIVE_<n>`) are not read
   *   off the device, and nor is anything this file has not met.
   *
   * Given `{id, layer}`, the kind of layer narrows it as well — the bundle's
   * `getAllowedLayerSourceTypes`, which its own source dropdown applies
   * (`useAcceptableLayerSources`); see `LAYER_SOURCE_TYPES` above. Without
   * one, every kind is offered.
   *
   * A list the store does not carry at all decides nothing, so a partial store
   * offers the whole enum rather than an empty one.
   */
  sourceOffered(store, { id, layer } = {}) {
    const types = id && layer != null ? layerSourceTypes(store, id, layer) : null;
    const list = (...path) => store.get([ROOT, ...path, 'items']);
    const inputs = list('inputList');
    const stills = list('stillList');
    const screens = list('screenList');
    const applied = {
      inputs: list('preconfig', 'inputs', 'current', 'inputList') || {},
      stills: list('preconfig', 'stills', 'current', 'stillList') || {}
    };
    const usable = (node, preconfig) => {
      const status = pp(node && node.status);
      if (!status.isAvailable || !status.isEnabled) return false;
      const global = pp(preconfig && preconfig.status).global;
      return global === undefined || global === 'USED';
    };
    return (value) => {
      const m = /^(LIVE|STILL|SCREEN|NATIVE)_(\d+)$/.exec(String(value));
      const type = m ? m[1] : String(value);
      if (types && SOURCE_TYPES.has(type) && !types.includes(type)) return false;
      if (!m || m[1] === 'NATIVE') return true;
      if (m[1] === 'LIVE') return !inputs || usable(inputs['IN_' + m[2]], applied.inputs['IN_' + m[2]]);
      if (m[1] === 'STILL') return !stills || usable(stills[m[2]], applied.stills[m[2]]);
      return !screens || pp(screens['S' + m[2]] && screens['S' + m[2]].status).mode === 'FREESTYLE';
    };
  },

  /*
   * The readouts below — what an input is receiving, what an output drives,
   * which stills are loaded, what a timer says — are for anything that wants
   * to *read* a fact, the Variables plugin's `$IN3.rate` first. They write
   * nothing and build no path anyone writes to. Rates come back in Hz on both
   * platforms; the store does not agree with itself about that (below).
   */

  /**
   * The fitted inputs and the format each is receiving.
   *
   * Gated on `mapping/pp/isValid`, the same gate as `sources()` and
   * `core/connectors.js`. The signal is the active plug's —
   * `status/pp/plug` names it — under `plugList/items/<plug>/status/signal`.
   * ⚠️ `fieldFrequency` is in **thousandths** here: `60000` beside a
   * `formatName` of `HDTV 1080p 60Hz` on the 6.2.73 simulator. Midra says
   * `60` for the same thing.
   */
  inputFormats(store) {
    const list = store.get([ROOT, 'inputList']);
    const out = [];
    for (const key of keysOf(list)) {
      const node = list.items[key];
      if (!pp(node && node.mapping).isValid) continue;
      const m = /^IN_(\d+)$/.exec(key);
      if (!m) continue;
      const plug = String(pp(node.status).plug || pp(node.control).plug || '1');
      const signal = pp(node.plugList && node.plugList.items && node.plugList.items[plug] &&
        node.plugList.items[plug].status && node.plugList.items[plug].status.signal);
      out.push({
        n: Number(m[1]), key, plug,
        label: text(pp(node.control).label),
        valid: signal.isValid === true,
        width: num(signal.formatWidth),
        height: num(signal.formatHeight),
        rate: perSecond(signal.fieldFrequency, 1000),
        format: text(signal.formatName)
      });
    }
    return out;
  },

  /**
   * The fitted outputs: the raster each drives, where it sits on its screen's
   * canvas, and which screen that is. The raster is `status/pp/sizeH|V`; the
   * footprint is the canvas's `pitchedWidth|Height` — `core/pitch.js` says why
   * the two pairs must never be confused. `rate` is thousandths, as above.
   */
  outputFormats(store) {
    const list = store.get([ROOT, 'outputList']);
    const out = [];
    for (const key of keysOf(list)) {
      const node = list.items[key];
      if (!pp(node && node.mapping).isValid) continue;
      const m = /^(?:OUT_)?(\d+)$/.exec(key);
      if (!m) continue;
      const status = pp(node.status);
      const canvas = pp(node.canvas && node.canvas.status);
      out.push({
        n: Number(m[1]), key,
        label: text(pp(node.control).label),
        width: num(status.sizeH), height: num(status.sizeV),
        rate: perSecond(status.rate, 1000),
        x: num(canvas.left), y: num(canvas.top),
        cw: num(canvas.pitchedWidth), ch: num(canvas.pitchedHeight),
        screen: NLC.pitch.screenOf(store, key)
      });
    }
    return out;
  },

  /**
   * One socket on the back of the frame, for `core/connectors.js` — which
   * walks the list, builds the record, and tells the whole story of the
   * `IN_5`/`5` keying. This is only the part a Midra spells differently.
   *
   * Fitted is `mapping/pp/isValid`, a card being in the slot. Plug 1 is the
   * connector itself: a plug list with more than one entry is a socket that
   * carries several signals (a quad-link SDI group, say), so the type of the
   * first is what names the socket, and taking it is not a simplification.
   */
  connector(side, node) {
    const mapping = pp(node.mapping);
    const first = node.plugList && node.plugList.items && node.plugList.items['1'];
    return {
      fitted: mapping.isValid === true,
      card: mapping.card,
      physical: mapping.physical,
      slot: mapping.slot,
      device: mapping.device,
      plug: pp(first && first.status).type,
      label: pp(node.control).label
    };
  },

  /** The still slots that hold a picture, and its size. */
  stills(store) {
    const list = store.get([ROOT, 'stillList']);
    const out = [];
    for (const key of keysOf(list)) {
      const status = pp(list.items[key] && list.items[key].status);
      if (!status.isValid) continue;
      out.push({
        n: Number(key), key,
        label: text(pp(list.items[key].control).label),
        width: num(status.formatWidth), height: num(status.formatHeight)
      });
    }
    return out;
  },

  /**
   * The image library's loaded slots — the files themselves, not the stills
   * that show them. A still is a frame store a layer can take as a source; a
   * library slot is the uploaded picture, at the size it was uploaded, and is
   * what the Image Library page lists. 200 slots on the 6.2.73 simulator.
   *
   * `file` is the original, as the vendor's Download button fetches it:
   * `/api/device/images/download/<slot>` answered the uploaded PNG byte for
   * byte, `image/png`, on the simulator. `thumb` is a 256×144 snapshot of it.
   * `hashName` changes when a slot is uploaded again, so it goes on the file's
   * address as a query the switcher ignores — the same file at the same
   * address would otherwise be the old picture out of the browser's cache.
   */
  libraryImages(store) {
    const list = store.get([ROOT, 'stillList', 'library', 'bankList']);
    const out = [];
    for (const key of keysOf(list)) {
      const status = pp(list.items[key] && list.items[key].status);
      if (!status.isValid) continue;
      const version = text(status.hashName) || String(num(status.newSnaphot) ?? '');
      out.push({
        slot: Number(key), key,
        fileName: text(status.fileName) || '',
        width: num(status.width), height: num(status.height),
        version,
        file: `/api/device/images/download/${key}` + (version ? `?v=${encodeURIComponent(version)}` : ''),
        thumb: `/api/device/snapshots/images_library/${key}` + (version ? `?v=${encodeURIComponent(version)}` : '')
      });
    }
    return out;
  },

  /**
   * The timers. `value` is the device's own number, passed through: on the
   * 6.2.73 simulator a time-of-day clock read 4222087 at 01:10:22, which is
   * milliseconds since midnight — one observation, so it is not converted.
   */
  timers: (store) => readTimers(store)
};

/** Timers are spelled the same on both platforms; mng publishes no value. */
function readTimers(store) {
  const list = store.get([ROOT, 'timerList']);
  const out = [];
  for (const key of keysOf(list)) {
    const m = /^TIMER_(\d+)$/.exec(key);
    if (!m) continue;
    const node = list.items[key];
    const control = pp(node && node.control);
    const status = pp(node && node.status);
    out.push({
      n: Number(m[1]), key,
      label: text(control.label),
      type: text(control.type),
      state: text(status.state),
      value: num(status.value)
    });
  }
  return out;
}

/* ================================================================== mng */

/** The applied preconfig — what the device is running, not what is staged. */
const CURRENT = [ROOT, 'preconfig', 'status', 'stateList', 'items', 'CURRENT'];

/**
 * Midra 4K and Alta 4K.
 *
 * Where a screen and an aux differ in more than the list name, the code says
 * so at the point of difference rather than special-casing up front — the
 * two are the same shape everywhere except the bank they recall from and the
 * word the preconfig uses for "in service".
 */
export const MNG = {
  id: 'mng',
  name: 'Midra 4K / Alta 4K',
  bufferKeys: ['UP', 'DOWN'],

  /**
   * nlc's `inputSlots` here: `INPUT_1`..`INPUT_16` on the 3.2.29 simulator.
   * Asked to 32 for a bigger frame; a key past the end answers E12, which
   * reads as not there. No stills: a Midra's still library is not a source
   * list (`stills`, below).
   */
  inputSlots: 32,
  stillSlots: 0,

  /** `S1` -> `['screenList', '1']`; `A1` -> `['auxiliaryScreenList', '1']`. */
  split(id) {
    const p = parseId(id);
    if (!p) return null;
    return { list: p.kind === 'aux' ? 'auxiliaryScreenList' : 'screenList', key: p.n, kind: p.kind };
  },

  listNameFor(id) {
    const s = this.split(id);
    return s ? s.list : 'screenList';
  },

  takeControl(id, prop) {
    const s = this.split(id) || { list: 'screenList', key: String(id) };
    return [ROOT, 'transition', s.list, 'items', s.key, 'control', 'pp', prop];
  },

  takeStatus(id, prop) {
    const s = this.split(id) || { list: 'screenList', key: String(id) };
    return [ROOT, 'transition', s.list, 'items', s.key, 'status', 'pp', prop];
  },

  /**
   * How to ask the device, over AWJ, whether a destination is in service:
   * the applied preconfig, as `destinations()` reads it. ⚠️ Not `isUsed` on
   * the transition node — a Pulse 4K accepted a take to a disabled screen
   * and stuck mid-transition until a reboot (2026-12-13). Null when the
   * device said nothing it can judge.
   */
  serviceProbe(id) {
    const s = this.split(id);
    if (!s) return null;
    if (s.kind === 'screen') {
      return {
        paths: [[...CURRENT, 'screenList', 'items', s.key, 'pp', 'enable']],
        inService: ([enable]) => (typeof enable === 'boolean' ? enable : null)
      };
    }
    return {
      paths: [[...CURRENT, 'auxiliaryScreenList', 'items', s.key, 'pp', 'mode']],
      inService: ([mode]) => (typeof mode === 'string' && mode !== '' ? mode !== 'DISABLE' : null)
    };
  },

  /** A screen's canvas, `sizeH` or `sizeV`; an aux has no canvas node here. */
  canvasSize(id, prop) {
    const s = this.split(id);
    return s && s.kind === 'screen' ? [ROOT, s.list, 'items', s.key, 'canvas', 'status', 'size', 'pp', prop] : null;
  },

  /** The buffers, and the memory one holds (`memoryId`, 0 for none), as `assignments` reads it. */
  bufferLetters: Object.freeze(['UP', 'DOWN']),
  bufferMemory(id, buffer) {
    const s = this.split(id);
    return s ? [ROOT, s.list, 'items', s.key, 'presetList', 'items', buffer, 'status', 'pp', 'memoryId'] : null;
  },

  /** One time serves both directions here. Tenths of a second, as on nlc. */
  fadeCmds(id, tenths) {
    return [{ path: this.takeControl(id, 'takeTime'), value: tenths }];
  },

  banks: [
    { kind: 'master', label: 'Master', scope: 'device', targets: 'none', slots: 50, root: ['preset', 'masterBank'] },
    { kind: 'screen', label: 'Screen', scope: 'destination', targets: 'screen', slots: 200, root: ['preset', 'bank'] },
    /* A bank of its own on this platform, where nlc folds auxes into the
       screen bank. Kept as a separate kind so the panel lists it under its
       own chip rather than mixing 200 aux slots into the screen list. */
    { kind: 'aux', label: 'Aux', scope: 'destination', targets: 'aux', slots: 200, root: ['preset', 'auxBank'] }
  ],

  slotList: (bank) => [ROOT, ...bank.root, 'slotList'],

  /**
   * The bank a command really addresses.
   *
   * A cue built as a "screen preset" against `A1` is a legitimate thing to
   * ask for — the cue stack has one action kind for both — and on this
   * platform it has to go to `auxBank`. So the *target* picks the bank when
   * the kind is `screen`, and the answer is the aux bank for an aux id.
   */
  bankFor(kind, id) {
    if (kind === 'screen' && id && parseId(id)?.kind === 'aux') kind = 'aux';
    return this.banks.find((b) => b.kind === kind) || null;
  },

  recall(kind, slot, { mode, id } = {}) {
    const bank = this.bankFor(kind, id);
    if (!bank || (mode !== 'PROGRAM' && mode !== 'PREVIEW')) return null;
    const base = [ROOT, ...bank.root, 'control', 'load', 'slotList', 'items', String(slot)];
    if (bank.scope === 'device') {
      return { path: [...base, 'presetList', 'items', mode, 'pp', 'xRequest'], value: true };
    }
    const s = this.split(id);
    if (!s || (bank.targets !== 'all' && bank.targets !== s.kind)) return null;
    return { path: [...base, s.list, 'items', s.key, 'presetList', 'items', mode, 'pp', 'xRequest'], value: true };
  },

  save(kind, slot, { mode, id } = {}) {
    const bank = this.bankFor(kind, id);
    if (!bank) return null;
    if (bank.scope === 'device') {
      return {
        path: [ROOT, ...bank.root, 'control', 'save', 'slotList', 'items', String(slot), 'pp', 'xRequest'],
        value: true
      };
    }
    if (mode !== 'PROGRAM' && mode !== 'PREVIEW') return null;
    const s = this.split(id);
    if (!s || (bank.targets !== 'all' && bank.targets !== s.kind)) return null;
    return {
      path: [ROOT, ...bank.root, 'control', 'save', s.list, 'items', s.key, 'presetList', 'items', mode,
        'slotList', 'items', String(slot), 'pp', 'xRequest'],
      value: true
    };
  },

  label(kind, slot, label) {
    const bank = this.bankFor(kind);
    if (!bank) return null;
    return { path: [...this.slotList(bank), 'items', String(slot), 'control', 'pp', 'label'], value: String(label ?? '') };
  },

  delete(kind, slot) {
    const bank = this.bankFor(kind);
    if (!bank) return null;
    return { path: [...this.slotList(bank), 'items', String(slot), 'control', 'pp', 'xDelete'], value: true };
  },

  saveFiltersNode(store, kind, id) {
    const bank = this.bankFor(kind, id);
    if (!bank) return null;
    const base = [ROOT, ...bank.root, 'control', 'save'];
    if (bank.scope === 'device') return store.get(base);
    const s = this.split(id);
    return s ? store.get([...base, s.list, 'items', s.key]) : null;
  },

  slotStatus(status) {
    return {
      isValid: !!status.isValid,
      isShadow: !!status.isShadow,
      screens: Array.isArray(status.screenFilter) ? status.screenFilter : null,
      auxes: Array.isArray(status.auxFilter) ? status.auxFilter : null,
      /* Screen memories record the canvas they were saved from, under a
         different name from nlc's `screenAuxWidth`. */
      width: status.screenWidth ?? null,
      height: status.screenHeight ?? null
    };
  },

  /**
   * Which of UP and DOWN is program.
   *
   * Read out of the vendor's own bundle rather than inferred: its
   * `presetMode -> preset` function returns UP for PROGRAM when the take
   * status is `AT_UP`, `EFFECT_FROM_UP` or `COPY_FROM_UP`, and DOWN
   * otherwise; PREVIEW is the opposite. That is the same suffix rule the nlc
   * resolver applies to its letters, with the buffers named for the ends.
   *
   * `reported` is whether the device has published a transition status for
   * this destination at all. Without one the fallbacks below are guesses,
   * and a caller about to write to a buffer must not act on a guess.
   */
  buffers(store, id) {
    const transition = store.get(this.takeStatus(id, 'transition'));
    const down = endsDown(transition);
    return {
      program: down ? 'DOWN' : 'UP',
      preview: down ? 'UP' : 'DOWN',
      reported: typeof transition === 'string' && transition !== '',
      settled: RESTING.has(transition),
      transition: transition || null
    };
  },

  /**
   * Which memory each buffer holds. Published on the screen here, not in the
   * bank: `memoryId` is 0 for a buffer that was not loaded from a memory, and
   * `isModified` is the inverse of nlc's `isNotModified`.
   */
  assignments(store, id) {
    const s = this.split(id);
    if (!s) return {};
    const node = store.get([ROOT, s.list, 'items', s.key, 'presetList']);
    const out = {};
    for (const [buffer, entry] of Object.entries((node && node.items) || {})) {
      const props = pp(entry && entry.status);
      out[buffer] = {
        slot: Number.isFinite(props.memoryId) && props.memoryId > 0 ? props.memoryId : null,
        unmodified: props.isModified !== true
      };
    }
    return out;
  },

  /**
   * The destinations, read from the applied preconfig.
   *
   * A Midra has four screens and four auxes whether or not any output is
   * assigned to them, so "in service" is not "in the list". It is `enable` on
   * a screen and a `mode` other than DISABLE on an aux, both under the
   * CURRENT preconfig state — `preconfig/control` is what the operator has
   * staged and may never apply.
   */
  destinations(store) {
    const out = [];
    for (const [kind, listName, prefix] of [['screen', 'screenList', 'S'], ['aux', 'auxiliaryScreenList', 'A']]) {
      const list = store.get([ROOT, listName]);
      const items = (list && list.items) || {};
      for (const key of keysOf(list)) {
        const id = prefix + key;
        const node = items[key];
        const control = pp(node && node.control);
        const applied = pp(store.get([...CURRENT, listName, 'items', key]));
        const size = pp(node && node.canvas && node.canvas.status && node.canvas.status.size);
        const take = pp(store.get([ROOT, 'transition', listName, 'items', key, 'status']));
        const isUsed = kind === 'screen'
          ? applied.enable === true
          : (applied.mode !== undefined && applied.mode !== 'DISABLE');
        out.push({
          id, kind, listName,
          label: control.label || '',
          isUsed,
          mode: kind === 'screen' ? (pp(node && node.status).mode || null) : (applied.mode || null),
          layerCount: num(applied.layerCount),
          outputCount: kind === 'screen'
            ? num(applied.outputCount)
            : (Array.isArray(applied.outputList) ? applied.outputList.length : null),
          canvas: {
            width: num(size.sizeH) > 0 ? size.sizeH : 1920,
            height: num(size.sizeV) > 0 ? size.sizeV : 1080,
            /* An aux has no canvas node; a disabled screen reports 0x0. */
            reported: num(size.sizeH) > 0 && num(size.sizeV) > 0
          },
          transition: take.transition || null,
          tbar: num(take.tbarPosition) != null ? take.tbarPosition / 65535 : null,
          /* No `take` field on this platform; the in-flight transition
             states are the only signal, and they are the honest one. */
          isTransitioning: typeof take.transition === 'string' && !RESTING.has(take.transition)
        });
      }
    }
    return out;
  },

  /**
   * The fitted layers, gated by the applied preconfig.
   *
   * Every screen carries `liveLayerList/items/1..8`; the ones the running
   * configuration has given a scaler read a mode other than DISABLE. An aux
   * has no layers on this platform — its preset is a single background
   * source — so it reports none rather than a slot that cannot be addressed.
   */
  fittedLayers(store, id) {
    const s = this.split(id);
    if (!s || s.kind !== 'screen') return [];
    const list = store.get([...CURRENT, 'screenList', 'items', s.key, 'liveLayerList']);
    const items = (list && list.items) || {};
    const out = [];
    for (const key of keysOf(list)) {
      const mode = pp(items[key]).mode;
      if (!mode || mode === 'DISABLE') continue;
      out.push({ key: String(key), isNative: false, capability: mode });
    }
    return out;
  },

  /** As nlc's: `fittedLayers` asked over AWJ. Eight slots, screens only. */
  layerProbe(id, max = 8) {
    const s = this.split(id);
    if (!s || s.kind !== 'screen') return { slots: [], path: () => null, fitted: () => false };
    return {
      slots: Array.from({ length: Math.min(max, 8) }, (_, i) => String(i + 1)),
      path: (key) => [...CURRENT, 'screenList', 'items', s.key, 'liveLayerList', 'items', String(key), 'pp', 'mode'],
      fitted: (v) => typeof v === 'string' && v !== '' && v !== 'DISABLE',
    };
  },

  /* No verified fade-to-black or freeze path on this platform yet. Callers
     treat null as "not mapped here" rather than guessing a spelling. */
  fadeToBlackPath() { return null; },
  layerFreezePath() { return null; },
  copyModePath() { return null; },

  /** One take time serves both directions here. Tenths. */
  fadeTimePath(id) {
    return this.takeControl(id, 'takeTime');
  },

  /**
   * One buffer's layer geometry. Position and size are separate nodes here,
   * there is no anchor (the position is the layer's centre — a 1920x1080
   * layer on a 1920x1080 screen reads `posH: 960, posV: 540`), and the
   * source is `input` rather than `inputNum`.
   */
  layerGeometry(store, dest, buffer, key) {
    const s = this.split(dest.id);
    if (!s) return null;
    const node = store.get([ROOT, s.list, 'items', s.key, 'presetList', 'items', buffer, 'liveLayerList', 'items', String(key)]);
    if (!node) return null;
    const position = pp(node.position);
    const size = pp(node.size);
    const source = pp(node.source);
    const opacity = pp(node.opacity);
    return {
      posH: num(position.posH), posV: num(position.posV),
      sizeH: num(size.sizeH), sizeV: num(size.sizeV),
      anchor: 'MIDDLE_CENTER',
      source: source.input || 'NONE',
      opacity: num(opacity.opacity)
    };
  },

  /**
   * One property of one layer. `liveLayerList` under the buffer, and only on
   * a screen — an aux has no layers here, and asking for one is refused with
   * null rather than spelled into a list that does not exist.
   */
  layerParamPath(id, buffer, layer, tail) {
    const s = this.split(id);
    if (!s || s.kind !== 'screen') return null;
    return [ROOT, s.list, 'items', s.key, 'presetList', 'items', buffer, 'liveLayerList', 'items', String(layer), ...tail];
  },

  /**
   * One whole preset buffer. ⚠️ Keyed `1`, not `S1`: a path spelled with the
   * id finds nothing on this platform, and a programmer seeded from nothing
   * is a programmer that never starts.
   */
  bufferPath(id, buffer) {
    const s = this.split(id);
    return s ? [ROOT, s.list, 'items', s.key, 'presetList', 'items', buffer] : null;
  },

  /**
   * As on LivePremier, but size is a node of its own and there is no anchor:
   * the position is always the layer's centre (see `layerGeometry`).
   */
  layerParams: {
    anchor: null,
    posH: 'position.posH',
    posV: 'position.posV',
    sizeH: 'size.sizeH',
    sizeV: 'size.sizeV',
    opacity: 'opacity.opacity'
  },

  /** No bank here has an import or an export; saving goes through preview. */
  memoryFile: false,

  /**
   * No input has a backup here. The bundles' input object is plugs,
   * `control`, `snapshot` and `status` and nothing else (Midra 4K 3.2.29,
   * Alta 4K 1.3.7; `INPUT_BACKUP_MODE` is an enum nothing uses), and the
   * input card's ⋮ on the 3.2.29 simulator's Screens / Aux. holds the plug,
   * Setup, Freeze and Capture.
   */
  inputBackup: false,

  /**
   * The ratios live under `canvas/pitch` here (`canvas/cmd` on LivePremier),
   * with the same `pitchRatioH`/`pitchRatioV`/`xUpdate` trio. Which screen an
   * output feeds is not on the output: it is `usedOnScreen` in the applied
   * preconfig, and only for an output whose mode there is SCREEN_FORMAT — a
   * disabled output still carries a `usedOnScreen` of `1`.
   */
  pitch: {
    node: 'pitch',
    screenOf(store, outputKey) {
      const applied = pp(store.get([...CURRENT, 'outputList', 'items', outputKey]));
      if (applied.mode !== 'SCREEN_FORMAT' || !applied.usedOnScreen) return null;
      return 'S' + applied.usedOnScreen;
    }
  },

  /**
   * Generated from a live Pulse 4K's bundle and store (3.3.10) by the same
   * tooling: 57 parameters in fourteen groups. Size is its own group here,
   * the source property is `input`, and nothing reports the source back.
   */
  catalogue: mngCatalogue,
  sourceParam: 'source.input',
  reportedSourceParam: null,

  /** Inputs are `INPUT_<n>`; the snapshot endpoint is numbered the same way. */
  snapshotUrl(source) {
    const m = /^INPUT_(\d+)$/.exec(String(source || ''));
    return m ? `/api/device/snapshots/inputs/${m[1]}` : null;
  },

  /**
   * Read backwards, as on LivePremier — but only for inputs.
   *
   * ⚠️ A still is not a layer source on this platform. `LAYER_CONTENT` offers
   * `NONE`, `INPUT_1`..`INPUT_16` and `COLOR`, and nothing else, so an
   * `/images/` snapshot here belongs to a card that cannot be sent to a layer
   * at all. Answering `STILL_n` for it — the shape the other platform uses —
   * would produce a value the device refuses, from a menu that should never
   * have offered it.
   */
  sourceFromSnapshot(url) {
    const m = /\/api\/device\/snapshots\/inputs\/(\d+)\b/.exec(String(url || ''));
    return m ? 'INPUT_' + m[1] : null;
  },

  sourceLabel(source) {
    const s = String(source || 'NONE');
    const m = /^INPUT_(\d+)$/.exec(s);
    if (m) return 'IN' + m[1];
    return s === 'NONE' ? '' : s.replace(/_/g, ' ');
  },

  /**
   * What a screen's live layer can be given: the available inputs, then
   * `COLOR`. Read off the Midra 4K simulator (3.2.29) and checked against the
   * selectors in its own bundle and in Alta 4K 1.3.7's, which agree:
   *
   * - An input is keyed `INPUT_<n>`, which is also the value a layer takes,
   *   and has **no `mapping`**. The vendor lists one when
   *   `status/pp/isAvailable` is true, in `itemKeys` order — `INPUT_1`..`10`
   *   of the sixteen on a Pulse 4K.
   * - Its label is on the active plug, as `inputFormats` reads it.
   * - `COLOR` is the only other `LAYER_CONTENT`, and the vendor's drop rule
   *   offers it on a live layer beside the inputs. Which colour is the
   *   layer's own `color.*`, so it is one choice rather than a palette.
   *
   * No still, for the reason `sourceFromSnapshot` gives: offering one would
   * build a value the device refuses.
   *
   * ⚠️ Until 2026-10-06 this read nlc's shape — a `mapping` gate and `IN_`
   * keys — and returned nothing on every Midra and Alta.
   */
  sources(store) {
    const out = [];
    const inputs = store.get([ROOT, 'inputList']);
    for (const key of keysOf(inputs)) {
      const node = (inputs.items || {})[key];
      const status = pp(node && node.status);
      if (status.isAvailable !== true) continue;
      if (!/^INPUT_\d+$/.test(key)) continue;
      const plug = String(status.plug || pp(node.control).plug || '1');
      const plugNode = node.plugList && node.plugList.items && node.plugList.items[plug];
      out.push({
        value: key,
        kind: 'input',
        label: text(pp(plugNode && plugNode.control).label) || MNG.sourceLabel(key),
        snapshot: MNG.snapshotUrl(key)
      });
    }
    out.push({ value: 'COLOR', kind: 'color', label: MNG.sourceLabel('COLOR'), snapshot: null });
    return out;
  },

  /**
   * Whether a layer is offered this value now — nlc's `sourceOffered`, and
   * here the same rule as `sources()`, because on this platform the picker
   * and the grid are one list: an `INPUT_<n>` whose `status/pp/isAvailable`
   * is true, and `NONE` and `COLOR` always. Ten of a Pulse 4K's sixteen. An
   * input list the store does not carry decides nothing.
   *
   * The layer, which nlc reads for its kind, changes nothing here: the only
   * layers this platform has are a screen's live layers (`liveLayerList`; an
   * aux has none and the background is not a layer), and every one of them
   * takes the whole `LAYER_CONTENT` list.
   */
  sourceOffered(store) {
    const inputs = store.get([ROOT, 'inputList', 'items']);
    return (value) => !/^INPUT_\d+$/.test(String(value)) || !inputs ||
      pp(inputs[value] && inputs[value].status).isAvailable === true;
  },

  /**
   * The inputs and the format each is receiving — the readout nlc's
   * `inputFormats` gives, read off the Midra 4K simulator (3.2.29).
   *
   * Three differences, each from that store: the keys are `INPUT_<n>`; there
   * is **no `mapping`** to say an input is fitted, so `status/pp/isAvailable`
   * is the gate; and the label is on the **plug**, `plugList/items/<plug>/
   * control/pp/label`, not on the input. `fieldFrequency` is plain Hz here.
   */
  inputFormats(store) {
    const list = store.get([ROOT, 'inputList']);
    const out = [];
    for (const key of keysOf(list)) {
      const node = list.items[key];
      const status = pp(node && node.status);
      if (status.isAvailable === false) continue;
      const m = /^(?:INPUT_|IN_)?(\d+)$/.exec(key);
      if (!m) continue;
      const plug = String(status.plug || pp(node.control).plug || '1');
      const plugNode = node.plugList && node.plugList.items && node.plugList.items[plug];
      const signal = pp(plugNode && plugNode.status && plugNode.status.signal);
      out.push({
        n: Number(m[1]), key, plug,
        label: text(pp(plugNode && plugNode.control).label) ?? text(pp(node.control).label),
        valid: signal.isValid === true,
        width: num(signal.formatWidth),
        height: num(signal.formatHeight),
        rate: perSecond(signal.fieldFrequency, 1),
        format: text(signal.formatName)
      });
    }
    return out;
  },

  /**
   * The outputs, as nlc's, with no `mapping` (gated on `isAvailable`), a
   * multiviewer output keyed `MTVW` that is not a numbered output, `rate` in
   * plain Hz, and the screen from the applied preconfig (`pitch.screenOf`).
   */
  outputFormats(store) {
    const list = store.get([ROOT, 'outputList']);
    const out = [];
    for (const key of keysOf(list)) {
      const node = list.items[key];
      const status = pp(node && node.status);
      if (status.isAvailable === false) continue;
      if (!/^\d+$/.test(key)) continue;
      const canvas = pp(node.canvas && node.canvas.status);
      out.push({
        n: Number(key), key,
        label: text(pp(node.control).label),
        width: num(status.sizeH), height: num(status.sizeV),
        rate: perSecond(status.rate, 1),
        x: num(canvas.left), y: num(canvas.top),
        cw: num(canvas.pitchedWidth), ch: num(canvas.pitchedHeight),
        screen: MNG.pitch.screenOf(store, key)
      });
    }
    return out;
  },

  /**
   * One socket on the back of the frame, as nlc's — read off the Midra 4K
   * simulator (3.2.29) on 2026-10-06, and checked against the rear panel the
   * vendor's own bundle draws (Midra 3.2.29 and Alta 1.3.7 agree).
   *
   * - There is **no `mapping`**, so no card, physical number or slot. Fitted
   *   is `status/pp/isAvailable`, the gate `sources()` and the vendor use:
   *   ten of a Pulse 4K's sixteen inputs; outputs 1, 2 and `MTVW`.
   * - An input's plugs are **alternatives** — HDMI or SDI into one input —
   *   and `status/pp/plug` is the one being read, so its type and its label
   *   are the input's.
   * - An output's plugs are **copies**: output 1 drives HDMI and SDI at once,
   *   so its type is both, `HDMI/SDI`. Only `NOT_AVAILABLE` means there is no
   *   socket; `DISABLE_NO_DISPLAY` and the rest are a socket with nothing
   *   working on the end of it, which is still a socket.
   * - `MTVW`, the multiviewer output, is a socket like the rest — the rear
   *   panel draws it as an output, `MON_1`. It is not a numbered output, so
   *   `logicalIndex` gives it no number and it reads as its key.
   */
  connector(side, node) {
    const status = pp(node.status);
    const plugs = (node.plugList && node.plugList.items) || {};
    const fitted = status.isAvailable === true;
    if (side === 'input') {
      const active = plugs[String(status.plug || pp(node.control).plug || '1')];
      return {
        fitted,
        plug: pp(active && active.status).type,
        label: text(pp(active && active.control).label) ?? text(pp(node.control).label)
      };
    }
    const types = keysOf(node.plugList)
      .map((k) => pp(plugs[k].status))
      .filter((s) => s.plugStatus && s.plugStatus !== 'NOT_AVAILABLE' && s.type)
      .map((s) => s.type);
    return { fitted, plug: [...new Set(types)].join('/') || null, label: pp(node.control).label };
  },

  /**
   * The still library's loaded slots. Not layer sources on this platform
   * (see `sourceFromSnapshot`), but a picture with a size all the same.
   */
  stills(store) {
    const list = store.get([ROOT, 'stillLibrary', 'bankList']);
    const out = [];
    for (const key of keysOf(list)) {
      const status = pp(list.items[key] && list.items[key].status);
      if (!status.isValid) continue;
      out.push({
        n: Number(key), key,
        label: text(pp(list.items[key].control).label),
        width: num(status.width), height: num(status.height)
      });
    }
    return out;
  },

  /** As nlc's; a Midra publishes a timer's state and no value. */
  timers: (store) => readTimers(store)
};

export const DIALECTS = [NLC, MNG];

/**
 * Which dialect this store speaks.
 *
 * Decided by the tree, not by the model name: a LivePremier has
 * `screenAuxGroupList`, a Midra or Alta has `transition/screenList`, and a
 * store that has neither — or has not arrived — gets `null`, which every
 * caller treats as "do not build a path yet". The same rule
 * `core/platform.js` applies to features, applied to the spelling.
 */
export function dialectFor(store) {
  if (!store || !store.ready || !store.get) return null;
  if (store.get([ROOT, 'screenAuxGroupList', 'items']) !== undefined) return NLC;
  if (store.get([ROOT, 'transition', 'screenList', 'items']) !== undefined) return MNG;
  /* A store with no screens at all — a capture trimmed to its outputs — can
     still be told apart by the pitch node, which each platform spells in a
     way the other never does. */
  const outputs = store.get([ROOT, 'outputList', 'items']) || {};
  for (const out of Object.values(outputs)) {
    const canvas = out && out.canvas;
    if (!canvas) continue;
    if (canvas.cmd) return NLC;
    if (canvas.pitch) return MNG;
  }
  return null;
}

/**
 * The dialect, or LivePremier when the store cannot say yet.
 *
 * For callers that must produce *something* to display before hydration —
 * a bank list with its slot count, a picker — and can never send it: the
 * panels refuse to write while the store is not ready, and `dialectFor` is
 * what a write path asks. Do not use this to build a command.
 */
export const dialectOrDefault = (store) => dialectFor(store) || NLC;
