/*
 * Remembered Screens / Aux. filter — the plugin's page half.
 *
 * Watches the vendor's chip row on Screens / Aux. Whenever the row appears
 * or the set of chips on it changes (a page load, a screen coming into
 * service), it presses the chips that differ from what was kept for this
 * switcher. Whenever the operator changes the row, it keeps the new choice.
 * `core.js` says what is kept and why.
 *
 * ## Finding the row
 *
 * Web RCS classes carry a per-build hash, so the row is found by what it
 * does, not by a class: a toggle button (`aria-pressed`) reading exactly
 * `ALL`, whose parent also holds toggle buttons named like chips (`S1`,
 * `A2`). The Preset Toggle on the right spells its own `All` and the Edit
 * View pair has no ALL, so neither is taken for it. Our own panels' chips
 * carry no `aria-pressed`.
 *
 * ## Pressing a chip
 *
 * `.click()` on the vendor's button goes through its own handler into its
 * Redux store, exactly as a finger would; nothing here writes the store or
 * the switcher. The chip filter is page state: no other client sees it.
 *
 * ## No flash of the whole wall
 *
 * The restore runs inside the MutationObserver callback, a microtask after
 * React puts the row in, so the browser has not painted the full wall yet
 * when the chips are pressed. If the kept document has not arrived by the
 * time the row does, the wall shows everything until it has.
 */

import { normalise, toPress, afterChange, same, CHIP_ID } from './core.js';

const SAVE_AFTER_MS = 300;

export default function activate(ctx) {
  if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;

  let saved = null;          // null until the server has answered
  let lastIds = '';          // the chip ids on the page at the last look
  let lastState = '';        // and their on/off, at the last look
  let timer = null;
  const stats = { restored: 0, saves: 0, failures: 0 };

  /** The chip rows: each ALL toggle's parent, with the per-output chips in it. */
  function chips() {
    const out = [];
    for (const all of document.querySelectorAll('button[aria-pressed]')) {
      if (all.textContent.trim() !== 'ALL') continue;
      const row = all.parentElement;
      if (!row) continue;
      for (const b of row.querySelectorAll('button[aria-pressed]')) {
        if (b === all) continue;
        const id = b.textContent.trim();
        if (CHIP_ID.test(id)) out.push({ id, on: b.getAttribute('aria-pressed') === 'true', el: b });
      }
    }
    return out;
  }

  const sig = (list, withState) => list.map((c) => (withState ? `${c.id}:${c.on ? 1 : 0}` : c.id)).join(',');

  function look() {
    if (saved === null) return;
    const now = chips();
    if (!now.length) { lastIds = ''; lastState = ''; return; }

    const ids = sig(now, false);
    if (ids !== lastIds) {
      lastIds = ids;
      const press = new Set(toPress(now, saved));
      for (const c of now) if (press.has(c.id)) c.el.click();
      if (press.size) stats.restored += press.size;
      lastState = sig(chips(), true);
      return;
    }

    const state = sig(now, true);
    if (state === lastState) return;
    lastState = state;
    const next = afterChange(now, saved);
    if (same(next, saved)) return;
    saved = next;
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_AFTER_MS);
  }

  async function save() {
    try {
      const res = await fetch(ctx.url('/hidden'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: saved }),
      });
      if (!res.ok) throw new Error(`the app answered ${res.status}`);
      stats.saves += 1;
    } catch (err) {
      stats.failures += 1;
      ctx.log.warn('could not keep the Screens / Aux. filter', err);
    }
  }

  async function load() {
    try {
      const res = await fetch(ctx.url('/hidden'), { cache: 'no-store' });
      if (!res.ok) throw new Error(`the app answered ${res.status}`);
      saved = normalise((await res.json()).data);
    } catch (err) {
      /* Inert rather than guessing: with nothing kept, the row is the vendor's. */
      ctx.log.warn('could not read the kept Screens / Aux. filter', err);
      return;
    }
    look();
  }

  new MutationObserver(look).observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed'],
  });
  load();

  /* For `window.__WRU.shared('screen-filter-memory')` when checking it on a frame. */
  ctx.share({ stats, kept: () => saved, chips: () => chips().map(({ id, on }) => ({ id, on })) });
}
