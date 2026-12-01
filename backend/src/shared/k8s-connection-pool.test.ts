import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createH2Server, type Http2Session } from 'node:http2';
import type { AddressInfo } from 'node:net';
import * as k8s from '@kubernetes/client-node';
// The transport client-node itself sends with (its dispatchers are undici Agents).
import { Agent, fetch as undiciFetch } from 'undici';
import {
  K8S_REQUEST_TIMEOUT_MS,
  createDispatcherPool,
  dispatcherKey,
  installK8sConnectionPool,
  isStreamingRequest,
  k8sRequestTimeoutMs,
  parseRequestTimeoutSeconds,
  pooledDispatcherCount,
  requestDeadlines,
} from './k8s-connection-pool.js';

const CA_1 = Buffer.from('ca-one').toString('base64');

/**
 * A KubeConfig pointing at `server`, authenticating with a bearer token.
 * Always with a CA: in-cluster configs carry the service-account CA, and that
 * is the case that got a fresh dispatcher per request. With no TLS options at
 * all the library hands the request to the global (already pooled) dispatcher.
 */
function kubeConfig(server: string, token: string, caData: string = CA_1): k8s.KubeConfig {
  const kc = new k8s.KubeConfig();
  kc.loadFromOptions({
    clusters: [{ name: 'c', server, caData, skipTLSVerify: false }],
    users: [{ name: 'u', token }],
    contexts: [{ name: 'ctx', cluster: 'c', user: 'u' }],
    currentContext: 'ctx',
  });
  return kc;
}

/** Run the library's own auth step and capture what it attaches. */
async function authenticate(kc: k8s.KubeConfig): Promise<{ dispatcher: unknown; headers: Record<string, string> }> {
  let dispatcher: unknown;
  const headers: Record<string, string> = {};
  const context = {
    setHeaderParam: (k: string, v: string) => { headers[k] = v; },
    setDispatcher: (d: unknown) => { dispatcher = d; },
    setAgent: () => { throw new Error('2.x must use a dispatcher, not an agent'); },
  };
  await kc.applySecurityAuthentication(context as never);
  return { dispatcher, headers };
}

describe('k8s connection pool', () => {
  it('the installed client still builds its dispatcher where the pool hooks in', () => {
    // If a library upgrade renames this, pooling silently turns off — fail here instead.
    expect(typeof (k8s.KubeConfig.prototype as unknown as { createDispatcher?: unknown }).createDispatcher)
      .toBe('function');
    expect(installK8sConnectionPool()).toBe(true);
  });

  it('two KubeConfigs for the same endpoint share one dispatcher', async () => {
    installK8sConnectionPool();
    const a = await authenticate(kubeConfig('https://pool-test-a.invalid:6443', 'token-a'));
    const b = await authenticate(kubeConfig('https://pool-test-a.invalid:6443', 'token-b'));
    expect(a.dispatcher).toBeDefined();
    expect(b.dispatcher).toBe(a.dispatcher);
    // The credential stays per request — sharing the socket shares no identity.
    expect(a.headers.Authorization).toBe('Bearer token-a');
    expect(b.headers.Authorization).toBe('Bearer token-b');
  });

  it('a different server or trust anchor gets its own dispatcher', async () => {
    installK8sConnectionPool();
    const base = await authenticate(kubeConfig('https://pool-test-b.invalid:6443', 't'));
    const otherServer = await authenticate(kubeConfig('https://pool-test-c.invalid:6443', 't'));
    const otherCa = await authenticate(kubeConfig(
      'https://pool-test-b.invalid:6443', 't', Buffer.from('ca-two').toString('base64'),
    ));
    expect(otherServer.dispatcher).not.toBe(base.dispatcher);
    expect(otherCa.dispatcher).not.toBe(base.dispatcher);
  });

  it('repeated requests on one KubeConfig do not grow the pool', async () => {
    installK8sConnectionPool();
    const kc = kubeConfig('https://pool-test-d.invalid:6443', 't');
    await authenticate(kc);
    const size = pooledDispatcherCount();
    for (let i = 0; i < 5; i++) await authenticate(kc);
    expect(pooledDispatcherCount()).toBe(size);
  });

  it('keys on transport identity only', () => {
    const cluster = { server: 'https://x:6443' };
    expect(dispatcherKey(cluster, { ca: Buffer.from('a') })).toBe(dispatcherKey(cluster, { ca: Buffer.from('a') }));
    expect(dispatcherKey(cluster, { ca: Buffer.from('a') })).not.toBe(dispatcherKey(cluster, { ca: Buffer.from('b') }));
    expect(dispatcherKey(cluster, { cert: 'c1' })).not.toBe(dispatcherKey(cluster, { cert: 'c2' }));
    expect(dispatcherKey(cluster, {})).not.toBe(dispatcherKey({ ...cluster, proxyUrl: 'http://p:3128' }, {}));
  });

  it('the installed dispatcher hands every request the deadline', async () => {
    // Spied before the dispatcher exists: compose() binds the agent's dispatch when it wraps it.
    const seen: Array<Record<string, unknown>> = [];
    const spy = vi.spyOn(Agent.prototype, 'dispatch').mockImplementation((opts, handler) => {
      seen.push(opts as unknown as Record<string, unknown>);
      // Answer at once, so no stall check is left pending.
      (handler as { onResponseStart?: () => void }).onResponseStart?.();
      return true;
    });
    try {
      installK8sConnectionPool();
      const { dispatcher } = await authenticate(kubeConfig('https://pool-test-e.invalid:6443', 't'));
      const d = dispatcher as { dispatch: (opts: object, handler: object) => boolean };
      const handler = { onResponseStart: () => undefined, onResponseError: () => undefined };
      d.dispatch({ origin: 'https://pool-test-e.invalid:6443', path: '/api/v1/nodes', method: 'GET' }, handler);
      d.dispatch({ origin: 'https://pool-test-e.invalid:6443', path: '/api/v1/pods?watch=true', method: 'GET' }, handler);
    } finally {
      spy.mockRestore();
    }
    const timeout = k8sRequestTimeoutMs();
    expect(seen).toHaveLength(2);
    expect(seen[0]).toMatchObject({ headersTimeout: timeout, bodyTimeout: timeout });
    expect(seen[1]).not.toHaveProperty('headersTimeout');
    expect(seen[1]).not.toHaveProperty('bodyTimeout');
  });
});

describe('K8S_REQUEST_TIMEOUT_SECONDS', () => {
  it('takes whole seconds from 5 to 300', () => {
    expect(parseRequestTimeoutSeconds('5')).toBe(5_000);
    expect(parseRequestTimeoutSeconds(' 45 ')).toBe(45_000);
    expect(parseRequestTimeoutSeconds('300')).toBe(300_000);
  });

  it.each([undefined, '', '  ', '4', '0', '301', '1.5', '-10', '30s', 'abc'])('rejects %j', (raw) => {
    expect(parseRequestTimeoutSeconds(raw)).toBeNull();
  });

  it('defaults to 65 s — past the apiserver\'s own 60 s — and an unusable value keeps the default', () => {
    expect(K8S_REQUEST_TIMEOUT_MS).toBe(65_000);
    expect(k8sRequestTimeoutMs({})).toBe(65_000);
    expect(k8sRequestTimeoutMs({ K8S_REQUEST_TIMEOUT_SECONDS: '90' })).toBe(90_000);
    expect(k8sRequestTimeoutMs({ K8S_REQUEST_TIMEOUT_SECONDS: '2' })).toBe(65_000);
  });
});

describe('isStreamingRequest', () => {
  it.each([
    '/api/v1/pods?watch=true&resourceVersion=12',
    '/apis/apps/v1/deployments?allowWatchBookmarks=true&watch=1',
    '/api/v1/namespaces/t1/pods/web-0/log?follow=true&container=app',
    '/api/v1/watch/pods',
    '/apis/longhorn.io/v1beta2/watch/namespaces/longhorn-system/replicas',
    '/api/v1/namespaces/t1/services/web/proxy/metrics',
    '/api/v1/nodes/worker-1/proxy/stats/summary',
    '/api/v1/namespaces/t1/pods/web-0/exec?command=sh',
    '/api/v1/namespaces/t1/pods/web-0/portforward',
  ])('%s is a stream', (path) => {
    expect(isStreamingRequest(path)).toBe(true);
  });

  it.each([
    undefined,
    '/api/v1/nodes',
    '/api/v1/pods?watch=false',
    '/api/v1/pods?watch=0',
    '/api/v1/namespaces/t1/pods/web-0/log?tailLines=200',
    '/api/v1/namespaces/watch/pods',
    '/api/v1/namespaces/proxy/configmaps/exec',
    '/apis/longhorn.io/v1beta2/namespaces/longhorn-system/replicas?labelSelector=a%3Db',
  ])('%s is not', (path) => {
    expect(isStreamingRequest(path)).toBe(false);
  });
});

describe('requestDeadlines', () => {
  interface Handler {
    readonly who: string;
    onResponseStart(): void;
    onResponseEnd(): void;
    onResponseError(controller: unknown, err: unknown): void;
    readonly onRequestUpgrade?: unknown;
  }

  const ORIGIN = 'https://10.43.0.1:443';

  function run(path: string, opts: Record<string, unknown> = {}) {
    const onSuspect = vi.fn();
    const box: { opts?: Record<string, unknown>; handler?: Handler } = {};
    const dispatch = requestDeadlines({ timeoutMs: 7_000, stallMs: 3_000 }, onSuspect)((o, h) => {
      box.opts = o as Record<string, unknown>;
      box.handler = h as Handler;
      return true;
    });
    const calls: string[] = [];
    const handler = {
      who: 'fetch',
      onResponseStart(this: { who: string }) { calls.push(`start:${this.who}`); },
      onResponseEnd(this: { who: string }) { calls.push(`end:${this.who}`); },
      onResponseError(this: { who: string }, _c: unknown, err: unknown) {
        calls.push(`error:${this.who}:${(err as { code?: string }).code}`);
      },
    };
    dispatch({ origin: ORIGIN, path, ...opts }, handler);
    if (!box.opts || !box.handler) throw new Error('not dispatched');
    return { onSuspect, calls, opts: box.opts, handler: box.handler };
  }

  const timeoutError = (code: string) => Object.assign(new Error(code), { code });

  afterEach(() => { vi.useRealTimers(); });

  it('sets both deadlines on a request, and leaves a stream to undici\'s own', () => {
    expect(run('/api/v1/nodes').opts).toMatchObject({ path: '/api/v1/nodes', headersTimeout: 7_000, bodyTimeout: 7_000 });
    for (const path of ['/api/v1/pods?watch=true', '/api/v1/namespaces/t1/pods/web-0/log?follow=true']) {
      const stream = run(path).opts;
      expect(stream).not.toHaveProperty('headersTimeout');
      expect(stream).not.toHaveProperty('bodyTimeout');
    }
  });

  it('suspects a stream that stalls before its headers too — the check decides', () => {
    vi.useFakeTimers();
    const r = run('/api/v1/pods?watch=true');
    vi.advanceTimersByTime(3_000);
    expect(r.onSuspect).toHaveBeenCalledWith(ORIGIN, 'stalled');
  });

  it('keeps a deadline the caller set itself', () => {
    expect(run('/api/v1/nodes', { headersTimeout: 1_000, bodyTimeout: 2_000 }).opts)
      .toMatchObject({ headersTimeout: 1_000, bodyTimeout: 2_000 });
  });

  it('suspects the connection when a request has no answer after the stall time', () => {
    vi.useFakeTimers();
    const r = run('/api/v1/nodes');
    vi.advanceTimersByTime(2_999);
    expect(r.onSuspect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(r.onSuspect).toHaveBeenCalledWith(ORIGIN, 'stalled');
  });

  it('does not, once the response has started — a long body or a quiet watch is not a stall', () => {
    vi.useFakeTimers();
    const r = run('/api/v1/pods?watch=true');
    r.handler.onResponseStart();
    vi.advanceTimersByTime(60_000);
    expect(r.onSuspect).not.toHaveBeenCalled();
    expect(r.calls).toEqual(['start:fetch']);
  });

  it('suspects a missed headers deadline, and the handler still gets the error', () => {
    const r = run('/api/v1/nodes');
    r.handler.onResponseError(null, timeoutError('UND_ERR_HEADERS_TIMEOUT'));
    expect(r.onSuspect).toHaveBeenCalledWith(ORIGIN, 'timed out');
    expect(r.calls).toEqual(['error:fetch:UND_ERR_HEADERS_TIMEOUT']);
  });

  it('suspects a body gap, on a request or a stream', () => {
    for (const path of ['/api/v1/nodes', '/api/v1/pods?watch=true']) {
      const r = run(path);
      r.handler.onResponseError(null, timeoutError('UND_ERR_BODY_TIMEOUT'));
      expect(r.onSuspect).toHaveBeenCalledWith(ORIGIN, 'timed out');
    }
  });

  it.each(['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_ABORTED', 'UND_ERR_DESTROYED', undefined])(
    'does not suspect %s, and an error ends the stall timer',
    (code) => {
      vi.useFakeTimers();
      const r = run('/api/v1/nodes');
      r.handler.onResponseError(null, Object.assign(new Error('x'), { code }));
      vi.advanceTimersByTime(60_000);
      expect(r.onSuspect).not.toHaveBeenCalled();
    },
  );

  it('passes every other handler method through, bound to the handler', () => {
    const r = run('/api/v1/nodes');
    r.handler.onResponseStart();
    r.handler.onResponseEnd();
    expect(r.calls).toEqual(['start:fetch', 'end:fetch']);
    expect(r.handler.who).toBe('fetch');
    expect(r.handler.onRequestUpgrade).toBeUndefined();
  });
});

describe('the liveness check', () => {
  it('ends on its own clock — a check undici never starts (queued behind a full stream limit) still retires a dead connection', async () => {
    const warn = vi.fn();
    const checks: Array<{ origin: string; path: string }> = [];
    const destroy = vi.fn(async () => undefined);
    const raw = {
      // The request a caller sends: never answered.
      compose: (interceptor: (d: (o: object, h: object) => boolean) => (o: object, h: object) => boolean) =>
        ({ dispatch: interceptor(() => true) }),
      destroy,
      // The check: never sent, so only its signal can end it.
      request: (o: { origin: string; path: string; signal: AbortSignal }) => {
        checks.push({ origin: o.origin, path: o.path });
        return new Promise((_resolve, reject) => {
          o.signal.addEventListener('abort', () => reject(o.signal.reason));
        });
      },
    };
    const pool = createDispatcherPool({ timeoutMs: 5_000, stallMs: 50, livenessTimeoutMs: 100, log: { warn } });
    const d = pool.wrap(() => raw).call(null, { server: 'https://10.43.0.1:6443/' }, { ca: 'ca' }) as {
      dispatch: (o: object, h: object) => boolean;
    };
    // No origin on the request: the check falls back to the cluster's server.
    d.dispatch({ path: '/api/v1/nodes', method: 'GET' }, { onResponseError: () => undefined });

    await vi.waitFor(() => expect(destroy).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    expect(checks).toEqual([{ origin: 'https://10.43.0.1:6443', path: '/livez/ping' }]);
    expect(pool.size()).toBe(0);
    expect(warn.mock.calls[0]?.[0]).toMatch(/^\[k8s-connection-pool\] https:\/\/10\.43\.0\.1:6443: a request had no answer after 0\.05 s/);
  });
});

// ─── real undici, against local servers ─────────────────────────────────────

type Reply = 'answer' | 'silent' | { delayMs: number };

/**
 * An HTTP/1.1 server whose answer depends on the path: `/livez/ping` and
 * `/api/v1/nodes` each answer, answer late, or never say a word (what a
 * connection to a server that has been cut off looks like).
 */
async function h1Server(ping: Reply, nodes: Reply): Promise<{ url: string; close: () => Promise<void> }> {
  const held: Array<{ destroy: () => void }> = [];
  const server = createHttpServer((req, res) => {
    held.push(req.socket);
    const reply = req.url?.startsWith('/livez/ping') ? ping : nodes;
    const send = () => { res.setHeader('content-type', 'application/json'); res.end('{"kind":"NodeList","items":[]}'); };
    if (reply === 'answer') send();
    else if (reply !== 'silent') setTimeout(send, reply.delayMs);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => { held.forEach((s) => s.destroy()); await new Promise((r) => server.close(r)); },
  };
}

/**
 * The same over cleartext HTTP/2, counting the sessions (connections) it was
 * given. `set` changes the replies on the fly — a cut, then a heal.
 */
async function h2Server(ping: Reply, nodes: Reply): Promise<{
  url: string;
  sessions: () => number;
  set: (ping: Reply, nodes: Reply) => void;
  close: () => Promise<void>;
}> {
  const sessions: Http2Session[] = [];
  const replies = { ping, nodes };
  const server = createH2Server();
  server.on('session', (s) => { sessions.push(s); s.on('error', () => undefined); });
  server.on('stream', (stream, headers) => {
    stream.on('error', () => undefined);
    const reply = String(headers[':path']).startsWith('/livez/ping') ? replies.ping : replies.nodes;
    const send = () => { if (!stream.destroyed) { stream.respond({ ':status': 200 }); stream.end('{"kind":"NodeList","items":[]}'); } };
    if (reply === 'answer') send();
    else if (reply !== 'silent') setTimeout(send, reply.delayMs);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sessions: () => sessions.length,
    set: (p, n) => { replies.ping = p; replies.nodes = n; },
    close: async () => { sessions.forEach((s) => s.destroy()); await new Promise((r) => server.close(r)); },
  };
}

const FAST = { timeoutMs: 1_500, stallMs: 150, livenessTimeoutMs: 150 };

function poolOf(agentOptions: ConstructorParameters<typeof Agent>[0] = {}) {
  const agents: Agent[] = [];
  const warn = vi.fn();
  const pool = createDispatcherPool({ ...FAST, log: { warn } });
  const create = pool.wrap(() => { const a = new Agent(agentOptions); agents.push(a); return a; });
  const dispatcherFor = (server: string) => create.call(null, { server }, { ca: 'ca' }) as Agent;
  const destroyAll = () => Promise.all(agents.map((a) => a.destroy().catch(() => undefined)));
  return { pool, agents, warn, dispatcherFor, destroyAll };
}

// Top-level `useH2c`: an Agent's Pool builds the connector and reads only that one.
const H2C = { allowH2: true, useH2c: true } as ConstructorParameters<typeof Agent>[0];

async function nodes(url: string, dispatcher: Agent, signal?: AbortSignal): Promise<unknown> {
  const res = await undiciFetch(`${url}/api/v1/nodes`, { dispatcher, signal });
  return res.json();
}

const causeCode = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code;

describe('a connection that stops answering (real undici, HTTP/1.1)', () => {
  it('is checked, found dead, dropped — the request fails long before its deadline, and the next one dials again', async () => {
    const srv = await h1Server('silent', 'silent');
    const { pool, agents, warn, dispatcherFor, destroyAll } = poolOf();
    try {
      const first = dispatcherFor(srv.url);
      const started = Date.now();
      const err = await nodes(srv.url, first).then(() => null, (e: unknown) => e);
      const took = Date.now() - started;
      expect(err).not.toBeNull();
      expect(took).toBeGreaterThanOrEqual(250); // stall 150 + check 150
      expect(took).toBeLessThan(FAST.timeoutMs);
      expect(pool.size()).toBe(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(
        /: a request had no answer after 0\.15 s and \/livez\/ping none within 0\.15 s — dropped the connection/,
      );
      expect(agents[0]?.destroyed).toBe(true);
      expect(dispatcherFor(srv.url)).not.toBe(first);
      expect(agents).toHaveLength(2);
    } finally {
      await destroyAll();
      await srv.close();
    }
  });

  it('a slow request on a connection that answers is left alone, and succeeds', async () => {
    const srv = await h1Server('answer', { delayMs: 500 });
    const { pool, agents, warn, dispatcherFor, destroyAll } = poolOf();
    try {
      const d = dispatcherFor(srv.url);
      expect(await nodes(srv.url, d)).toMatchObject({ kind: 'NodeList' });
      expect(dispatcherFor(srv.url)).toBe(d);
      expect(pool.size()).toBe(1);
      expect(agents).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await destroyAll();
      await srv.close();
    }
  });

  it('a request that misses its deadline on a connection that answers fails alone', async () => {
    const srv = await h1Server('answer', 'silent');
    const { pool, warn, dispatcherFor, destroyAll } = poolOf();
    try {
      const d = dispatcherFor(srv.url);
      const err = await nodes(srv.url, d).then(() => null, (e: unknown) => e);
      expect(causeCode(err)).toBe('UND_ERR_HEADERS_TIMEOUT');
      await new Promise((r) => setTimeout(r, 300)); // the check after the timeout
      expect(dispatcherFor(srv.url)).toBe(d);
      expect(pool.size()).toBe(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await destroyAll();
      await srv.close();
    }
  });

  it('a request the caller aborts is not a dead connection', async () => {
    const srv = await h1Server('silent', 'silent');
    const { pool, warn, dispatcherFor, destroyAll } = poolOf();
    try {
      const d = dispatcherFor(srv.url);
      const err = await nodes(srv.url, d, AbortSignal.timeout(50)).then(() => null, (e: unknown) => e);
      expect((err as { name?: string }).name).toBe('TimeoutError');
      await new Promise((r) => setTimeout(r, 400)); // past stall + check
      expect(pool.size()).toBe(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await destroyAll();
      await srv.close();
    }
  });
});

describe('a connection that stops answering (real undici, HTTP/2)', () => {
  it('without the pool, a timed-out request leaves the session up and the next request waits on it too', async () => {
    // The undici behaviour this module exists for: the deadline resets the
    // stream, never the connection.
    const srv = await h2Server('silent', 'silent');
    const agent = new Agent({ ...H2C, headersTimeout: 200 });
    try {
      for (let i = 0; i < 2; i++) {
        const err = await nodes(srv.url, agent).then(() => null, (e: unknown) => e);
        expect(causeCode(err)).toBe('UND_ERR_HEADERS_TIMEOUT');
      }
      expect(srv.sessions()).toBe(1);
    } finally {
      await agent.destroy();
      await srv.close();
    }
  });

  it('with the pool, every request on the dead session fails at once, the connection is dropped once, and the next request gets a new session', async () => {
    const srv = await h2Server('answer', 'answer');
    const { pool, warn, dispatcherFor, destroyAll } = poolOf(H2C);
    try {
      // One session, established and in use — then the server goes quiet.
      const d = dispatcherFor(srv.url);
      expect(await nodes(srv.url, d)).toMatchObject({ kind: 'NodeList' });
      srv.set('silent', 'silent');

      const started = Date.now();
      const results = await Promise.allSettled([1, 2, 3].map(() => nodes(srv.url, d)));
      expect(results.every((r) => r.status === 'rejected')).toBe(true);
      expect(Date.now() - started).toBeLessThan(FAST.timeoutMs);
      expect(srv.sessions()).toBe(1); // all three were on the one session
      expect(warn).toHaveBeenCalledTimes(1);
      expect(pool.size()).toBe(0);

      // The link is back: the next request dials a new session and is answered.
      srv.set('answer', 'answer');
      const next = dispatcherFor(srv.url);
      expect(next).not.toBe(d);
      expect(await nodes(srv.url, next)).toMatchObject({ kind: 'NodeList' });
      expect(srv.sessions()).toBe(2);
    } finally {
      await destroyAll();
      await srv.close();
    }
  });

  it('a session that answers the check is kept, though one request on it is slow', async () => {
    const srv = await h2Server('answer', { delayMs: 500 });
    const { pool, warn, dispatcherFor, destroyAll } = poolOf(H2C);
    try {
      const d = dispatcherFor(srv.url);
      expect(await nodes(srv.url, d)).toMatchObject({ kind: 'NodeList' });
      expect(pool.size()).toBe(1);
      expect(srv.sessions()).toBe(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await destroyAll();
      await srv.close();
    }
  });
});
