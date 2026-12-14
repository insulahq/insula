import * as k8s from '@kubernetes/client-node';
import { ensureFileManagerRunning, getFileManagerStatus, stopFileManager as deleteFileManager } from './k8s-lifecycle.js';
import { isIPv6 } from 'node:net';
import { ApiError } from '../../shared/errors.js';
import { isNotFound } from '../../shared/k8s-errors.js';
import { CONNECT_TIMEOUT_CODE, limitConnectTime } from './connect-limit.js';
import { getFileManagerImage } from './image.js';
import { deriveFmSecret } from './internal-secret.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { FileManagerStatus } from '@insula/api-contracts';

const FM_SERVICE = 'file-manager';
const FM_PORT = 8111;
const STARTUP_TIMEOUT_MS = 30_000;
// Phase 3: tightened poll cadence — only relevant on cold start.
// Once FM is ready, the cache below short-circuits the poll loop.
const POLL_INTERVAL_MS = 250;

// Phase 1: in-memory ready cache. Populated on every confirmed-ready
// observation, with the address the file manager answered at, and expired
// after READY_CACHE_TTL_MS. Hot-path callers skip the Kubernetes API
// entirely on a cache hit, going straight to the proxy. On a cache miss (or
// after a request returns 5xx or cannot connect), we re-do the full check.
const READY_CACHE_TTL_MS = 10_000;

interface ReadyMark {
  readonly at: number;
  /** In-cluster, the Service address it answered at; null out of cluster. */
  readonly url: string | null;
}
const readyCache = new Map<string, ReadyMark>();

function cacheReady(namespace: string, url: string | null): void {
  readyCache.set(namespace, { at: Date.now(), url });
}

function recentlySeenReady(namespace: string): ReadyMark | null {
  const mark = readyCache.get(namespace);
  if (!mark) return null;
  if (Date.now() - mark.at > READY_CACHE_TTL_MS) {
    readyCache.delete(namespace);
    return null;
  }
  return mark;
}

function invalidateReady(namespace: string): void {
  readyCache.delete(namespace);
}

/**
 * A file manager that could not be reached, in a way that makes sending the
 * request again safe: nothing listened behind the Service (stopped,
 * idle-scaled or restarting), the Service name or address no longer
 * resolved, or a read met a kept-alive socket the pod had closed as it went.
 * A caller that still holds the request can start the file manager and send
 * it again.
 *
 * A 503 the error handler renders as is: the file manager is coming back,
 * and retrying is the right thing for the tenant to do.
 */
export class FileManagerUnreachableError extends ApiError {
  readonly causeCode: string;

  constructor(causeCode: string) {
    super(
      'FILE_MANAGER_UNAVAILABLE',
      'The file manager could not be reached. It is starting again; retry in a moment.',
      503,
    );
    this.name = 'FileManagerUnreachableError';
    this.causeCode = causeCode;
  }
}

/** The name lookup failed: it comes before anything is sent. */
const LOOKUP_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'EAI_AGAIN']);
/** The connection was refused or could not be made. These prove nothing was
 *  sent only when connect() reports them: the same codes on an open socket (a
 *  route lost mid-request) can follow a request that had arrived. ETIMEDOUT
 *  from connect() is the kernel giving up on the handshake (limitConnectTime
 *  normally ends it first). */
const CONNECT_CODES: ReadonlySet<string> = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']);
/** A reused keep-alive socket the far end had already closed (Node's
 *  documented retry case, `request.reusedSocket`). The same codes also come
 *  from a file manager killed while it worked on the request, on a fresh
 *  socket or a reused one, so they only count for a read, which is safe to
 *  send twice. */
const STALE_SOCKET_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'EPIPE']);
const SAFE_TO_REPEAT: ReadonlySet<string> = new Set(['GET', 'HEAD']);

/**
 * The FileManagerUnreachableError for a request error that makes sending
 * the request again safe, else null: nothing answered (the request was never
 * delivered), or a read met a closed keep-alive socket. `responded`: whether
 * any answer had arrived on the request.
 */
export function undeliveredFileManagerError(
  err: Error & { code?: string; syscall?: string },
  req: { readonly reusedSocket: boolean; readonly method: string },
  responded: boolean,
): FileManagerUnreachableError | null {
  const code = err.code ?? '';
  if (responded) return null;
  const neverSent = code === CONNECT_TIMEOUT_CODE
    || LOOKUP_CODES.has(code)
    || (err.syscall === 'connect' && CONNECT_CODES.has(code));
  const staleSocketRead = req.reusedSocket && SAFE_TO_REPEAT.has(req.method.toUpperCase()) && STALE_SOCKET_CODES.has(code);
  if (neverSent || staleSocketRead) {
    return new FileManagerUnreachableError(code);
  }
  return null;
}

/**
 * The 'error' listener for every direct request to a file manager. Any
 * connection failure drops the namespace's ready mark, so the next request
 * checks again instead of trusting the 10 s cache; one that proves the
 * request was never delivered is turned into a FileManagerUnreachableError.
 */
function onDirectRequestError(
  namespace: string,
  req: import('node:http').ClientRequest,
  responded: () => boolean,
  reject: (err: Error) => void,
): (err: Error & { code?: string }) => void {
  return (err) => {
    invalidateReady(namespace);
    reject(undeliveredFileManagerError(err, req, responded()) ?? err);
  };
}

/**
 * Test-only: clear the entire ready cache. Used by service.test.ts
 * to keep test cases independent — cache is module-level so a prior
 * test's success would otherwise short-circuit subsequent tests'
 * readiness checks.
 */
export function __resetFileManagerReadyCacheForTests(): void {
  readyCache.clear();
}

// Phase 4: persistent HTTPS Agent for direct ClusterIP and apiserver-
// proxy connections. keepAlive avoids TLS handshake on every request;
// `maxSockets` is per-host so platform-api scales with FM count.
let _httpsAgent: import('node:https').Agent | null = null;
async function getHttpsAgent(): Promise<import('node:https').Agent> {
  if (!_httpsAgent) {
    // Use namespace import — `default` is incomplete under some test
    // module-mock setups (the .Agent constructor lives on the named
    // export tree, not on the synthesized default).
    const https = await import('node:https');
    _httpsAgent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 32,
      maxFreeSockets: 8,
      rejectUnauthorized: false, // mirrors per-request setting
    });
  }
  return _httpsAgent;
}

let _httpAgent: import('node:http').Agent | null = null;
async function getHttpAgent(): Promise<import('node:http').Agent> {
  if (!_httpAgent) {
    const http = await import('node:http');
    _httpAgent = new http.Agent({
      keepAlive: true,
      keepAliveMsecs: 15_000,
      maxSockets: 32,
      maxFreeSockets: 8,
    });
  }
  return _httpAgent;
}

/**
 * Phase 2: Direct ClusterIP path. When platform-api runs in-cluster
 * (the normal case), requests go straight to the file manager's Service
 * ClusterIP, bypassing the apiserver proxy, which adds 0.5-1.5 s per
 * request because every byte routes through the apiserver TLS proxy +
 * service VIP + node kubelet. Out of cluster (local dev with a kubeconfig)
 * there is no direct address and requests take the apiserver proxy.
 */
function inCluster(): boolean {
  return Boolean(process.env.KUBERNETES_SERVICE_HOST);
}

function serviceDnsUrl(namespace: string): string {
  return `http://${FM_SERVICE}.${namespace}.svc.cluster.local:${FM_PORT}`;
}

/** A URL's host as http.request wants it: an IPv6 address without the
 *  brackets URL keeps around it (with them the lookup fails, ENOTFOUND). */
function connectHost(u: URL): string {
  return u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;
}

/**
 * In-cluster, the address of the file manager's Service as the Kubernetes
 * API has it now, `http://<ClusterIP>:8111`; null when there is no Service,
 * and out of cluster.
 *
 * Not the Service's DNS name. The cluster DNS caches its answers (30 s with
 * the k3s defaults), so for half a minute after a stop or a restart the name
 * can still resolve to the deleted Service's address, which nothing answers
 * or rejects (a connect that waited two minutes, measured on lab staging),
 * or not resolve at all (a cached NXDOMAIN) while the new Service is up.
 * The API's answer is current. It is read on a ready-cache miss, never per
 * request; the name stays the fallback when the API cannot be read. A cached
 * address can outlive its Service by up to READY_CACHE_TTL_MS, and the cluster
 * could give it to another Service in that time, as a cached DNS answer could:
 * every file-manager route but /health requires the namespace's own secret
 * (X-Platform-Internal), so another tenant's file manager refuses the request.
 */
async function readServiceUrl(k8sTenants: K8sClients, namespace: string): Promise<string | null> {
  if (!inCluster()) return null;
  try {
    const svc = await k8sTenants.core.readNamespacedService({ name: FM_SERVICE, namespace });
    const ip = svc.spec?.clusterIP;
    if (!ip || ip === 'None') return serviceDnsUrl(namespace);
    return `http://${isIPv6(ip) ? `[${ip}]` : ip}:${FM_PORT}`;
  } catch (err: unknown) {
    if (isNotFound(err)) return null;
    console.warn(`[file-manager] ${namespace}: could not read the Service (${err instanceof Error ? err.message : String(err)}); using its DNS name`);
    return serviceDnsUrl(namespace);
  }
}

/**
 * Probe-first ready helper for streaming routes (upload-raw, download,
 * fetch-url, clone-site). Mirrors the hot-path logic in
 * fileManagerRequest so streaming paths get the same sub-second cold
 * start: cache hit → 0 K8s calls, FM-healthy probe → 1 HTTP /health
 * call (~10 ms), only fall through to ensureFileManagerRunning +
 * waitForReady when FM is genuinely down.
 *
 * Before this helper, streaming routes called ensureFileManagerRunning
 * + getFileManagerStatus unconditionally on every request. That cost
 * 2-4 K8s round-trips (~3-7 s cold) and the browser's <img> spinner /
 * download UI showed nothing during the delay, looking hung even when
 * the underlying transfer would have been fast.
 */
export async function ensureFileManagerReady(
  k8sTenants: K8sClients,
  namespace: string,
  image: string,
  options: { readonly skipCache?: boolean } = {},
): Promise<{ directUrl: string | null }> {
  const mark = recentlySeenReady(namespace);
  if (mark && !options.skipCache) return { directUrl: mark.url };
  // skipCache still asks the file manager itself, first at the address this
  // replica last saw it answer at: no Kubernetes API read per upload chunk.
  if (mark?.url && await probeFmHealth(mark.url)) {
    cacheReady(namespace, mark.url);
    return { directUrl: mark.url };
  }
  const url = await readServiceUrl(k8sTenants, namespace);
  if (url && await probeFmHealth(url)) {
    cacheReady(namespace, url);
    return { directUrl: url };
  }
  return { directUrl: await startFileManagerAndWait(k8sTenants, namespace, image) };
}

/** How long a file manager the API reports Ready may take to answer on
 *  its Service: endpoints and kube-proxy rules trail the pod's Ready
 *  condition. */
const SERVICE_ANSWER_WAIT_MS = 5_000;

/**
 * The cold path: scale the file manager up, wait for its pod to be Ready
 * and, in-cluster, read its Service's address and wait for it to answer
 * there; then mark it ready at that address and return it (null out of
 * cluster).
 *
 * Without the Service wait the first request after a start could still
 * meet the old state, a refused connection, and fail although the pod was
 * up. The address is read after the start because a start may have created
 * the Service anew, at a new address.
 */
async function startFileManagerAndWait(
  k8sTenants: K8sClients,
  namespace: string,
  image: string,
): Promise<string | null> {
  await ensureFileManagerRunning(k8sTenants, namespace, image, 1);
  const status = await waitForReady(k8sTenants, namespace);
  if (!status.ready) {
    throw new Error(`File manager not ready: ${status.message}`);
  }
  const url = inCluster() ? (await readServiceUrl(k8sTenants, namespace)) ?? serviceDnsUrl(namespace) : null;
  if (url) {
    const deadline = Date.now() + SERVICE_ANSWER_WAIT_MS;
    while (!(await probeFmHealth(url, 1000)) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
    }
  }
  cacheReady(namespace, url);
  return url;
}

/**
 * Run a streaming request against a ready file manager, and send it once
 * more if the file manager turned out to be gone.
 *
 * The ready cache answers for 10 s without asking the file manager, and a
 * file manager can go in that time (stopped by an admin, idle-scaled by
 * another replica, OOM-restarted). `run` then fails with
 * FileManagerUnreachableError, which proves nothing was delivered: the file
 * manager is started and `run` called a second time.
 *
 * `run` must be replayable: no request body it consumes, and nothing written
 * to the tenant before the file manager answered. An upload is neither;
 * it calls ensureFileManagerReady with skipCache instead.
 */
export async function withReadyFileManager<T>(
  k8sTenants: K8sClients,
  namespace: string,
  image: string,
  run: (directUrl: string | null) => Promise<T>,
): Promise<T> {
  const { directUrl } = await ensureFileManagerReady(k8sTenants, namespace, image);
  try {
    return await run(directUrl);
  } catch (err) {
    if (!(err instanceof FileManagerUnreachableError)) throw err;
    console.warn(`[file-manager] ${namespace}: not reachable (${err.causeCode}); starting it and sending the request again`);
    return run(await startFileManagerAndWait(k8sTenants, namespace, image));
  }
}

/**
 * Delete the file manager, and forget that this replica saw it ready.
 * Without the second half, this replica's next requests in the following
 * 10 s skip the start and go to a Service that no longer exists.
 */
export async function stopFileManager(k8sTenants: K8sClients, namespace: string): Promise<void> {
  invalidateReady(namespace);
  try {
    await deleteFileManager(k8sTenants, namespace);
  } finally {
    invalidateReady(namespace);
  }
}

/**
 * Phase 5: probe-first fast cold-path.
 *
 * The Phase-1 ready cache is per-process, so with N platform-api
 * replicas only ~1 in N requests hits a hot cache. The other replicas
 * paid the full ensureFileManagerRunning + waitForReady cost
 * (~1.5–3s) on every "cold" call even though FM was actually healthy.
 *
 * This probe asks FM directly via the cluster DNS path: if /health
 * answers within ~1.5s, FM is alive and we can populate the cache and
 * skip the expensive K8s API reconciliation entirely. If the probe
 * fails (FM scaled to 0 by idle-cleanup, evicted, or never created)
 * we fall back to the full ensure + wait path.
 */
async function probeFmHealth(directUrl: string, timeoutMs = 1500): Promise<boolean> {
  const { default: http } = await import('node:http');
  const agent = await getHttpAgent();
  return new Promise<boolean>((resolve) => {
    const u = new URL(directUrl + '/health');
    const req = http.request({
      hostname: connectHost(u),
      port: u.port || 80,
      path: u.pathname,
      method: 'GET',
      agent,
      timeout: timeoutMs,
    }, (res) => {
      // Drain so the keep-alive socket can be reused.
      res.resume();
      resolve((res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}

/**
 * Create a KubeConfig object from file path for making raw HTTP requests.
 */
function loadKubeConfig(kubeconfigPath?: string): k8s.KubeConfig {
  const kc = new k8s.KubeConfig();
  if (kubeconfigPath) {
    kc.loadFromFile(kubeconfigPath);
  } else {
    kc.loadFromCluster();
  }
  return kc;
}

// Module-level cached KubeConfig. Loading from disk + parsing is the
// expensive part (~30-50ms) — cache the parsed KubeConfig and the
// cluster/CA material. **Do NOT cache the bearer token**: in-cluster
// projected SA tokens rotate every ~1h (default expirationSeconds=3607)
// and the kubelet rewrites the file in place. We re-read the token via
// kc.getCurrentUser() on every call — that pulls from the in-memory
// KubeConfig.users[] which loadFromCluster repopulates from
// /var/run/secrets/.../token — but K8s SDK only re-reads on
// loadFromCluster(). To get fresh tokens we instead drop+rebuild the
// CachedKubeContext if it's older than CACHE_TTL_MS.
const KUBECONTEXT_TTL_MS = 5 * 60_000; // 5 min

interface CachedKubeContext {
  kc: k8s.KubeConfig;
  cluster: ReturnType<k8s.KubeConfig['getCurrentCluster']>;
  httpsOpts: { ca?: string; cert?: string; key?: string; headers?: Record<string, string> };
  loadedAt: number;
}
const _kubeContextByPath = new Map<string, CachedKubeContext>();

async function getKubeContext(kubeconfigPath: string | undefined): Promise<CachedKubeContext> {
  const key = kubeconfigPath ?? '__incluster__';
  const cached = _kubeContextByPath.get(key);
  if (cached && Date.now() - cached.loadedAt < KUBECONTEXT_TTL_MS) return cached;
  const kc = loadKubeConfig(kubeconfigPath);
  const cluster = kc.getCurrentCluster();
  const httpsOpts = {} as CachedKubeContext['httpsOpts'];
  await kc.applyToHTTPSOptions(httpsOpts);
  const ctx: CachedKubeContext = {
    kc,
    cluster,
    httpsOpts,
    loadedAt: Date.now(),
  };
  _kubeContextByPath.set(key, ctx);
  return ctx;
}

/** Pull a fresh bearer token from the cached KubeConfig. Reads from
 *  the SDK's parsed users[] table, which `loadFromCluster()` populated
 *  from disk. We rebuild the whole context every KUBECONTEXT_TTL_MS so
 *  the disk read happens before SA token rotation expires the old one. */
function getBearerTokenFromContext(ctx: CachedKubeContext): string | undefined {
  return ctx.kc.getCurrentUser()?.token;
}

/** Test-only: clear the kube-context cache so tests don't share state. */
export function __resetKubeContextCacheForTests(): void {
  _kubeContextByPath.clear();
}

/**
 * Wait for the file-manager pod to be ready.
 */
async function waitForReady(
  k8sTenants: K8sClients,
  namespace: string,
  timeoutMs = STARTUP_TIMEOUT_MS,
): Promise<FileManagerStatus> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const status = await getFileManagerStatus(k8sTenants, namespace);
    if (status.ready) return status;
    if (status.phase === 'failed') return status;
    await new Promise(r => setTimeout(r, POLL_INTERVAL_MS));
  }
  return { ready: false, phase: 'failed', message: 'Timeout waiting for file manager to start' };
}

interface ProxyResult {
  readonly status: number;
  readonly body: string;
  readonly bodyBuffer: Buffer;
  readonly headers: Record<string, string>;
}

/**
 * Direct-cluster proxy. Hits the FM Service ClusterIP DNS without
 * going through the apiserver proxy. Saves 0.5-1.5s per call.
 *
 * Used when KUBERNETES_SERVICE_HOST is set (in-cluster) AND the
 * caller passed directUrl. No TLS, no tenant certs — the request
 * stays on the pod-network and Network Policies enforce isolation.
 */
/**
 * The per-tenant derived secret every file-manager request carries
 * (`X-Platform-Internal`). The sidecar's auth gate rejects any
 * request without it. Derived per-namespace (F5) so the global master never
 * lands in a tenant-namespace pod.
 *
 * Degrades symmetrically with the sidecar: when `PLATFORM_INTERNAL_SECRET` is
 * unset (only ever true in unit tests / an unusual secret-less local setup) we
 * send NO header — and the sidecar, also secret-less in that case, disables its
 * own enforcement. On any bootstrapped cluster both sides have the secret and
 * the header is required + sent.
 *
 * NOTE the `platformInternal` option on the proxy functions is now a no-op:
 * auth is ALWAYS sent when a secret exists, and the sidecar no longer exposes
 * hidden `.platform` paths to anyone (its only consumer, mail-submit, was
 * removed). The option is retained on the signatures only to avoid churning
 * callers.
 */
function internalAuthHeader(namespace: string): Record<string, string> {
  const master = process.env.PLATFORM_INTERNAL_SECRET;
  if (!master) return {};
  return { 'X-Platform-Internal': deriveFmSecret(master, namespace) };
}

/**
 * Header set for EVERY direct-ClusterIP request to the sidecar.
 *
 * The direct path is an optimisation (skips the apiserver proxy) — it is NOT
 * an auth exemption. Route it through this helper so the auth header can't be
 * forgotten: when the sidecar's gate landed, only the buffered `proxyDirect`
 * was updated and the three STREAMING direct branches (upload-raw, download,
 * fetch-url/clone-site) kept sending bare headers. The sidecar answered
 * `403 {"error":"Forbidden"}` in ~10 ms and platform-api forwarded that status
 * verbatim, so every raw upload and every download failed on any in-cluster
 * deployment while `ls`/`write`/`mkdir` (buffered path) kept working — which is
 * exactly what made it look like a large-file or chunking problem.
 *
 * Callers pass request-specific extras (Content-Type, Content-Length, …); the
 * auth header is applied first so an extras key can never shadow it by accident.
 * Guarded by scripts/ci-file-manager-auth-check.sh.
 */
function directHeaders(namespace: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...internalAuthHeader(namespace), ...extra };
}

async function proxyDirect(
  baseUrl: string,
  pathAndQuery: string,
  options: {
    method?: string;
    body?: string | Buffer;
    contentType?: string;
    platformInternal?: boolean;
  },
  namespace: string,
): Promise<ProxyResult> {
  const headers: Record<string, string> = directHeaders(namespace);
  if (options.contentType) headers['Content-Type'] = options.contentType;
  if (options.body) {
    const bodyLen = Buffer.isBuffer(options.body) ? options.body.length : Buffer.byteLength(options.body);
    headers['Content-Length'] = String(bodyLen);
  }

  const { default: http } = await import('node:http');
  const agent = await getHttpAgent();

  return new Promise((resolve, reject) => {
    let responded = false;
    const fullUrl = new URL(baseUrl + pathAndQuery);
    const req = http.request({
      hostname: connectHost(fullUrl),
      port: fullUrl.port || 80,
      path: fullUrl.pathname + fullUrl.search,
      method: options.method ?? 'GET',
      headers,
      agent,
    }, (res) => {
      responded = true;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyBuffer = Buffer.concat(chunks);
        const responseHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') responseHeaders[k] = v;
        }
        resolve({
          status: res.statusCode ?? 500,
          body: bodyBuffer.toString('utf-8'),
          bodyBuffer,
          headers: responseHeaders,
        });
      });
    });
    limitConnectTime(req);
    req.on('error', onDirectRequestError(namespace, req, () => responded, reject));
    if (options.body) {
      const buf = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
      req.end(buf);
    } else {
      req.end();
    }
  });
}

/**
 * Proxy a request to the file-manager sidecar via the K8s API server.
 * Uses the service proxy: /api/v1/namespaces/{ns}/services/{svc}:{port}/proxy/{path}
 * Auth is handled via kubeconfig (tenant certs or token).
 *
 * Returns both body (string) and bodyBuffer (Buffer) so callers can choose.
 * Binary endpoints (download) should use bodyBuffer to avoid UTF-8 corruption.
 */
export async function proxyToFileManager(
  kubeconfigPath: string | undefined,
  namespace: string,
  sidecarPath: string,
  options: {
    method?: string;
    body?: string | Buffer;
    contentType?: string;
    query?: Record<string, string>;
    // Phase 3 T5.1: set to true when the platform backend needs to
    // read/write paths hidden from the customer file manager (e.g.
    // .platform/sendmail-auth). The sidecar gates hidden paths
    // behind the `X-Platform-Internal: 1` header.
    platformInternal?: boolean;
    // Phase 2: when set, hit the FM Service ClusterIP directly.
    // Bypasses the apiserver proxy (saves 0.5-1.5s per call). Caller
    // populates this from readServiceUrl().
    directUrl?: string;
  } = {},
): Promise<ProxyResult> {
  const queryStr = options.query
    ? '?' + new URLSearchParams(options.query).toString()
    : '';

  // Phase 2: fast direct path via ClusterIP DNS — no apiserver proxy.
  if (options.directUrl) {
    return proxyDirect(options.directUrl, sidecarPath + queryStr, options, namespace);
  }

  // Slow path: kubeconfig + apiserver service-proxy. Used when
  // platform-api runs out-of-cluster (local dev) or when the
  // ClusterIP isn't reachable.
  const ctx = await getKubeContext(kubeconfigPath);
  const cluster = ctx.cluster;
  if (!cluster) throw new Error('No active cluster in kubeconfig');

  const proxyPath = `/api/v1/namespaces/${namespace}/services/${FM_SERVICE}:${FM_PORT}/proxy${sidecarPath}${queryStr}`;
  const httpsOpts = ctx.httpsOpts;

  const headers: Record<string, string> = { ...(httpsOpts.headers ?? {}), ...internalAuthHeader(namespace) };
  if (options.contentType) headers['Content-Type'] = options.contentType;

  // Set Content-Length for bodies to avoid chunked encoding issues
  if (options.body) {
    const bodyLen = Buffer.isBuffer(options.body) ? options.body.length : Buffer.byteLength(options.body);
    headers['Content-Length'] = String(bodyLen);
  }

  // Apply auth headers (token-based auth)
  const _tok = getBearerTokenFromContext(ctx); if (_tok) headers["Authorization"] = `Bearer ${_tok}`;

  const { default: https } = await import('node:https');
  const agent = await getHttpsAgent();

  return new Promise((resolve, reject) => {
    const fullUrl = new URL(`${cluster.server}${proxyPath}`);
    const req = https.request({
      hostname: connectHost(fullUrl),
      port: fullUrl.port || 443,
      path: fullUrl.pathname + fullUrl.search,
      method: options.method ?? 'GET',
      headers,
      ca: httpsOpts.ca,
      cert: httpsOpts.cert,
      key: httpsOpts.key,
      rejectUnauthorized: false, // k3s self-signed
      agent,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyBuffer = Buffer.concat(chunks);
        const responseHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') responseHeaders[k] = v;
        }
        resolve({
          status: res.statusCode ?? 500,
          body: bodyBuffer.toString('utf-8'),
          bodyBuffer,
          headers: responseHeaders,
        });
      });
    });

    req.on('error', reject);

    if (options.body) {
      // Write in chunks for large bodies to avoid backpressure
      const buf = Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body);
      const CHUNK_SIZE = 64 * 1024; // 64KB chunks
      let offset = 0;
      const writeChunk = () => {
        while (offset < buf.length) {
          const end = Math.min(offset + CHUNK_SIZE, buf.length);
          const ok = req.write(buf.subarray(offset, end));
          offset = end;
          if (!ok) {
            // Backpressure — wait for drain event
            req.once('drain', writeChunk);
            return;
          }
        }
        req.end();
      };
      writeChunk();
    } else {
      req.end();
    }
  });
}

/**
 * Stream a response FROM the file-manager sidecar directly to the tenant.
 * Unlike proxyToFileManager, this does NOT buffer — it pipes the K8s API
 * proxy response directly to the outgoing HTTP response for real-time progress.
 *
 * When `directUrl` is provided, hits the FM ClusterIP directly (HTTP, no
 * apiserver hop) for full streaming throughput. Otherwise falls back to
 * the apiserver service-proxy which is rate-limited for bulk data.
 */
export async function proxyToFileManagerStream(
  kubeconfigPath: string | undefined,
  namespace: string,
  sidecarPath: string,
  body: string,
  tenantRes: import('node:http').ServerResponse,
  options: { directUrl?: string } = {},
): Promise<void> {
  const writeUpstream = (res: import('node:http').IncomingMessage) => {
    const contentType = res.headers['content-type'] ?? 'application/json';
    tenantRes.writeHead(res.statusCode ?? 200, {
      'Content-Type': contentType,
      'Transfer-Encoding': 'chunked',
      'Cache-Control': 'no-cache',
    });
    res.pipe(tenantRes);
  };

  if (options.directUrl) {
    const { default: http } = await import('node:http');
    const httpAgent = await getHttpAgent();
    return new Promise((resolve, reject) => {
      let responded = false;
      const u = new URL(options.directUrl + sidecarPath);
      const req = http.request({
        hostname: connectHost(u),
        port: u.port || 80,
        path: u.pathname + u.search,
        method: 'POST',
        agent: httpAgent,
        headers: directHeaders(namespace, {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body)),
        }),
      }, (res) => {
        responded = true;
        writeUpstream(res);
        res.on('end', resolve);
        res.on('error', (err) => { try { tenantRes.end(); } catch { /* ignore */ } reject(err); });
      });
      limitConnectTime(req);
      req.on('error', onDirectRequestError(namespace, req, () => responded, reject));
      req.write(body);
      req.end();
    });
  }

  const ctx = await getKubeContext(kubeconfigPath);
  const cluster = ctx.cluster;
  if (!cluster) throw new Error('No active cluster in kubeconfig');

  const proxyPath = `/api/v1/namespaces/${namespace}/services/${FM_SERVICE}:${FM_PORT}/proxy${sidecarPath}`;
  const httpsOpts = ctx.httpsOpts;

  const headers: Record<string, string> = {
    ...(httpsOpts.headers ?? {}),
    ...internalAuthHeader(namespace),
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
  };
  const _tok = getBearerTokenFromContext(ctx); if (_tok) headers["Authorization"] = `Bearer ${_tok}`;

  const { default: https } = await import('node:https');
  const agent = await getHttpsAgent();

  return new Promise((resolve, reject) => {
    const fullUrl = new URL(`${cluster.server}${proxyPath}`);
    const req = https.request({
      hostname: connectHost(fullUrl),
      port: fullUrl.port || 443,
      path: fullUrl.pathname,
      method: 'POST',
      headers,
      ca: httpsOpts.ca,
      cert: httpsOpts.cert,
      key: httpsOpts.key,
      rejectUnauthorized: false,
      agent,
    }, (res) => {
      writeUpstream(res);
      res.on('end', resolve);
      res.on('error', (err) => { try { tenantRes.end(); } catch { /* ignore */ } reject(err); });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Stream a response FROM the file-manager sidecar (e.g. binary file
 * download) back to the tenant without buffering. Memory stays flat
 * regardless of file size — bytes go pod→platform-api→tenant in flight.
 *
 * Returns:
 *   - on 2xx: pipes the upstream body directly to tenantRes after
 *     forwarding Content-Type / Content-Length / Content-Disposition.
 *   - on non-2xx: drains a small bounded buffer (16 KiB) and throws an
 *     ApiError-shaped object with the status + body. We never stream a
 *     potentially 1 GB body to the tenant when the upstream is an error.
 */
export async function streamFromFileManager(
  kubeconfigPath: string | undefined,
  namespace: string,
  sidecarPath: string,
  tenantRes: import('node:http').ServerResponse,
  options: {
    query?: Record<string, string>;
    method?: string;
    directUrl?: string;
  } = {},
): Promise<void> {
  const queryStr = options.query
    ? '?' + new URLSearchParams(options.query).toString()
    : '';
  const method = options.method ?? 'GET';

  const passthroughHeaders = ['content-type', 'content-length', 'content-disposition', 'last-modified', 'etag'];

  const handleUpstream = (res: import('node:http').IncomingMessage, resolve: () => void, reject: (err: Error) => void) => {
    const status = res.statusCode ?? 500;
    if (status >= 200 && status < 300) {
      const out: Record<string, string> = {};
      for (const k of passthroughHeaders) {
        const v = res.headers[k];
        if (typeof v === 'string') out[k] = v;
      }
      tenantRes.writeHead(status, out);
      res.pipe(tenantRes);
      res.on('end', resolve);
      res.on('error', (err) => { try { tenantRes.end(); } catch { /* ignore */ } reject(err); });
      return;
    }
    // Non-2xx: drain bounded buffer then surface as a thrown error so
    // the route handler can map it to an ApiError envelope. Cap at
    // 16 KiB so a misbehaving upstream that returns a huge HTML error
    // page can't blow up platform-api memory.
    const chunks: Buffer[] = [];
    let total = 0;
    const CAP = 16 * 1024;
    res.on('data', (chunk: Buffer) => {
      if (total < CAP) {
        chunks.push(chunk.subarray(0, Math.min(chunk.length, CAP - total)));
        total += chunk.length;
      }
    });
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8').slice(0, CAP);
      const err: Error & { upstreamStatus?: number; upstreamBody?: string } = new Error(`File manager returned ${status}: ${text || '(empty body)'}`);
      err.upstreamStatus = status;
      err.upstreamBody = text;
      reject(err);
    });
    res.on('error', reject);
  };

  if (options.directUrl) {
    const { default: http } = await import('node:http');
    const httpAgent = await getHttpAgent();
    return new Promise((resolve, reject) => {
      let responded = false;
      const u = new URL(options.directUrl + sidecarPath + queryStr);
      const req = http.request({
        hostname: connectHost(u),
        port: u.port || 80,
        path: u.pathname + u.search,
        method,
        agent: httpAgent,
        headers: directHeaders(namespace),
      }, (res) => { responded = true; handleUpstream(res, () => resolve(), reject); });
      limitConnectTime(req);
      req.on('error', onDirectRequestError(namespace, req, () => responded, reject));
      req.end();
    });
  }

  const ctx = await getKubeContext(kubeconfigPath);
  const cluster = ctx.cluster;
  if (!cluster) throw new Error('No active cluster in kubeconfig');

  const proxyPath = `/api/v1/namespaces/${namespace}/services/${FM_SERVICE}:${FM_PORT}/proxy${sidecarPath}${queryStr}`;
  const httpsOpts = ctx.httpsOpts;
  const headers: Record<string, string> = { ...(httpsOpts.headers ?? {}), ...internalAuthHeader(namespace) };
  const _tok = getBearerTokenFromContext(ctx); if (_tok) headers["Authorization"] = `Bearer ${_tok}`;

  const { default: https } = await import('node:https');
  const agent = await getHttpsAgent();
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(`${cluster.server}${proxyPath}`);
    const req = https.request({
      hostname: connectHost(fullUrl),
      port: fullUrl.port || 443,
      path: fullUrl.pathname + fullUrl.search,
      method,
      headers,
      ca: httpsOpts.ca,
      cert: httpsOpts.cert,
      key: httpsOpts.key,
      rejectUnauthorized: false,
      agent,
    }, (res) => handleUpstream(res, () => resolve(), reject));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Stream a request body directly to the file-manager sidecar.
 * Unlike proxyToFileManager, this does NOT buffer the body — it pipes
 * the incoming stream directly to the K8s API proxy.
 * Used for unlimited-size file uploads.
 */
export async function streamToFileManager(
  kubeconfigPath: string | undefined,
  namespace: string,
  sidecarPath: string,
  incomingStream: import('node:stream').Readable,
  options: {
    contentType?: string;
    contentLength?: string;
    query?: Record<string, string>;
    /** Hit FM ClusterIP directly — bypasses apiserver-proxy bulk-data
     *  cap (~MB/s) and removes ~0.5-1.5s startup latency per upload. */
    directUrl?: string;
  } = {},
): Promise<ProxyResult> {
  const queryStr = options.query
    ? '?' + new URLSearchParams(options.query).toString()
    : '';

  const buildHeaders = (extra: Record<string, string>): Record<string, string> => {
    const h: Record<string, string> = { ...extra };
    if (options.contentType) h['Content-Type'] = options.contentType;
    if (options.contentLength) h['Content-Length'] = options.contentLength;
    if (!options.contentLength) h['Transfer-Encoding'] = 'chunked';
    return h;
  };

  // Direct ClusterIP: HTTP, no apiserver hop, full bandwidth.
  if (options.directUrl) {
    const { default: http } = await import('node:http');
    const httpAgent = await getHttpAgent();
    return new Promise((resolve, reject) => {
      let responded = false;
      const u = new URL(options.directUrl + sidecarPath + queryStr);
      const req = http.request({
        hostname: connectHost(u),
        port: u.port || 80,
        path: u.pathname + u.search,
        method: 'POST',
        agent: httpAgent,
        headers: buildHeaders(directHeaders(namespace)),
      }, (res) => {
        responded = true;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const bodyBuffer = Buffer.concat(chunks);
          const responseHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') responseHeaders[k] = v;
          }
          resolve({
            status: res.statusCode ?? 500,
            body: bodyBuffer.toString('utf-8'),
            bodyBuffer,
            headers: responseHeaders,
          });
        });
      });
      // The tenant's body is being read into this request, so it cannot be
      // sent again: an unreachable file manager is reported, not retried.
      limitConnectTime(req);
      req.on('error', onDirectRequestError(namespace, req, () => responded, reject));
      let pipeCompleted = false;
      incomingStream.pipe(req);
      req.on('finish', () => { pipeCompleted = true; });
      incomingStream.on('error', (err) => { if (!pipeCompleted) req.destroy(err); });
    });
  }

  const ctx = await getKubeContext(kubeconfigPath);
  const cluster = ctx.cluster;
  if (!cluster) throw new Error('No active cluster in kubeconfig');

  const proxyPath = `/api/v1/namespaces/${namespace}/services/${FM_SERVICE}:${FM_PORT}/proxy${sidecarPath}${queryStr}`;
  const httpsOpts = ctx.httpsOpts;
  const headers = buildHeaders({ ...(httpsOpts.headers ?? {}), ...internalAuthHeader(namespace) });
  const _tok = getBearerTokenFromContext(ctx); if (_tok) headers["Authorization"] = `Bearer ${_tok}`;

  const { default: https } = await import('node:https');
  const agent = await getHttpsAgent();

  return new Promise((resolve, reject) => {
    const fullUrl = new URL(`${cluster.server}${proxyPath}`);
    const req = https.request({
      hostname: connectHost(fullUrl),
      port: fullUrl.port || 443,
      path: fullUrl.pathname + fullUrl.search,
      method: 'POST',
      headers,
      ca: httpsOpts.ca,
      cert: httpsOpts.cert,
      key: httpsOpts.key,
      rejectUnauthorized: false,
      agent,
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        const bodyBuffer = Buffer.concat(chunks);
        const responseHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') responseHeaders[k] = v;
        }
        resolve({
          status: res.statusCode ?? 500,
          body: bodyBuffer.toString('utf-8'),
          bodyBuffer,
          headers: responseHeaders,
        });
      });
    });

    req.on('error', reject);

    // Pipe incoming stream directly to the K8s proxy — zero buffering
    // Track if pipe completed normally so we don't destroy on normal close
    let pipeCompleted = false;

    incomingStream.pipe(req);

    // When pipe completes, req.end() is called automatically by pipe
    req.on('finish', () => { pipeCompleted = true; });

    // Only handle abnormal close (tenant abort)
    incomingStream.on('error', (err) => {
      if (!pipeCompleted) req.destroy(err);
    });
    // Removed the close handler — pipe handles normal completion.
    // The old close handler could race with pipe's req.end(), causing
    // "Cannot call write after a stream was destroyed".
  });
}

/**
 * Ensure file manager is running and ready, then proxy a request.
 */
export async function fileManagerRequest(
  k8sTenants: K8sClients,
  kubeconfigPath: string | undefined,
  namespace: string,
  image: string,
  sidecarPath: string,
  options: {
    method?: string;
    body?: string | Buffer;
    contentType?: string;
    query?: Record<string, string>;
    platformInternal?: boolean;
  } = {},
): Promise<ProxyResult> {
  // Ready-cache hit: straight to the file manager. Miss: probe it at its
  // Service address, else start it and wait. Gone since this replica last
  // saw it ready (stopped, idle-scaled by another replica, restarting): the
  // request was never delivered and the body is still in hand, so it is
  // started and the request sent once more (withReadyFileManager).
  const result = await withReadyFileManager(k8sTenants, namespace, image, (directUrl) =>
    proxyToFileManager(kubeconfigPath, namespace, sidecarPath, {
      ...options,
      ...(directUrl ? { directUrl } : {}),
    }));

  // 5xx might mean FM died between our cache hit and now (idle-cleanup,
  // OOM, eviction). Invalidate so the next call re-checks.
  if (result.status >= 500) {
    invalidateReady(namespace);
  }
  return result;
}

/**
 * Ensure file-manager is running and return a ready pod name.
 * Use this when you need to exec into the file-manager pod directly
 * (e.g. for cp/tar operations) rather than proxying HTTP requests.
 * Handles auto-start from idle (scaled to 0) with up to 30s wait.
 */
export async function getReadyFileManagerPod(
  k8sTenants: K8sClients,
  namespace: string,
  image = getFileManagerImage(),
): Promise<string> {
  // Same on-demand semantics as fileManagerRequest — scale up to 1
  // even if provisioner created it at 0.
  await ensureFileManagerRunning(k8sTenants, namespace, image, 1);
  const status = await waitForReady(k8sTenants, namespace);
  if (!status.ready) {
    throw new Error(`File manager not ready: ${status.message ?? 'timeout'}`);
  }

  const pods = await k8sTenants.core.listNamespacedPod({
    namespace,
    labelSelector: 'app=file-manager',
  });
  const podItems = (pods as { items?: readonly { metadata?: { name?: string; deletionTimestamp?: string }; status?: { phase?: string } }[] }).items ?? [];
  // Never one on its way out: right after a recreate the old pod (without the
  // platform-files container) can still be Running for a moment.
  const runningPod = podItems.find(p => p.status?.phase === 'Running' && !p.metadata?.deletionTimestamp);
  if (!runningPod?.metadata?.name) {
    throw new Error('File manager pod not found after startup');
  }
  return runningPod.metadata.name;
}

export { ensureFileManagerRunning, getFileManagerStatus } from './k8s-lifecycle.js';
