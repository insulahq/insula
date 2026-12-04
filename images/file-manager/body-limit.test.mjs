// JSON bodies over the 10 MB cap — run via `node --test`.
//
// The router dispatched every handler with a bare `return handleX(...)` inside
// its try/catch, so a rejection from readBody (which runs before a handler's
// own try) escaped the catch. In the server's async request callback that is
// an unhandled rejection, and Node 22 exits on one: a single oversized write
// from the file editor or an API agent took the tenant's file manager down.
// readBody also destroyed the request socket, so even a caught error could not
// answer. The caller must get a 413 and the server must keep serving.
//
// Exercises the real HTTP router, like chunked-upload.test.mjs.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = mkdtempSync(join(tmpdir(), 'fm-body-'));
process.env.FM_BASE = BASE;
process.env.FM_NO_LISTEN = '1';
delete process.env.PLATFORM_INTERNAL_SECRET; // auth gate off for this suite

const { server } = await import('./server.mjs');

const port = await new Promise((resolve) => {
  server.listen(0, '127.0.0.1', () => resolve(server.address().port));
});
after(() => { server.close(); rmSync(BASE, { recursive: true, force: true }); });

const post = (path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('a write over 10 MB is refused with 413 and writes nothing', async () => {
  const res = await post('/write', { path: '/big.txt', content: 'x'.repeat(11 * 1024 * 1024) });
  assert.equal(res.status, 413);
  assert.match((await res.json()).error, /10 MB/);
  assert.equal(existsSync(join(BASE, 'big.txt')), false);
});

test('the server keeps serving after an oversized body', async () => {
  await post('/mkdir', { path: '/pad', junk: 'y'.repeat(11 * 1024 * 1024) });
  const res = await post('/write', { path: '/small.txt', content: 'still here\n' });
  assert.equal(res.status, 200);
  assert.equal(readFileSync(join(BASE, 'small.txt'), 'utf8'), 'still here\n');
});
