import { Writable } from 'node:stream';
import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { mtlsVerifyRoutes } from './verify-route.js';

describe('GET /internal/mtls/verify', () => {
  it.each([
    ['no certificate', {}, 200, 'ok'],
    ['an unreadable certificate', { 'x-forwarded-tls-client-cert': 'junk' }, 403, 'mtls: unparseable client certificate'],
  ])('answers once: %s', async (_name, headers, status, body) => {
    let log = '';
    const stream = new Writable({ write(chunk, _encoding, done) { log += String(chunk); done(); } });
    const app = Fastify({ logger: { level: 'warn', stream } });
    // Like the real app, whose onSend hooks are async: the answer leaves later than the handler ends.
    app.addHook('onSend', async (_request, _reply, payload) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return payload;
    });
    await app.register(mtlsVerifyRoutes);

    const res = await app.inject({ method: 'GET', url: '/internal/mtls/verify', headers });
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    expect(res.statusCode).toBe(status);
    expect(res.body).toBe(body);
    expect(log).not.toContain('already sent');
    await app.close();
  });
});
