/*
 * Remembered Screens / Aux. filter: what is kept, what is pressed back, and
 * the page half against a stand-in for the vendor's chip row.
 *
 * The stand-in row behaves as the real one did on the LivePremier simulator
 * (6.2.73, 2026-12-13): from ALL, pressing a chip turns that one off; ALL
 * turns every chip on; the Preset Toggle on the right spells its own `All`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalise, toPress, afterChange, same } from '../plugins/screen-filter-memory/core.js';
import activate from '../plugins/screen-filter-memory/client.js';

const chip = (id, on) => ({ id, on });

test('normalise: sorted, unique, chip ids only, screens before auxes', () => {
  assert.deepEqual(normalise({ hidden: ['A2', 'S10', 'S2', 'S2', 'bogus', 7, 'A1'] }),
    { hidden: ['S2', 'S10', 'A1', 'A2'] });
  assert.deepEqual(normalise(null), { hidden: [] });
  assert.deepEqual(normalise({ hidden: 'S1' }), { hidden: [] });
});

test('toPress: only the chips whose state differs from what was kept', () => {
  const row = [chip('S1', true), chip('S2', true), chip('A1', false)];
  assert.deepEqual(toPress(row, { hidden: ['S2', 'A1'] }), ['S2']);
  assert.deepEqual(toPress(row, { hidden: [] }), ['A1']);
  /* A row already right (Redux kept it across a page change) presses nothing. */
  assert.deepEqual(toPress([chip('S1', true), chip('S2', false)], { hidden: ['S2'] }), []);
});

test('afterChange: keeps the off chips, and kept ids for outputs not in service now', () => {
  assert.deepEqual(afterChange([chip('S1', true), chip('S2', false)], { hidden: ['S5'] }),
    { hidden: ['S2', 'S5'] });
  assert.deepEqual(afterChange([chip('S1', true), chip('S2', true), chip('A1', false)], { hidden: ['S2'] }),
    { hidden: ['A1'] });
});

test('afterChange: every chip on — the vendor ALL — forgets everything', () => {
  assert.deepEqual(afterChange([chip('S1', true), chip('S2', true)], { hidden: ['S5', 'S2'] }), { hidden: [] });
});

test('same', () => {
  assert.ok(same({ hidden: ['S2', 'A1'] }, { hidden: ['A1', 'S2'] }));
  assert.ok(!same({ hidden: ['S2'] }, { hidden: [] }));
});

/* ------------------------------------------------------------ page half */

function standIn() {
  const observers = [];
  const notify = () => { for (const fn of observers) fn([]); };
  const button = (text, on, row) => {
    const b = {
      textContent: text, pressed: on, parentElement: row,
      getAttribute: (n) => (n === 'aria-pressed' ? String(b.pressed) : null),
      click: () => row.press(b),
    };
    return b;
  };
  const makeRow = (ids) => {
    const row = { buttons: [] };
    row.all = button('ALL', true, row);
    row.chips = ids.map((id) => button(id, true, row));
    row.buttons = [row.all, ...row.chips];
    row.querySelectorAll = () => row.buttons;
    row.press = (b) => {
      if (b === row.all) for (const c of row.chips) c.pressed = true;
      else b.pressed = !b.pressed;
      row.all.pressed = row.chips.every((c) => c.pressed);
      queueMicrotask(notify);
    };
    return row;
  };
  const presetToggle = makeRow(['S1', 'S2']);
  presetToggle.all.textContent = 'All';
  let rows = [];
  const doc = {
    documentElement: {},
    querySelectorAll: () => [...rows, presetToggle].flatMap((r) => r.buttons),
  };
  return {
    doc,
    observers,
    mount(ids, off = []) {
      const row = makeRow(ids);
      for (const c of row.chips) c.pressed = !off.includes(c.textContent);
      row.all.pressed = row.chips.every((c) => c.pressed);
      rows = [row]; notify(); return row;
    },
    unmount() { rows = []; notify(); },
    presetToggle,
  };
}

async function harness(kept) {
  const page = standIn();
  const puts = [];
  let doc = kept;
  const saved = { document: globalThis.document, MutationObserver: globalThis.MutationObserver, fetch: globalThis.fetch };
  globalThis.document = page.doc;
  globalThis.MutationObserver = class { constructor(fn) { this.fn = fn; } observe() { page.observers.push(this.fn); } };
  globalThis.fetch = async (url, opts = {}) => {
    if (opts.method === 'PUT') { doc = JSON.parse(opts.body).data; puts.push(doc); }
    return { ok: true, json: async () => ({ data: doc }) };
  };
  let shared = null;
  activate({ url: (p) => `/__lpp/screen-filter-memory${p}`, log: { warn() {} }, share: (s) => { shared = s; } });
  await new Promise((r) => setTimeout(r, 0));
  const restore = () => Object.assign(globalThis, saved);
  return { page, puts, shared, restore };
}

const settle = () => new Promise((r) => setTimeout(r, 400));

test('page: a row that mounts after load is pressed back to what was kept', async () => {
  const h = await harness({ hidden: ['S2'] });
  try {
    const row = h.page.mount(['S1', 'S2', 'S3']);
    await settle();
    assert.deepEqual(row.chips.map((c) => c.pressed), [true, false, true]);
    assert.equal(h.page.presetToggle.chips[1].pressed, true, 'the Preset Toggle is not the filter');
    assert.equal(h.puts.length, 0, 'restoring is not a change to keep');
  } finally { h.restore(); }
});

test('page: the operator hiding a chip is kept; ALL forgets', async () => {
  const h = await harness({ hidden: [] });
  try {
    const row = h.page.mount(['S1', 'S2']);
    await settle();
    row.chips[0].click();
    await settle();
    assert.deepEqual(h.puts.at(-1), { hidden: ['S1'] });
    row.all.click();
    await settle();
    assert.deepEqual(h.puts.at(-1), { hidden: [] });
  } finally { h.restore(); }
});

test('page: coming back to a row Redux kept presses nothing', async () => {
  const h = await harness({ hidden: ['S2'] });
  try {
    const row = h.page.mount(['S1', 'S2']);
    await settle();
    h.page.unmount();
    /* Web RCS mounts the row again with the state it held. */
    const again = h.page.mount(['S1', 'S2'], ['S2']);
    await settle();
    assert.deepEqual(again.chips.map((c) => c.pressed), [true, false]);
    assert.equal(h.shared.stats.restored, 1);
    assert.equal(h.puts.length, 0);
  } finally { h.restore(); }
});
