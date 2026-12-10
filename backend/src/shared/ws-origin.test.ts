import { describe, it, expect } from 'vitest';
import { isAllowedWsOrigin } from './ws-origin.js';

const configured = new Set(['https://admin.example.test', 'https://tenant.example.test']);

describe('isAllowedWsOrigin', () => {
  it('allows a request with no Origin (not a browser page)', () => {
    expect(isAllowedWsOrigin(undefined, 'admin.example.test', configured)).toBe(true);
  });

  it('allows the host the request came in on', () => {
    expect(isAllowedWsOrigin('https://admin.example.test', 'admin.example.test', new Set())).toBe(true);
    expect(isAllowedWsOrigin('https://Admin.Example.Test', 'admin.example.test', new Set())).toBe(true);
    expect(isAllowedWsOrigin('http://localhost:5173', 'localhost:5173', new Set())).toBe(true);
  });

  it('allows a configured panel origin on another host', () => {
    expect(isAllowedWsOrigin('https://tenant.example.test', 'api.example.test', configured)).toBe(true);
  });

  it.each([
    ['https://evil.example.net', 'admin.example.test'],
    ['https://admin.example.test.evil.example.net', 'admin.example.test'],
    ['https://example.test', 'admin.example.test'],
    ['https://admin.example.test:8443', 'admin.example.test'],
    ['null', 'admin.example.test'],
    ['file://', 'admin.example.test'],
    ['', 'admin.example.test'],
  ])('refuses Origin %j on host %j', (origin, host) => {
    expect(isAllowedWsOrigin(origin, host, configured)).toBe(false);
  });
});

describe('wsOriginGuard on a real WebSocket upgrade', () => {
  async function server() {
    const Fastify = (await import('fastify')).default;
    const websocket = (await import('@fastify/websocket')).default;
    const { wsOriginGuard } = await import('./ws-origin.js');
    const app = Fastify();
    // No configured panel URLs: only the request's own host is allowed.
    app.decorate('db', { select: () => ({ from: () => ({ limit: async () => [] }) }) } as never);
    await app.register(websocket);
    app.get('/ws', { websocket: true, preValidation: wsOriginGuard(app) }, (socket) => {
      socket.on('message', () => socket.send('hello'));
    });
    await app.ready();
    return app;
  }

  async function firstMessage(ws: import('ws').WebSocket): Promise<string> {
    const reply = new Promise<string>((resolve) => ws.once('message', (data) => resolve(String(data))));
    ws.send('ping');
    return reply;
  }

  it('opens the socket for the panel on the same host', async () => {
    const app = await server();
    const ws = await app.injectWS('/ws', { headers: { origin: 'https://admin.example.test', host: 'admin.example.test' } });
    expect(await firstMessage(ws)).toBe('hello');
    ws.terminate();
    await app.close();
  });

  it('opens the socket for a client that sends no Origin', async () => {
    const app = await server();
    const ws = await app.injectWS('/ws', { headers: { host: 'admin.example.test' } });
    expect(await firstMessage(ws)).toBe('hello');
    ws.terminate();
    await app.close();
  });

  it('refuses the upgrade for a page on another origin', async () => {
    const app = await server();
    await expect(
      app.injectWS('/ws', { headers: { origin: 'https://evil.example.net', host: 'admin.example.test' } }),
    ).rejects.toThrow();
    await app.close();
  });
});
