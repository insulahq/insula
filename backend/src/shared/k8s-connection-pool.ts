/**
 * One pooled HTTP dispatcher per Kubernetes API endpoint, shared by every
 * `KubeConfig` in the process.
 *
 * `@kubernetes/client-node` 2.x builds a NEW undici `Agent` for every request
 * (`applySecurityAuthentication` → `createDispatcher`, which has no cache), so
 * every API call opened its own TCP connection and paid a full TLS handshake,
 * then threw the socket away. Measured on a three-node production cluster:
 * ~4 new apiserver connections per second per platform-api replica, and the
 * handshakes alone were a visible share of the node-to-node traffic.
 *
 * The backend constructs a `KubeConfig` in dozens of places, so fixing the
 * call sites one by one would never be finished. The dispatcher factory is the
 * one place every request passes through: wrapping it once, at startup, makes
 * all of them reuse keep-alive connections.
 *
 * What may be shared, and what may not: a dispatcher carries only TRANSPORT
 * state — the server, the CA it trusts, a client certificate if one is used,
 * proxy settings. The bearer token is a per-request header that
 * `applySecurityAuthentication` sets on the request context, not on the
 * dispatcher, so sharing one between two `KubeConfig`s that point at the same
 * server with the same TLS identity cannot leak a credential. The cache key is
 * exactly that transport identity; anything else gets its own dispatcher.
 *
 * ## A dead connection must not hold every request
 * Pooled, one HTTP/2 connection carries every request of the process to an
 * endpoint — typed calls, watches, logs. kube-proxy sends that connection to
 * ONE apiserver. When the network to that server is cut, nothing tells the
 * client: undici pings the connection every 60 s but never times a ping out,
 * and a request that times out resets only its own stream. On lab staging,
 * with one server cut off for 8 minutes, every Kubernetes request of the
 * platform-api replica on a healthy server hung for undici's default 300 s and
 * failed, for the whole cut; no scheduler could read the cluster until the
 * link came back.
 *
 * Two things change that, both on every dispatcher made here:
 *
 * - **A deadline per request.** Response headers within
 *   `K8S_REQUEST_TIMEOUT_SECONDS` (default 65: past the apiserver's own 60 s
 *   limit for an ordinary request, so a request it is still working on ends
 *   with its answer, not ours), and no longer gap than that inside the body.
 *   Streams — watches, followed logs — keep undici's own timeouts.
 * - **A liveness check of the connection.** A request still without response
 *   headers after 15 s, or one that misses its deadline, has its dispatcher
 *   asked for `/livez/ping`. Any HTTP answer — a 401 where anonymous requests
 *   are refused is one — shows the connection carries traffic, and nothing is
 *   touched: a slow request is not a dead connection. No answer within 10 s
 *   retires the dispatcher: it leaves the pool, so the next request opens a new
 *   connection (and kube-proxy picks a server again), and it is destroyed,
 *   failing at once whatever was waiting on it — watches included, which then
 *   resume on the new connection. client-go does the same with HTTP/2 pings.
 *
 * A dead connection is replaced about 25 s after the first request stalls on
 * it, instead of the 15 minutes TCP takes to give up on it.
 *
 * `createDispatcher` is not part of the published typings (it is `private`),
 * so this is a patch of a library internal. It is guarded both ways: if a
 * future version renames it, `installK8sConnectionPool` reports `false` and
 * changes nothing (requests still work, just unpooled and without deadlines),
 * and `k8s-connection-pool.test.ts` fails loudly against the installed
 * version. A cluster reached with no TLS settings at all gets no dispatcher
 * from the library (it uses undici's global one), so it gets no deadline.
 */
import { createHash } from 'node:crypto';
import * as k8s from '@kubernetes/client-node';

/** Beyond this many distinct endpoints, stop caching rather than grow. */
const MAX_POOLED_DISPATCHERS = 32;

/**
 * Default deadline for one Kubernetes API request: response headers, and each
 * gap in the body of a request that is not a stream. The apiserver ends an
 * ordinary request itself at 60 s (`--request-timeout`); past that, the
 * answer is not coming.
 */
export const K8S_REQUEST_TIMEOUT_MS = 65_000;
const MIN_REQUEST_TIMEOUT_SECONDS = 5;
/** undici's own default; a longer deadline would change nothing. */
const MAX_REQUEST_TIMEOUT_SECONDS = 300;

/** A request this long without response headers has its connection checked. */
export const STALL_CHECK_MS = 15_000;
/** How long the check waits for the apiserver to answer. */
export const LIVENESS_TIMEOUT_MS = 10_000;
/** Answered by every apiserver without touching etcd or a webhook. */
const LIVENESS_PATH = '/livez/ping';

/**
 * `K8S_REQUEST_TIMEOUT_SECONDS` in ms: whole seconds, 5–300. Anything else is
 * null (not set, or not usable). Pure.
 */
export function parseRequestTimeoutSeconds(raw: string | undefined): number | null {
  const value = raw?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const seconds = Number(value);
  return seconds >= MIN_REQUEST_TIMEOUT_SECONDS && seconds <= MAX_REQUEST_TIMEOUT_SECONDS
    ? seconds * 1000
    : null;
}

/** The deadline in force: the env override when valid, else K8S_REQUEST_TIMEOUT_MS. Pure. */
export function k8sRequestTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  return parseRequestTimeoutSeconds(env.K8S_REQUEST_TIMEOUT_SECONDS) ?? K8S_REQUEST_TIMEOUT_MS;
}

/**
 * Requests that stay open as long as the caller wants: watches, followed logs,
 * proxied and streaming subresources. They keep undici's own timeouts (300 s),
 * as before: a followed log of a quiet container sends no headers until its
 * first line, and a quiet watch sends nothing for minutes — neither is a dead
 * connection. The liveness check still covers them. Pure.
 */
export function isStreamingRequest(path: string | undefined): boolean {
  if (!path) return false;
  const q = path.indexOf('?');
  const pathname = q === -1 ? path : path.slice(0, q);
  const params = new URLSearchParams(q === -1 ? '' : path.slice(q + 1));
  for (const name of ['watch', 'follow']) {
    const v = params.get(name);
    if (v !== null && v !== 'false' && v !== '0') return true;
  }
  // The legacy /watch/ prefix, and the streaming subresources of a pod,
  // service or node — matched by position, so a namespace that happens to be
  // called "watch" or "proxy" is not mistaken for one.
  return /^\/(api\/v1|apis\/[^/]+\/[^/]+)\/watch\//.test(pathname)
    || /\/(pods|services|nodes)\/[^/]+\/(proxy|exec|attach|portforward)(\/|$)/.test(pathname);
}

interface DispatchOptions {
  readonly origin?: string | URL;
  readonly path?: string;
  readonly headersTimeout?: number | null;
  readonly bodyTimeout?: number | null;
}
type Dispatch = (opts: DispatchOptions, handler: object) => boolean;

function errorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

type HandlerHooks = Partial<Record<
  'onRequestUpgrade' | 'onResponseStart' | 'onResponseEnd' | 'onResponseError',
  (...args: unknown[]) => void
>>;

/**
 * The same handler, with `hooks` told first. A Proxy rather than a wrapper
 * object so every method — and the absence of one — reaches undici exactly as
 * fetch built it.
 */
function observeHandler<T extends object>(handler: T, hooks: HandlerHooks): T {
  return new Proxy(handler, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      const hook = typeof key === 'string' ? hooks[key as keyof HandlerHooks] : undefined;
      if (!hook) return value.bind(target);
      return (...args: unknown[]): unknown => {
        try { hook(...args); } catch { /* bookkeeping must never break the request */ }
        return value.apply(target, args);
      };
    },
  });
}

/** Why a connection is being checked. */
export type Suspicion = 'stalled' | 'timed out';

export interface DeadlineOptions {
  readonly timeoutMs: number;
  readonly stallMs: number;
}

/**
 * An undici interceptor that gives each request that is not a stream the
 * deadlines above, and calls `onSuspect` with its origin when any request has
 * had no response headers for `stallMs`, or when one misses a deadline. A
 * deadline a caller set itself wins.
 */
export function requestDeadlines(
  opts: DeadlineOptions,
  onSuspect: (origin: string | undefined, why: Suspicion) => void,
): (dispatch: Dispatch) => Dispatch {
  return (dispatch) => (req, handler) => {
    const origin = req.origin === undefined ? undefined : String(req.origin);
    const streaming = isStreamingRequest(req.path);
    let stall: NodeJS.Timeout | undefined = setTimeout(() => {
      stall = undefined;
      onSuspect(origin, 'stalled');
    }, opts.stallMs);
    stall.unref();
    const answered = (): void => {
      if (stall) clearTimeout(stall);
      stall = undefined;
    };
    const observed = observeHandler(handler, {
      onRequestUpgrade: answered,
      onResponseStart: answered,
      onResponseEnd: answered,
      onResponseError: (_controller, err) => {
        answered();
        const code = errorCode(err);
        if (code === 'UND_ERR_HEADERS_TIMEOUT' || code === 'UND_ERR_BODY_TIMEOUT') {
          onSuspect(origin, 'timed out');
        }
      },
    });
    const deadlines = streaming ? {} : {
      headersTimeout: req.headersTimeout ?? opts.timeoutMs,
      bodyTimeout: req.bodyTimeout ?? opts.timeoutMs,
    };
    try {
      return dispatch({ ...req, ...deadlines }, observed);
    } catch (err) {
      answered();
      throw err;
    }
  };
}

interface ClusterLike {
  readonly server?: string;
  readonly proxyUrl?: string;
  readonly skipTLSVerify?: boolean;
}

type AgentOptionsLike = Record<string, unknown>;
type CreateDispatcher = (cluster: ClusterLike | null, agentOptions: AgentOptionsLike) => unknown;

/** The part of an undici dispatcher this module uses. */
interface RawDispatcher {
  compose(...interceptors: unknown[]): unknown;
  destroy(): Promise<void>;
  request(opts: {
    origin: string;
    path: string;
    method: 'GET';
    headersTimeout: number;
    bodyTimeout: number;
    signal: AbortSignal;
  }): Promise<{ body: { dump(): Promise<void> } }>;
}

function isRawDispatcher(d: unknown): d is RawDispatcher {
  const c = d as Partial<RawDispatcher> | null;
  return typeof c?.compose === 'function' && typeof c.destroy === 'function' && typeof c.request === 'function';
}

/**
 * Whether the connection behind `raw` still carries an answer from `origin`.
 * Any status counts. Sent on the raw dispatcher, so the check itself has no
 * stall timer and cannot set off another check. The signal bounds it even
 * where undici's own timeouts do not start: a request queued behind a full
 * HTTP/2 stream limit has none until it is sent.
 */
async function answers(raw: RawDispatcher, origin: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await raw.request({
      origin, path: LIVENESS_PATH, method: 'GET',
      headersTimeout: timeoutMs, bodyTimeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs),
    });
    await res.body.dump().catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

function originOf(server: string | undefined): string | undefined {
  if (!server) return undefined;
  try { return new URL(server).origin; } catch { return undefined; }
}

function digest(value: unknown): string {
  if (value === undefined || value === null) return '-';
  const h = createHash('sha256');
  const feed = (v: unknown): void => {
    if (Buffer.isBuffer(v)) h.update(v);
    else if (Array.isArray(v)) v.forEach(feed);
    else h.update(String(v));
    h.update('\0');
  };
  feed(value);
  return h.digest('hex').slice(0, 16);
}

/**
 * The transport identity of a request: everything that decides which socket
 * may carry it. Two requests with equal keys can share a connection.
 */
export function dispatcherKey(cluster: ClusterLike | null, agentOptions: AgentOptionsLike): string {
  return [
    cluster?.server ?? '-',
    cluster?.proxyUrl ?? '-',
    cluster?.skipTLSVerify ? 'insecure' : 'verify',
    String(agentOptions.rejectUnauthorized ?? '-'),
    String(agentOptions.servername ?? '-'),
    digest(agentOptions.ca),
    digest(agentOptions.cert),
    digest(agentOptions.key),
    digest(agentOptions.pfx),
    digest(agentOptions.passphrase),
  ].join('|');
}

export interface DispatcherPoolOptions {
  readonly timeoutMs: number;
  readonly log: { warn: (msg: string) => void };
  readonly stallMs?: number;
  readonly livenessTimeoutMs?: number;
  readonly maxSize?: number;
}

export interface DispatcherPool {
  /** `createDispatcher`, pooled, with deadlines and the liveness check. */
  wrap(original: CreateDispatcher): CreateDispatcher;
  size(): number;
}

/** The pool behind `installK8sConnectionPool`; separate so tests can own one. */
export function createDispatcherPool(opts: DispatcherPoolOptions): DispatcherPool {
  const pool = new Map<string, unknown>();
  const maxSize = opts.maxSize ?? MAX_POOLED_DISPATCHERS;
  const stallMs = opts.stallMs ?? STALL_CHECK_MS;
  const livenessTimeoutMs = opts.livenessTimeoutMs ?? LIVENESS_TIMEOUT_MS;

  /**
   * One dispatcher's lifecycle: at most one check at a time, retired once.
   * `server` stands in for a request that carries no origin (fetch always sets one).
   */
  const watchOver = (key: string, raw: RawDispatcher, server: string | undefined) => {
    let pooled: unknown = raw;
    let checking = false;
    let retired = false;

    const check = async (requestOrigin: string | undefined, why: Suspicion): Promise<void> => {
      const origin = requestOrigin ?? originOf(server);
      if (checking || retired || !origin) return;
      checking = true;
      const alive = await answers(raw, origin, livenessTimeoutMs);
      checking = false;
      if (alive || retired) return;
      retired = true;
      if (pool.get(key) === pooled) pool.delete(key);
      const what = why === 'stalled' ? `had no answer after ${stallMs / 1000} s` : 'timed out';
      opts.log.warn(
        `[k8s-connection-pool] ${origin}: a request ${what} and ${LIVENESS_PATH} none within ` +
          `${livenessTimeoutMs / 1000} s — dropped the connection; requests waiting on it fail now, ` +
          'the next one opens a new connection',
      );
      raw.destroy().catch(() => undefined);
    };

    pooled = raw.compose(requestDeadlines(
      { timeoutMs: opts.timeoutMs, stallMs },
      (origin, why) => { void check(origin, why); },
    ));
    return pooled;
  };

  return {
    wrap(original) {
      return function pooledCreateDispatcher(this: unknown, cluster, agentOptions) {
        const key = dispatcherKey(cluster, agentOptions ?? {});
        const hit = pool.get(key);
        if (hit !== undefined) return hit;
        const raw: unknown = original.call(this, cluster, agentOptions);
        if (!isRawDispatcher(raw)) return raw;
        const pooled = watchOver(key, raw, cluster?.server);
        if (pool.size < maxSize) pool.set(key, pooled);
        return pooled;
      };
    },
    size: () => pool.size,
  };
}

let defaultPool: DispatcherPool | null = null;

/**
 * Wrap `KubeConfig.prototype.createDispatcher` with a process-wide pool whose
 * dispatchers carry the request deadline and the liveness check. Idempotent.
 * Returns true when active.
 */
export function installK8sConnectionPool(
  log: { warn: (msg: string) => void } = console,
): boolean {
  if (defaultPool) return true;
  const proto = k8s.KubeConfig.prototype as unknown as { createDispatcher?: CreateDispatcher };
  const original = proto.createDispatcher;
  if (typeof original !== 'function') {
    log.warn('[k8s-connection-pool] KubeConfig.createDispatcher not found — Kubernetes API requests stay unpooled');
    return false;
  }
  const raw = process.env.K8S_REQUEST_TIMEOUT_SECONDS;
  if (raw !== undefined && raw.trim() !== '' && parseRequestTimeoutSeconds(raw) === null) {
    log.warn(
      `[k8s-connection-pool] K8S_REQUEST_TIMEOUT_SECONDS=${JSON.stringify(raw)} is not whole seconds ` +
        `${MIN_REQUEST_TIMEOUT_SECONDS}-${MAX_REQUEST_TIMEOUT_SECONDS} — using ${K8S_REQUEST_TIMEOUT_MS / 1000} s`,
    );
  }
  defaultPool = createDispatcherPool({ timeoutMs: k8sRequestTimeoutMs(), log });
  proto.createDispatcher = defaultPool.wrap(original);
  return true;
}

/** Number of pooled dispatchers. For tests and diagnostics. */
export function pooledDispatcherCount(): number {
  return defaultPool?.size() ?? 0;
}
