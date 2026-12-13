/*
 * Remembered Screens / Aux. filter — the plugin's server half: one document
 * per switcher, read and written by the page.
 *
 * Per switcher because the chips name one box's screens: S2 on the main frame
 * is not S2 on a backup frame with a different preconfig. Kept by the server
 * rather than in `localStorage` so a page on a tablet and one on the desk
 * agree, and a browser that throws its storage away still gets it back.
 */

import { normalise } from './core.js';

const DOC = 'screen-filter';

export default function activate(ctx) {
  const storage = () => {
    if (!ctx.storage) throw new ctx.HttpError(501, 'no storage configured');
    return ctx.storage;
  };

  ctx.route('GET', '/hidden', async (req, res, h) => {
    h.json(200, { data: normalise(await storage().load(DOC, { perDevice: true })) });
  });

  ctx.route('PUT', '/hidden', async (req, res, h) => {
    const store = storage();
    const body = await h.readJson(16 * 1024);
    const data = normalise(body && body.data !== undefined ? body.data : body);
    await store.save(DOC, data, { perDevice: true });
    h.json(200, { ok: true, data });
  });
}
