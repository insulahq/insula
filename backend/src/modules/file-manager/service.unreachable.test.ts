/**
 * A file manager that goes away while this replica still holds it as ready.
 *
 * The ready cache answers for 10 s without asking the file manager. A
 * request in that window went to a Service with nothing behind it (stopped
 * by an admin, idle-scaled by another replica, OOM-restarting) and failed,
 * and the cache was not even dropped on a connection error, only on a 5xx.
 *
 * node:http is scripted per sidecar path, so each step of the cold path can
 * be counted. A `hang` step is a connection that never opens (a deleted
 * Service's address, still handed out by the cluster DNS): the real
 * limitConnectTime ends it, with its limit cut to 50 ms here.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';

const mockEnsureRunning = vi.fn().mockResolvedValue(undefined);
const mockGetStatus = vi.fn().mockResolvedValue({ ready: true, phase: 'running', message: 'OK' });
const mockDelete = vi.fn().mockResolvedValue(undefined);

vi.mock('./k8s-lifecycle.js', () => ({
  ensureFileManagerRunning: (...args: unknown[]) => mockEnsureRunning(...args),
  getFileManagerStatus: (...args: unknown[]) => mockGetStatus(...args),
  stopFileManager: (...args: unknown[]) => mockDelete(...args),
}));

vi.mock('./connect-limit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./connect-limit.js')>();
  return { ...real, limitConnectTime: (req: import('node:http').ClientRequest) => real.limitConnectTime(req, 50) };
});

type Step =
  | { readonly status: number; readonly body?: string }
  | { readonly error: string; readonly reused?: boolean }
  | { readonly hang: true };

/** The syscall Node names on such an error: the lookup, the connect, or a read on an open socket. */
function syscallOf(code: string): string {
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'getaddrinfo';
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'read';
  return 'connect';
}

/** What the fake answers, per sidecar path: steps are used in order, the last one repeats. */
let script: Record<string, Step[]> = {};
/** Every request sent, by sidecar path. */
let sent: string[] = [];
/** The host every request was sent to, in order. */
let hosts: string[] = [];
/** The ClusterIP the fake Kubernetes API reports for the file manager's
 *  Service; null: there is no Service (404); 'fail': the API errors. */
let serviceIp: string | null | 'fail' = '10.43.0.20';

function nextStep(path: string): Step {
  const steps = script[path];
  if (!steps || steps.length === 0) return { status: 200, body: '{}' };
  return steps.length > 1 ? steps.shift()! : steps[0];
}

function fakeResponse(step: { status: number; body?: string }) {
  const handlers = new Map<string, (arg?: unknown) => void>();
  const res = {
    statusCode: step.status,
    headers: { 'content-type': 'application/json' },
    on(event: string, handler: (arg?: unknown) => void) {
      handlers.set(event, handler);
      if (event === 'end') {
        setImmediate(() => {
          handlers.get('data')?.(Buffer.from(step.body ?? '{}'));
          handler();
        });
      }
      return res;
    },
    resume() { return res; },
    pipe() { return res; },
  };
  return res;
}

const fakeRequest = vi.fn((opts: { path: string; method?: string; hostname?: string }, onResponse: (res: unknown) => void) => {
  const path = opts.path.split('?')[0];
  sent.push(path);
  hosts.push(opts.hostname ?? '');
  const step = nextStep(path);
  const handlers = new Map<string, (arg?: unknown) => void>();
  const req = {
    method: opts.method ?? 'GET',
    reusedSocket: 'error' in step ? Boolean(step.reused) : false,
    on(event: string, handler: (arg?: unknown) => void) { handlers.set(event, handler); return req; },
    once(event: string, handler: (arg?: unknown) => void) { handlers.set(event, handler); return req; },
    write() { return true; },
    destroy(err?: Error) { if (err) handlers.get('error')?.(err); },
    end() {
      setImmediate(() => {
        if ('hang' in step) {
          const socket = { connecting: true, once() { return socket; } };
          handlers.get('socket')?.(socket);
        } else if ('error' in step) {
          handlers.get('error')?.(Object.assign(new Error(`${step.error} (fake)`), { code: step.error, syscall: syscallOf(step.error) }));
        } else {
          onResponse(fakeResponse(step));
        }
      });
    },
  };
  return req;
});

class FakeAgent { destroy(): void { /* noop */ } }

vi.mock('node:http', () => ({
  default: { request: (...a: Parameters<typeof fakeRequest>) => fakeRequest(...a), Agent: FakeAgent },
  request: (...a: Parameters<typeof fakeRequest>) => fakeRequest(...a),
  Agent: FakeAgent,
}));

const savedServiceHost = process.env.KUBERNETES_SERVICE_HOST;
process.env.KUBERNETES_SERVICE_HOST = '10.43.0.1';

const {
  fileManagerRequest,
  ensureFileManagerReady,
  withReadyFileManager,
  stopFileManager,
  FileManagerUnreachableError,
  undeliveredFileManagerError,
  __resetFileManagerReadyCacheForTests,
} = await import('./service.js');

const readService = vi.fn(async (_args: { name: string; namespace: string }) => {
  if (serviceIp === 'fail') throw Object.assign(new Error('the server is currently unable to handle the request'), { code: 503 });
  if (serviceIp === null) throw Object.assign(new Error('services "file-manager" not found'), { code: 404 });
  return { spec: { clusterIP: serviceIp } };
});
const k8s = { core: { readNamespacedService: readService } } as unknown as import('../k8s-provisioner/k8s-client.js').K8sClients;
const NS = 'tenant-a';
const IMAGE = 'fm:test';

afterAll(() => {
  if (savedServiceHost === undefined) delete process.env.KUBERNETES_SERVICE_HOST;
  else process.env.KUBERNETES_SERVICE_HOST = savedServiceHost;
});

const ls = () => fileManagerRequest(k8s, undefined, NS, IMAGE, '/ls', { query: { path: '/' } });

/** Make this replica hold the file manager as ready, the way a request does. */
async function warmCache(): Promise<void> {
  script = { '/health': [{ status: 200 }], '/ls': [{ status: 200 }] };
  await ls();
  sent = [];
  hosts = [];
  mockEnsureRunning.mockClear();
  readService.mockClear();
}

describe('a file manager gone while the ready cache still says ready', () => {
  beforeEach(() => {
    __resetFileManagerReadyCacheForTests();
    script = {};
    sent = [];
    hosts = [];
    serviceIp = '10.43.0.20';
    vi.clearAllMocks();
    mockGetStatus.mockResolvedValue({ ready: true, phase: 'running', message: 'OK' });
  });

  it('a warm cache sends the request without asking the file manager first', async () => {
    await warmCache();
    await ls();
    expect(sent).toEqual(['/ls']);
  });

  it.each(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH'])(
    'starts the file manager and sends the request again after %s',
    async (code) => {
      await warmCache();
      script = { '/ls': [{ error: code }, { status: 200, body: '{"entries":[]}' }], '/health': [{ status: 200 }] };

      const result = await ls();

      expect(result.status).toBe(200);
      expect(mockEnsureRunning).toHaveBeenCalledTimes(1);
      expect(mockEnsureRunning).toHaveBeenCalledWith(k8s, NS, IMAGE, 1);
      expect(sent).toEqual(['/ls', '/health', '/ls']);
    },
  );

  it('sends a read again after a reset on a reused keep-alive socket', async () => {
    await warmCache();
    script = { '/ls': [{ error: 'ECONNRESET', reused: true }, { status: 200 }], '/health': [{ status: 200 }] };

    expect((await ls()).status).toBe(200);
    expect(sent).toEqual(['/ls', '/health', '/ls']);
  });

  it('does not send a change again after a reset on a reused socket: the file manager may have died doing it', async () => {
    await warmCache();
    script = { '/rename': [{ error: 'ECONNRESET', reused: true }, { status: 200 }], '/health': [{ status: 200 }] };

    const rename = fileManagerRequest(k8s, undefined, NS, IMAGE, '/rename', {
      method: 'POST', body: '{"from":"/a","to":"/b"}', contentType: 'application/json',
    });
    await expect(rename).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(sent).toEqual(['/rename']);
    expect(mockEnsureRunning).not.toHaveBeenCalled();
  });

  it('gives up on a connection that never opens, and sends even a change again: nothing was delivered', async () => {
    await warmCache();
    script = { '/rename': [{ hang: true }, { status: 200 }], '/health': [{ status: 200 }] };

    const started = Date.now();
    const rename = await fileManagerRequest(k8s, undefined, NS, IMAGE, '/rename', {
      method: 'POST', body: '{"from":"/a","to":"/b"}', contentType: 'application/json',
    });
    expect(rename.status).toBe(200);
    expect(sent).toEqual(['/rename', '/health', '/rename']);
    expect(mockEnsureRunning).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('sends a change again after a refused connection: it was never delivered', async () => {
    await warmCache();
    script = { '/rename': [{ error: 'ECONNREFUSED' }, { status: 200 }], '/health': [{ status: 200 }] };

    const rename = await fileManagerRequest(k8s, undefined, NS, IMAGE, '/rename', {
      method: 'POST', body: '{"from":"/a","to":"/b"}', contentType: 'application/json',
    });
    expect(rename.status).toBe(200);
    expect(sent).toEqual(['/rename', '/health', '/rename']);
  });

  it('does not send it again after a reset on a fresh socket, which may have been delivered', async () => {
    await warmCache();
    script = { '/ls': [{ error: 'ECONNRESET' }, { status: 200 }], '/health': [{ status: 200 }] };

    await expect(ls()).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(mockEnsureRunning).not.toHaveBeenCalled();
    expect(sent).toEqual(['/ls']);

    // The ready mark is gone all the same: the next request asks first.
    sent = [];
    await ls();
    expect(sent).toEqual(['/health', '/ls']);
  });

  it('sends it a second time at most, then answers 503 FILE_MANAGER_UNAVAILABLE', async () => {
    await warmCache();
    script = { '/ls': [{ error: 'ECONNREFUSED' }], '/health': [{ status: 200 }] };

    const err = await ls().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FileManagerUnreachableError);
    expect(err).toMatchObject({ code: 'FILE_MANAGER_UNAVAILABLE', status: 503, causeCode: 'ECONNREFUSED' });
    expect(sent.filter(p => p === '/ls')).toHaveLength(2);
  });

  it('waits for the Service to answer after the pod reports Ready', async () => {
    script = {
      '/health': [{ error: 'ECONNREFUSED' }, { error: 'ENOTFOUND' }, { error: 'ECONNREFUSED' }, { status: 200 }],
      '/ls': [{ status: 200 }],
    };

    expect((await ls()).status).toBe(200);
    // The first /health is the probe that found it down; two more fail while
    // endpoints catch up; the request only goes once one answers.
    expect(sent).toEqual(['/health', '/health', '/health', '/health', '/ls']);
  });

  it('stopFileManager drops this replica\'s ready mark', async () => {
    await warmCache();
    await stopFileManager(k8s, NS);
    expect(mockDelete).toHaveBeenCalledWith(k8s, NS);

    script = { '/health': [{ status: 200 }], '/ls': [{ status: 200 }] };
    await ls();
    expect(sent).toEqual(['/health', '/ls']);
  });

  it('stopFileManager drops the mark when the delete fails too', async () => {
    await warmCache();
    mockDelete.mockRejectedValueOnce(new Error('apiserver down'));
    await expect(stopFileManager(k8s, NS)).rejects.toThrow('apiserver down');

    script = { '/health': [{ status: 200 }], '/ls': [{ status: 200 }] };
    await ls();
    expect(sent).toEqual(['/health', '/ls']);
  });

  it('ensureFileManagerReady with skipCache asks the file manager even when the cache is warm, at its known address', async () => {
    await warmCache();
    script = { '/health': [{ status: 200 }] };
    await ensureFileManagerReady(k8s, NS, IMAGE, { skipCache: true });
    expect(sent).toEqual(['/health']);
    expect(hosts).toEqual(['10.43.0.20']);
    expect(readService).not.toHaveBeenCalled();

    sent = [];
    await ensureFileManagerReady(k8s, NS, IMAGE);
    expect(sent).toEqual([]);
  });

  it('ensureFileManagerReady with skipCache reads the address again when the known one does not answer', async () => {
    await warmCache();
    serviceIp = '10.43.0.21';
    script = { '/health': [{ error: 'ECONNREFUSED' }, { status: 200 }] };
    const { directUrl } = await ensureFileManagerReady(k8s, NS, IMAGE, { skipCache: true });
    expect(directUrl).toBe('http://10.43.0.21:8111');
    expect(hosts).toEqual(['10.43.0.20', '10.43.0.21']);
    expect(readService).toHaveBeenCalledTimes(1);
    expect(mockEnsureRunning).not.toHaveBeenCalled();
  });

  describe('withReadyFileManager', () => {
    it('runs again once, after starting the file manager, when the first run never reached it', async () => {
      await warmCache();
      script = { '/health': [{ status: 200 }] };
      const run = vi.fn()
        .mockRejectedValueOnce(new FileManagerUnreachableError('ECONNREFUSED'))
        .mockResolvedValueOnce('streamed');

      await expect(withReadyFileManager(k8s, NS, IMAGE, run)).resolves.toBe('streamed');
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenNthCalledWith(1, 'http://10.43.0.20:8111');
      expect(run).toHaveBeenNthCalledWith(2, 'http://10.43.0.20:8111');
      expect(mockEnsureRunning).toHaveBeenCalledTimes(1);
    });

    it('does not run again for any other error', async () => {
      await warmCache();
      const run = vi.fn().mockRejectedValue(Object.assign(new Error('File manager returned 404'), { upstreamStatus: 404 }));

      await expect(withReadyFileManager(k8s, NS, IMAGE, run)).rejects.toMatchObject({ upstreamStatus: 404 });
      expect(run).toHaveBeenCalledTimes(1);
      expect(mockEnsureRunning).not.toHaveBeenCalled();
    });
  });
});

describe('the address a request goes to', () => {
  beforeEach(() => {
    __resetFileManagerReadyCacheForTests();
    script = { '/health': [{ status: 200 }], '/ls': [{ status: 200 }] };
    sent = [];
    hosts = [];
    serviceIp = '10.43.0.20';
    vi.clearAllMocks();
    mockGetStatus.mockResolvedValue({ ready: true, phase: 'running', message: 'OK' });
  });

  it('is the ClusterIP the Kubernetes API reports, not the DNS name the cluster DNS caches', async () => {
    await ls();
    expect(readService).toHaveBeenCalledWith({ name: 'file-manager', namespace: NS });
    expect(sent).toEqual(['/health', '/ls']);
    expect(hosts).toEqual(['10.43.0.20', '10.43.0.20']);
  });

  it('is read once per ready mark, not per request', async () => {
    await warmCache();
    await ls();
    await ls();
    expect(readService).not.toHaveBeenCalled();
    expect(hosts).toEqual(['10.43.0.20', '10.43.0.20']);
  });

  it('follows a file manager stopped elsewhere and started again under a new Service', async () => {
    await warmCache();
    serviceIp = '10.43.0.21';
    script = { '/ls': [{ hang: true }, { status: 200 }], '/health': [{ status: 200 }] };

    expect((await ls()).status).toBe(200);
    expect(sent).toEqual(['/ls', '/health', '/ls']);
    expect(hosts).toEqual(['10.43.0.20', '10.43.0.21', '10.43.0.21']);

    hosts = [];
    await ls();
    expect(hosts).toEqual(['10.43.0.21']);
  });

  it('with no Service yet, starts the file manager and uses the address read after the start', async () => {
    serviceIp = null;
    mockEnsureRunning.mockImplementationOnce(async () => { serviceIp = '10.43.0.22'; });

    expect((await ls()).status).toBe(200);
    expect(mockEnsureRunning).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(['/health', '/ls']);
    expect(hosts).toEqual(['10.43.0.22', '10.43.0.22']);
  });

  it('falls back to the DNS name when the Kubernetes API cannot be read', async () => {
    serviceIp = 'fail';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect((await ls()).status).toBe(200);
      expect(hosts).toEqual([`file-manager.${NS}.svc.cluster.local`, `file-manager.${NS}.svc.cluster.local`]);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/could not read the Service .*using its DNS name/));
    } finally {
      warn.mockRestore();
    }
  });

  it('connects to an IPv6 ClusterIP without the brackets a URL keeps around it', async () => {
    serviceIp = 'fd42:43::20';
    expect((await ls()).status).toBe(200);
    expect(hosts).toEqual(['fd42:43::20', 'fd42:43::20']);
  });
});

describe('undeliveredFileManagerError', () => {
  const err = (code: string, syscall?: string) => Object.assign(new Error(code), { code, ...(syscall ? { syscall } : {}) });

  const get = (reusedSocket: boolean) => ({ reusedSocket, method: 'GET' });
  const post = (reusedSocket: boolean) => ({ reusedSocket, method: 'POST' });

  it.each([
    ['ECONNREFUSED', 'connect'], ['EHOSTUNREACH', 'connect'], ['ENETUNREACH', 'connect'], ['ETIMEDOUT', 'connect'],
    ['ENOTFOUND', 'getaddrinfo'], ['EAI_AGAIN', 'getaddrinfo'], ['FM_CONNECT_TIMEOUT', undefined],
  ])('%s (%s) before any answer proves the request was never sent, whatever its method', (code, syscall) => {
    expect(undeliveredFileManagerError(err(code, syscall), get(false), false)).toMatchObject({ causeCode: code });
    expect(undeliveredFileManagerError(err(code, syscall), post(true), false)).toMatchObject({ causeCode: code });
  });

  it.each(['EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT'])(
    '%s on an open socket does not count: the request may have arrived',
    (code) => {
      expect(undeliveredFileManagerError(err(code, 'write'), post(true), false)).toBeNull();
      expect(undeliveredFileManagerError(err(code, 'read'), get(false), false)).toBeNull();
    },
  );

  it.each(['ECONNRESET', 'EPIPE'])('%s counts only for a read on a reused socket', (code) => {
    expect(undeliveredFileManagerError(err(code), get(true), false)).not.toBeNull();
    expect(undeliveredFileManagerError(err(code), { reusedSocket: true, method: 'head' }, false)).not.toBeNull();
    expect(undeliveredFileManagerError(err(code), get(false), false)).toBeNull();
    expect(undeliveredFileManagerError(err(code), post(true), false)).toBeNull();
  });

  it('nothing counts once an answer had started', () => {
    expect(undeliveredFileManagerError(err('ECONNREFUSED', 'connect'), get(false), true)).toBeNull();
    expect(undeliveredFileManagerError(err('ECONNRESET'), get(true), true)).toBeNull();
  });

  it('a timeout or an unknown error does not count', () => {
    expect(undeliveredFileManagerError(err('ETIMEDOUT'), get(true), false)).toBeNull();
    expect(undeliveredFileManagerError(new Error('boom'), get(false), false)).toBeNull();
  });
});
