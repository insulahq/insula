// /rename error answers — run via `node --test`.
//
// rename(2) fails with ENOENT both when the source is missing and when the
// destination's folder is missing, and every ENOENT was answered "Source not
// found". A caller (the file editor, an API agent) moving an existing file
// into a folder that does not exist yet was told its file was gone.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = mkdtempSync(join(tmpdir(), 'fm-rename-'));
process.env.FM_BASE = BASE;
process.env.FM_NO_LISTEN = '1';
delete process.env.PLATFORM_INTERNAL_SECRET; // auth gate off for this suite

const { server } = await import('./server.mjs');

const port = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
after(() => { server.close(); rmSync(BASE, { recursive: true, force: true }); });

const rename = (oldPath, newPath) => fetch(`http://127.0.0.1:${port}/rename`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ oldPath, newPath }),
});

test('a missing source is reported as the source', async () => {
  const res = await rename('/nope.txt', '/other.txt');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'Source not found');
});

test('a missing destination folder is reported as the destination, and the source stays', async () => {
  writeFileSync(join(BASE, 'here.txt'), 'x');
  const res = await rename('/here.txt', '/no-such-dir/here.txt');
  assert.equal(res.status, 404);
  assert.equal((await res.json()).error, 'Destination folder not found');
  assert.equal(existsSync(join(BASE, 'here.txt')), true);
});
