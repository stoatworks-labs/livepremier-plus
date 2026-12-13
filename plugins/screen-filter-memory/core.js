/*
 * Remembered Screens / Aux. filter — the part both halves share. No I/O, no DOM.
 *
 * ## What it remembers
 *
 * The vendor's Screens / Aux. page has a row of chips, an ALL and one per
 * screen and aux in service, that choose which of them the wall draws. The
 * choice is Web RCS Redux state: it survives moving between the vendor's own
 * pages, and it is lost on every page load. A tab the browser has put to
 * sleep and reloaded, a dropped socket, F5: each brings back every output the
 * operator had hidden.
 *
 * So the plugin keeps one thing per switcher: the ids of the chips that are
 * off. Not the ones that are on — a screen that comes into service later must
 * appear, as it does under the vendor's ALL, rather than fall outside a
 * stale list.
 *
 * ## Why ids and not screens and auxes apart
 *
 * The chip's text is the whole identity the vendor gives it (`S2`, `A1`),
 * and the two rows never share one. Keeping one flat list means nothing here
 * depends on reading which row a chip sits in, which is markup.
 */

/** A chip id as the vendor writes it: `S1`…, `A1`…. Anything else is not ours to keep. */
export const CHIP_ID = /^[A-Z]{1,3}\d{1,3}$/;

/** At most this many: a LivePremier has 24 screens and 48 auxes; anything longer is not a filter. */
export const MAX_HIDDEN = 256;

/**
 * The stored document, whatever came in: `{ hidden: ['S2', 'A1'] }`, sorted,
 * without repeats or anything that is not a chip id.
 */
export function normalise(data) {
  const list = data && Array.isArray(data.hidden) ? data.hidden : [];
  const ids = new Set();
  for (const id of list) {
    if (typeof id === 'string' && CHIP_ID.test(id)) ids.add(id);
    if (ids.size >= MAX_HIDDEN) break;
  }
  return { hidden: [...ids].sort(byId) };
}

/** S before A, then by number: the order the vendor draws them. */
function byId(a, b) {
  const [, ka, na] = a.match(/^([A-Z]+)(\d+)$/);
  const [, kb, nb] = b.match(/^([A-Z]+)(\d+)$/);
  if (ka !== kb) return ka === 'S' ? -1 : kb === 'S' ? 1 : ka < kb ? -1 : 1;
  return Number(na) - Number(nb);
}

/**
 * The chips to press so the row matches what was kept.
 *
 * @param {Array<{id: string, on: boolean}>} chips the per-output chips now on the page (not ALL)
 * @param {{hidden: string[]}} saved
 * @returns {string[]} ids whose state differs from the kept one
 */
export function toPress(chips, saved) {
  const hidden = new Set(normalise(saved).hidden);
  return chips
    .filter((c) => CHIP_ID.test(c.id))
    .filter((c) => c.on === hidden.has(c.id))
    .map((c) => c.id);
}

/**
 * What to keep after the operator changed the row.
 *
 * A kept id with no chip on the page now (a screen out of service) stays
 * kept, so it is still hidden when it comes back. Every chip on — the
 * vendor's ALL — clears the lot: ALL means "show me everything", and a
 * screen remembered as hidden would contradict it the next time it appeared.
 *
 * @param {Array<{id: string, on: boolean}>} chips
 * @param {{hidden: string[]}} saved
 */
export function afterChange(chips, saved) {
  const mine = chips.filter((c) => CHIP_ID.test(c.id));
  if (mine.length && mine.every((c) => c.on)) return { hidden: [] };
  const present = new Set(mine.map((c) => c.id));
  const kept = normalise(saved).hidden.filter((id) => !present.has(id));
  return normalise({ hidden: [...kept, ...mine.filter((c) => !c.on).map((c) => c.id)] });
}

/** Two documents say the same thing. */
export const same = (a, b) => normalise(a).hidden.join() === normalise(b).hidden.join();
