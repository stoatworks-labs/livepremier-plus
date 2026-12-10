/*
 * The Pixelhue mapping table: what each function key, fader and encoder does,
 * and the U5 drawing the Pixelhue Mapping page is laid out from.
 *
 * The defaults are pinned against `readIntent`, because the one promise the
 * table makes is that with nothing changed, every key does exactly what it
 * did before the table existed.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KEY_CONTROLS, MOTION_CONTROLS, KEY_ACTIONS, controlForCode, controlForKeyMode, mappedIntent,
  normaliseMap, actionOf, resolvedMap, intentOf, validAction, legendOf, LIVE_MULTIVIEWER_PATHS,
} from '../plugins/pixelhue/mapping.js';
import { readIntent, midiWrite, ENCODER_STEP, COMMAND, SILENT_KEY_MODES, normalisePixelhue } from '../plugins/pixelhue/core.js';
import { U5 as U5_V1, U5_V3, u5LayoutFor } from '../plugins/pixelhue/layout.js';
import { NLC } from '../src/core/dialect.js';

const strip = (i) => {
  if (!i) return i;
  const { control, mapping, ...rest } = i;
  return rest;
};

test('with nothing changed, every command a control owns means what readIntent says it means', () => {
  for (const c of KEY_CONTROLS) {
    for (const code of [...(c.codes || []), ...(c.repeat || [])]) {
      const mapped = strip(mappedIntent({}, code));
      const plain = readIntent({ command: code, payload: {} });
      if (c.default === 'none') {
        assert.equal(plain, null, `${c.id} (${code}) was acted on before; its default must not be none`);
        assert.deepEqual(mapped, { kind: 'none' });
      } else {
        assert.deepEqual(mapped, plain, `${c.id} (${code})`);
      }
    }
  }
});

test('the bus, mode and paging commands are not in the table', () => {
  for (const code of [COMMAND.screenSelect, COMMAND.screenActive, COMMAND.screenUnselect, COMMAND.screenDelete,
    COMMAND.layerSelect, COMMAND.layerCreate, COMMAND.inputSwitch, COMMAND.playPreset, COMMAND.savePreset,
    COMMAND.deletePreset, COMMAND.presetSave, COMMAND.switchDel, COMMAND.pageUp, COMMAND.pageDown]) {
    assert.equal(controlForCode(code), null, `${code} must stay the console's`);
    assert.equal(mappedIntent({ take: 'cut' }, code), null);
  }
});

test('no command belongs to two controls, and every silent key mode is a control', () => {
  const seen = new Map();
  for (const c of KEY_CONTROLS) {
    for (const code of [...(c.codes || []), ...(c.repeat || [])]) {
      assert.ok(!seen.has(code), `${code} is claimed by ${seen.get(code)} and ${c.id}`);
      seen.set(code, c.id);
    }
  }
  for (const mode of Object.keys(SILENT_KEY_MODES)) assert.ok(controlForKeyMode(mode), `keyMode ${mode}`);
});

test('an override changes what a key does, and only that key', () => {
  const map = { switchDevice: 'take', cut: 'recall:7', mvr: 'companion:2/1/4' };
  assert.equal(mappedIntent(map, COMMAND.deviceSwitch).kind, 'take');
  assert.deepEqual(strip(mappedIntent(map, COMMAND.cut)), { kind: 'recall', slot: 7 });
  assert.deepEqual(intentOf(actionOf(map, 'mvr')), { kind: 'companion', location: { pageNumber: 2, row: 1, column: 4 } });
  assert.equal(mappedIntent(map, COMMAND.take).kind, 'take');
  assert.equal(mappedIntent(map, COMMAND.deviceSwitch).control, 'switchDevice');
});

test('a held key repeats only into an action that repeats', () => {
  const held = COMMAND.layerEffectTimeQuickAddStart;
  /* The default: TIME held keeps adding take time, as it always did. */
  assert.deepEqual(strip(mappedIntent({}, held)), { kind: 'time', delta: 1 });
  assert.equal(mappedIntent({}, held).repeat, undefined);
  /* Mapped to TAKE, the repeats are marked so the supervisor fires once per hold. */
  const once = mappedIntent({ time: 'take' }, held);
  assert.equal(once.kind, 'take');
  assert.equal(once.repeat, true);
  /* A click is not a repeat. */
  assert.equal(mappedIntent({ time: 'take' }, COMMAND.layerEffectTimeAdd).repeat, undefined);
});

test('MVR names the live multiviewer page in both platforms’ spellings, and no setup page', () => {
  const intent = intentOf(actionOf({}, 'mvr'));
  assert.equal(intent.kind, 'page');
  assert.equal(intent.type, 'navigate');
  /* LivePremier 6.2.73 `HOME__MULTIVIEWERS`; Midra 4K 3.2.29 and Alta 4K 1.3.7 `HOME__MULTIVIEWER`. */
  assert.deepEqual(intent.paths, ['/live/multiviewers', '/live/multiviewer']);
  assert.equal(intent.paths, LIVE_MULTIVIEWER_PATHS);
  assert.ok(Object.isFrozen(intent.paths), 'an intent is copied shallowly, so its list must not be changeable');
  /* Each platform's sidebar also links its multiviewer setup pages; the page
     matches a link whole, so none of these may be a candidate. */
  for (const setup of ['/multiviewers', '/multiviewer', '/preconfig/multiviewers']) {
    assert.ok(!intent.paths.includes(setup), setup);
  }
});

test('the stored map keeps only real overrides', () => {
  assert.deepEqual(normaliseMap({
    take: 'cut',            // kept
    cut: 'cut',             // its default: dropped
    nonsense: 'take',       // no such control
    ftb: 'launchMissiles',  // no such action
    freeze: 'recall:0',     // no memory 0
    swap: 'recall:12',      // kept
    time: 'companion:1/0/3', // kept
    'fader.2': 'none',      // kept
    'fader.3': 'take',      // a fader cannot take
    'encoder.1': 'opacity', // kept
  }), { take: 'cut', swap: 'recall:12', time: 'companion:1/0/3', 'fader.2': 'none', 'encoder.1': 'opacity' });
  assert.deepEqual(normaliseMap(null), {});
  assert.deepEqual(normaliseMap(['take']), {});
  assert.deepEqual(normalisePixelhue({ pixelhueMap: { take: 'cut' } }).pixelhueMap, { take: 'cut' });
  assert.deepEqual(normalisePixelhue({}).pixelhueMap, {});
});

test('every control resolves, and every key action has a legend', () => {
  const all = resolvedMap({ take: 'cut' });
  assert.equal(Object.keys(all).length, KEY_CONTROLS.length + MOTION_CONTROLS.length);
  assert.equal(all.take, 'cut');
  assert.equal(all['fader.1'], 'layerOpacity');
  for (const a of KEY_ACTIONS) assert.notEqual(legendOf(a.id), '?', a.id);
  assert.equal(legendOf('recall:4'), 'MEM 4');
  assert.ok(validAction('take', 'companion:1/0/0'));
  assert.ok(!validAction('fader.1', 'take'));
});

test('faders and encoders follow the map', () => {
  const ctx = { dialect: NLC, destination: 'S1', letter: 'B', layer: 2 };
  const own = midiWrite({ control: 'fader', index: 3, percent: 50 }, ctx);
  assert.equal(own.layer, 3, 'the default: fader n is layer n');
  const sel = midiWrite({ control: 'fader', index: 3, percent: 50 }, { ...ctx, action: 'selectedOpacity' });
  assert.equal(sel.layer, 2, 'mapped: the selected layer');
  assert.equal(midiWrite({ control: 'fader', index: 3, percent: 50 }, { ...ctx, action: 'none' }).path, undefined);
  const x = midiWrite({ control: 'encoder', index: 1, ticks: 2 }, { ...ctx, current: 100 });
  assert.equal(x.param, 'posH');
  assert.equal(x.value, 100 + 2 * ENCODER_STEP);
  const op = midiWrite({ control: 'encoder', index: 1, ticks: 3 }, { ...ctx, current: 50, action: 'opacity' });
  assert.equal(op.param, 'opacity');
  assert.equal(op.value, 56, 'opacity moves 2 a detent');
});

for (const U5 of [U5_V1, U5_V3]) test(`the U5 drawing (${U5.firmware}): every key once, every mapped key a real control, nothing overlapping`, () => {
  const keys = U5.keys;
  assert.equal(new Set(keys.map((k) => k.key)).size, keys.length, 'a key code drawn twice');
  assert.equal(keys.length, 87, 'the virtual U5 has 91 key elements, four of them section bars');
  for (const k of keys) {
    if (k.kind === 'control') assert.ok(KEY_CONTROLS.some((c) => c.id === k.control), `key ${k.key}: ${k.control}`);
    assert.ok(k.x >= 0 && k.y >= 0 && k.x + k.w <= U5.width && k.y + k.h <= U5.height, `key ${k.key} off the board`);
  }
  for (const a of keys) {
    for (const b of keys) {
      if (a === b) continue;
      const apart = a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y;
      assert.ok(apart, `keys ${a.key} and ${b.key} overlap`);
    }
  }
  for (const page of U5.clusterPages) {
    for (const id of page.slots) if (id) assert.ok(KEY_CONTROLS.some((c) => c.id === id), id);
  }
  /* Every key control is somewhere a user can reach it. */
  const reachable = new Set([
    ...keys.filter((k) => k.kind === 'control').flatMap((k) => [k.control, k.also].filter(Boolean)),
    ...U5.clusterPages.flatMap((p) => p.slots).filter(Boolean),
    ...U5.elsewhere,
  ]);
  for (const c of KEY_CONTROLS) assert.ok(reachable.has(c.id), `${c.id} is on no key and in no list`);
});

/*
 * Page 0 of the function areas as a U5's own UCenter served them
 * (`GET key/active-custom?deviceModel=29701`), V3.0.0.T3 headless in a VM,
 * 2026-12-10. V1.8.0.T6 served `ROLE_KEYS_V1`'s the same way.
 */
const SERVED_V3 = {
  73: 122, 74: 112, 75: 113, 76: 111, 89: 123, 90: 184, 91: 110, 92: 109,
  77: 108, 78: 107, 79: 150, 93: 151, 94: 121, 95: 120,
  105: 114, 106: 118, 107: 119, 121: 116, 122: 117, 123: -1, 124: 106, 125: 153, 127: 154,
};
const SERVED_V1 = { ...SERVED_V3, 74: 123, 76: 112, 89: 111, 90: 110, 91: 109, 92: 121, 79: 120, 93: 150, 94: 151, 95: -1 };
const drawnAs = (layout, key) => { const k = layout.keys.find((x) => x.key === key); return k.control || k.label; };

test('firmware V3.0.0 moved ten of a U5’s function keys, and the drawing follows the console’s own key map', () => {
  assert.equal(u5LayoutFor(SERVED_V1), U5_V1);
  assert.equal(u5LayoutFor(SERVED_V3), U5_V3);
  const moved = U5_V1.keys.filter((k) => drawnAs(U5_V1, k.key) !== drawnAs(U5_V3, k.key)).map((k) => k.key);
  assert.deepEqual(moved.sort((a, b) => a - b), [74, 76, 79, 89, 90, 91, 92, 93, 94, 95]);
  assert.deepEqual([74, 76, 89, 90, 91, 92, 79, 93, 94, 95].map((k) => drawnAs(U5_V3, k)),
    ['mvr', 'CTRL', 'DEL', 'LOAD TO PGM', 'pgmEdit', 'matchPGM', 'swap', 'time', 'lockPanel', 'LOCK T-BAR']);
  /* TAKE, CUT, the buses and the cluster did not move. */
  for (const k of [125, 127, 73, 75, 77, 78, 0, 32, 64, 96, 105]) assert.deepEqual(U5_V3.keys.find((x) => x.key === k), U5_V1.keys.find((x) => x.key === k));
});

test('a customised layout is drawn as the console has it; no key map, or another console’s, is no drawing', () => {
  const custom = u5LayoutFor({ ...SERVED_V3, 95: 109, 92: 999 });
  assert.equal(custom.firmware, 'console');
  assert.equal(drawnAs(custom, 95), 'matchPGM');
  assert.equal(drawnAs(custom, 92), '?', 'a mode this app has no name for');
  assert.equal(custom.keys.length, 87);
  assert.equal(u5LayoutFor(null), null);
  assert.equal(u5LayoutFor({ 255: 154, 253: 153 }), null, 'a U5 Pro’s map names none of a U5’s keys');
});
