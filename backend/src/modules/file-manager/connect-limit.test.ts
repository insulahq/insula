/**
 * Real sockets, real ClientRequests. A connection that never opens is made
 * with a name lookup that never answers: the socket stays `connecting`, as it
 * does while the kernel retries a SYN nobody answers.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CONNECT_TIMEOUT_CODE, limitConnectTime } from './connect-limit.js';

const servers: http.Server[] = [];
const agents: http.Agent[] = [];
afterEach(async () => {
  agents.splice(0).forEach((a) => a.destroy());
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function server(answerAfterMs: number): Promise<number> {
  const s = http.createServer((_req, res) => {
    setTimeout(() => res.end('ok'), answerAfterMs);
  });
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return (s.address() as AddressInfo).port;
}

function send(options: http.RequestOptions, timeoutMs: number): Promise<{ body?: string; err?: Error & { code?: string }; ms: number }> {
  const start = Date.now();
  return new Promise((resolve) => {
    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ body, ms: Date.now() - start }));
    });
    limitConnectTime(req, timeoutMs);
    req.on('error', (err) => resolve({ err, ms: Date.now() - start }));
    req.end();
  });
}

describe('limitConnectTime', () => {
  it('fails a request whose connection never opens, after the limit, with its own code', async () => {
    const r = await send({ host: 'file-manager.example.test', port: 8111, lookup: () => undefined }, 150);
    expect(r.err).toMatchObject({ code: CONNECT_TIMEOUT_CODE, message: expect.stringMatching(/within 150 ms/) });
    expect(r.ms).toBeGreaterThanOrEqual(140);
    expect(r.ms).toBeLessThan(2_000);
  });

  it('does not time the answer: a slow answer on an open connection arrives', async () => {
    const port = await server(400);
    const r = await send({ host: '127.0.0.1', port }, 100);
    expect(r.err).toBeUndefined();
    expect(r.body).toBe('ok');
    expect(r.ms).toBeGreaterThanOrEqual(380);
  });

  it('does not time a kept-alive socket handed out already open', async () => {
    const port = await server(300);
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    agents.push(agent);
    expect((await send({ host: '127.0.0.1', port, agent }, 100)).body).toBe('ok');
    const again = await send({ host: '127.0.0.1', port, agent }, 100);
    expect(again.err).toBeUndefined();
    expect(again.body).toBe('ok');
  });
});
