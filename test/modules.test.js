/*
 * Every module must actually parse as an ES module.
 *
 * This test exists because `node --check` does not do that job. It exits 0 on
 * a file with an unbalanced argument list if the file also parses as
 * CommonJS-ambiguous, and it did exactly that on a real error here that only
 * surfaced when the browser refused to load the panel. Importing is the check;
 * --check is not.
 *
 * main.js and the hook are excluded deliberately: one boots the app on import
 * and the other is a classic script that expects a page.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join, dirname, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const src = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
/* The built-in plugins: both halves of each, and what they share. A plugin's
   page half is imported here under Node exactly as `src/` is, so it must not
   touch the DOM at import time either — it waits for `activate`. */
const plugins = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugins');
const SKIP = new Set(['main.js', 'loader.js', 'ws-hook.js']);
/* Folders that are another project's build, served as they are, not modules of
   this app: the Slide Sender add-in's pane (pptx-slide-sender-addin builds and
   tests it) runs its page at import. */
const SKIP_DIRS = new Set([join(plugins, 'slide-sender', 'pane')]);

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { if (!SKIP_DIRS.has(full)) out.push(...await walk(full)); }
    else if (entry.name.endsWith('.js') && !SKIP.has(entry.name)) out.push(full);
  }
  return out;
}

/*
 * An audio worklet runs in the AudioWorklet global scope, where
 * `AudioWorkletProcessor` and `registerProcessor` exist and almost nothing
 * else does. Stubbing the two of them is better than putting the file on the
 * skip list: the point of this test is catching a file that does not parse,
 * and skipping it would exempt the one file in the tree that no other test
 * ever loads.
 */
globalThis.AudioWorkletProcessor ??= class { constructor() { this.port = { postMessage() {} }; } };
globalThis.registerProcessor ??= () => {};

test('every module parses and links', async () => {
  const files = await walk(src);
  assert.ok(files.length >= 8, 'expected to find the module tree');
  for (const file of files) {
    await assert.doesNotReject(
      () => import(pathToFileURL(file).href),
      'failed to import ' + relative(src, file));
  }
});

test('every built-in plugin module parses and links', async () => {
  const files = await walk(plugins);
  assert.ok(files.some((f) => f.endsWith(join('companion', 'server.js'))), 'expected to find the plugins');
  for (const file of files) {
    await assert.doesNotReject(
      () => import(pathToFileURL(file).href),
      'failed to import ' + relative(plugins, file));
  }
});
