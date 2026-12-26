import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { registerAuth } from '../../middleware/auth.js';
import { catalogRoutes } from './routes.js';

describe('GET /catalog/:id/icon', () => {
  let app: FastifyInstance;
  let dir: string;
  let log = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'catalog-icon-'));
    await mkdir(join(dir, 'wordpress'));
    await writeFile(join(dir, 'wordpress', 'icon.png'), 'png-bytes');

    // One row serves as the entry and as its repository.
    const row = { id: 'ce-1', code: 'wordpress', sourceRepoId: 'repo-1', manifestUrl: null, localCachePath: dir };
    const stream = new Writable({ write(chunk, _encoding, done) { log += String(chunk); done(); } });
    app = Fastify({ logger: { level: 'error', stream } });
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    registerAuth(app);
    app.decorate('db', { select: () => ({ from: () => ({ where: async () => [row] }) }) } as never);
    // Like the compression in the real app: the answer leaves later than the handler ends.
    app.addHook('onSend', async (_request, _reply, payload) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return payload;
    });
    await app.register(catalogRoutes, { prefix: '/api/v1' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('answers once', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/catalog/ce-1/icon' });
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('png-bytes');
    expect(log).toBe('');
  });
});
