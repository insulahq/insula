import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { errorHandler } from '../../middleware/error-handler.js';
import { registerAuth } from '../../middleware/auth.js';
import { MAX_BULK_PATHS } from '@insula/api-contracts';

const mockTenant = {
  id: 'c1',
  provisioningStatus: 'provisioned',
  kubernetesNamespace: 'tenant-c1',
  // notNull default 'idle' in the real schema — the storage-op guard reads it.
  storageLifecycleState: 'idle',
};

// Mutable so individual tests can simulate an in-flight storage operation
// (resize/snapshot/restore) by swapping the row the tenant lookup returns.
let tenantRows: unknown[] = [mockTenant];

const mockDb = {
  select: vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockImplementation(async () => tenantRows),
      }),
    }),
  }),
};

vi.mock('./service.js', () => ({
  fileManagerRequest: vi.fn().mockResolvedValue({
    status: 200,
    body: JSON.stringify({ path: '/', entries: [] }),
    bodyBuffer: Buffer.from(JSON.stringify({ path: '/', entries: [] })),
    headers: {},
  }),
  streamFromFileManager: vi.fn().mockImplementation(async (
    _kc: string | undefined,
    _ns: string,
    _path: string,
    tenantRes: import('node:http').ServerResponse,
  ) => {
    // Default success: write a small buffer through to the tenant.
    tenantRes.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': 'attachment; filename="test.txt"',
    });
    tenantRes.end(Buffer.from('hello world binary content'));
  }),
  streamToFileManager: vi.fn().mockResolvedValue({
    status: 200, body: '{}', bodyBuffer: Buffer.from('{}'), headers: {},
  }),
  proxyToFileManagerStream: vi.fn().mockImplementation(async (
    _kc: string | undefined,
    _ns: string,
    _path: string,
    _body: string,
    tenantRes: import('node:http').ServerResponse,
  ) => {
    tenantRes.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    tenantRes.end('{"done":true}\n');
  }),
  ensureFileManagerReady: vi.fn().mockResolvedValue({ directUrl: null }),
  // The real one retries `run` once when the file manager is gone; here it
  // only hands `run` its URL, so a route's own error handling is under test.
  withReadyFileManager: vi.fn().mockImplementation(async (
    _k8s: unknown, _ns: string, _image: string,
    run: (directUrl: string | null) => Promise<unknown>,
  ) => run(null)),
  getFileManagerStatus: vi.fn().mockResolvedValue({ ready: true, phase: 'ready' }),
  ensureFileManagerRunning: vi.fn().mockResolvedValue(undefined),
  stopFileManager: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../k8s-provisioner/k8s-client.js', () => ({
  createK8sClients: vi.fn().mockReturnValue({
    coreV1Api: {},
    appsV1Api: {},
    networkingV1Api: {},
  }),
}));

vi.mock('../../db/schema.js', () => ({
  tenants: { id: 'tenants.id' },
}));

const { fileManagerRoutes } = await import('./routes.js');
const { fileManagerRequest } = await import('./service.js');

describe('file-manager routes', () => {
  let app: FastifyInstance;
  let adminToken: string;
  let tenantToken: string;

  beforeAll(async () => {
    app = Fastify();
    await app.register(fastifyJwt, { secret: 'test-secret-key-for-testing-only' });
    registerAuth(app);
    app.setErrorHandler(errorHandler);
    app.decorate('db', mockDb);
    app.decorate('config', { KUBECONFIG_PATH: '/tmp/kubeconfig', PLATFORM_ENCRYPTION_KEY: '0'.repeat(64) });
    await app.register(fileManagerRoutes, { prefix: '/api/v1' });
    await app.ready();

    adminToken = app.jwt.sign({
      sub: 'admin-1', role: 'super_admin', panel: 'admin',
      iat: Math.floor(Date.now() / 1000),
    });
    tenantToken = app.jwt.sign({
      sub: 'tenant-1', role: 'tenant_admin', panel: 'tenant', tenantId: 'c1',
      iat: Math.floor(Date.now() / 1000),
    });
  });

  afterAll(async () => {
    await app.close();
  });

  // ─── Auth ───────────────────────────────────────────────────────────────

  it('GET /tenants/c1/files without auth returns 401', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files',
    });
    expect(res.statusCode).toBe(401);
  });

  // ─── Status ─────────────────────────────────────────────────────────────

  it('GET /tenants/c1/files/status returns 200', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files/status',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.ready).toBe(true);
    expect(body.data.phase).toBe('ready');
  });

  // ─── List directory ─────────────────────────────────────────────────────

  it('GET /tenants/c1/files with auth returns directory listing', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
    expect(body.data.path).toBe('/');
    expect(body.data.entries).toEqual([]);
  });

  // ─── Read file ──────────────────────────────────────────────────────────

  it('GET /tenants/c1/files/read without path query returns 400', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files/read',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(400);
  });

  // ─── Mkdir ──────────────────────────────────────────────────────────────

  it('POST /tenants/c1/files/mkdir with valid body returns 200', async () => {
    const { fileManagerRequest } = await import('./service.js');
    (fileManagerRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 201,
      body: JSON.stringify({ path: '/new-dir', created: true }),
      bodyBuffer: Buffer.from('{}'),
      headers: {},
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/mkdir',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: '/new-dir' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
  });

  // ─── Delete ─────────────────────────────────────────────────────────────

  it('POST /tenants/c1/files/delete with valid body returns 200', async () => {
    const { fileManagerRequest } = await import('./service.js');
    (fileManagerRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ deleted: true }),
      bodyBuffer: Buffer.from('{}'),
      headers: {},
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/delete',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { path: '/old-file.txt' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
  });

  // ─── Copy ───────────────────────────────────────────────────────────────

  it('POST /tenants/c1/files/copy with valid body returns 200', async () => {
    const { fileManagerRequest } = await import('./service.js');
    (fileManagerRequest as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ copied: true }),
      bodyBuffer: Buffer.from('{}'),
      headers: {},
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/copy',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { sourcePath: '/file.txt', destPath: '/file-copy.txt' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
  });

  // ─── Start ──────────────────────────────────────────────────────────────

  it('POST /tenants/c1/files/start returns 200', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/start',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data).toBeDefined();
  });

  it('POST …/files/start asks for the pod to actually RUN (initialReplicas=1)', async () => {
    // Regression, measured on DEV. This route relied on the
    // ensureFileManagerRunning default of 0, so when a spec mismatch (an image
    // bump) sent it down the delete-and-recreate path, the Deployment came
    // back at ZERO replicas — the scale-to-1 branch is an `else if` and never
    // runs on that path. The request still answered "Pod is being created"
    // while nothing was scheduled, so the first attempt to open the file
    // manager after ANY sidecar image change silently did nothing and the
    // tenant had to click again. Every other "want it running" caller
    // (service.ts, three sites) already passed 1.
    const { ensureFileManagerRunning } = await import('./service.js');
    (ensureFileManagerRunning as unknown as { mockClear: () => void }).mockClear();

    await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/start',
      headers: { authorization: `Bearer ${adminToken}` },
    });

    const call = (ensureFileManagerRunning as unknown as { mock: { calls: unknown[][] } }).mock.calls[0];
    expect(call[3]).toBe(1);
  });

  // ─── Stop (admin only) ─────────────────────────────────────────────────

  it('POST /tenants/c1/files/stop with tenant token returns 403', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/stop',
      headers: { authorization: `Bearer ${tenantToken}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('POST /tenants/c1/files/stop with admin token returns 200', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/stop',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.stopped).toBe(true);
  });

  // ─── Download ───────────────────────────────────────────────────────────

  it('GET /tenants/c1/files/download streams binary content through', async () => {
    const binaryContent = Buffer.from('hello world binary content');
    const { streamFromFileManager } = await import('./service.js');
    (streamFromFileManager as ReturnType<typeof vi.fn>).mockImplementationOnce(async (
      _kc: string | undefined,
      _ns: string,
      _path: string,
      tenantRes: import('node:http').ServerResponse,
    ) => {
      tenantRes.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-disposition': 'attachment; filename="test.txt"',
      });
      tenantRes.end(binaryContent);
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files/download?path=/test.txt',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toContain('attachment');
    expect(Buffer.from(res.rawPayload)).toEqual(binaryContent);
  });

  // A streamed reply is taken over before the file manager answers, so
  // Fastify no longer answers an error for it. These failed by timing out:
  // the tenant's request stayed open with no answer.
  it('GET …/files/download answers 503 when the file manager cannot be reached', async () => {
    const { streamFromFileManager } = await import('./service.js');
    const { ApiError } = await import('../../shared/errors.js');
    (streamFromFileManager as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new ApiError('FILE_MANAGER_UNAVAILABLE', 'The file manager could not be reached.', 503),
    );
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files/download?path=/test.txt',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('FILE_MANAGER_UNAVAILABLE');
  });

  it('GET …/files/download keeps the file manager\'s own error message', async () => {
    const { streamFromFileManager } = await import('./service.js');
    (streamFromFileManager as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('File manager returned 404'), { upstreamStatus: 404, upstreamBody: '{"error":"No such file"}' }),
    );
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/tenants/c1/files/download?path=/missing.txt',
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: 'FILE_ERROR', message: 'No such file' });
  });

  it.each([
    ['/api/v1/tenants/c1/files/archive', { paths: ['/a'], destPath: '/a.zip', format: 'zip' }],
    ['/api/v1/tenants/c1/files/fetch-url', { url: 'https://example.test/x', path: '/x' }],
  ])('POST %s answers an error the file manager relay threw', async (url, payload) => {
    const { proxyToFileManagerStream } = await import('./service.js');
    (proxyToFileManagerStream as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('socket hang up'));
    const res = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${adminToken}` },
      payload,
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('FILE_ERROR');
    // The raw socket error stays in the log, not in the tenant's answer.
    expect(res.body).not.toContain('socket hang up');
  });

  it('POST …/files/fetch-url relays the streamed answer', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/tenants/c1/files/fetch-url',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { url: 'https://example.test/x', path: '/x' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"done":true}\n');
  });

  // ─── Storage-op guard ──────────────────────────────────────────────────
  // While a destructive PVC resize is quiescing the namespace, file-manager
  // start/access must be refused so the tenant-panel keepalive can't restart
  // the sidecar and hang the resize. status + stop stay reachable.

  describe('blocked while a storage operation is in progress', () => {
    afterAll(() => { tenantRows = [mockTenant]; });

    it('POST …/files/start returns 409 STORAGE_OP_IN_PROGRESS', async () => {
      tenantRows = [{ ...mockTenant, storageLifecycleState: 'quiescing' }];
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/start',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('STORAGE_OP_IN_PROGRESS');
    });

    it('GET …/files (list) returns 409 during a resize', async () => {
      tenantRows = [{ ...mockTenant, storageLifecycleState: 'restoring' }];
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/files',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('STORAGE_OP_IN_PROGRESS');
    });

    it('GET …/files/status stays reachable (200) during a resize', async () => {
      tenantRows = [{ ...mockTenant, storageLifecycleState: 'snapshotting' }];
      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/tenants/c1/files/status',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('POST …/files/stop stays reachable (200) during a resize', async () => {
      tenantRows = [{ ...mockTenant, storageLifecycleState: 'quiescing' }];
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/stop',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
    });

    it('allows access again once the op has rolled back to failed', async () => {
      tenantRows = [{ ...mockTenant, storageLifecycleState: 'failed' }];
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/start',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.statusCode).toBe(200);
    });
  });

  // ─── Bulk operations ──────────────────────────────────────────────────────
  //
  // These exist because the panel used to loop the single-path endpoint per
  // selected file. A production move of ~120 files fired 62 requests in two
  // seconds, tripped the 100/min rate limit, and reported a partly-succeeded
  // move as one "Too many requests" error.

  describe('bulk operations', () => {
    /** Parse the NDJSON payload of a streamed bulk response. */
    const frames = (payload: string) =>
      payload.trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>);

    beforeEach(() => {
      tenantRows = [mockTenant];
      vi.mocked(fileManagerRequest).mockReset();
      vi.mocked(fileManagerRequest).mockResolvedValue({
        status: 200, body: '{}', bodyBuffer: Buffer.from('{}'), headers: {},
      } as never);
    });

    it.each([
      ['bulk-move', { paths: ['/a/x.txt'], destDir: '/dest' }],
      ['bulk-copy', { paths: ['/a/x.txt'], destDir: '/dest' }],
      ['bulk-delete', { paths: ['/a/x.txt'] }],
      ['bulk-chmod', { paths: ['/a/x.txt'], mode: '755' }],
      ['bulk-chown', { paths: ['/a/x.txt'], owner: 'www-data' }],
    ])('POST …/%s requires auth', async (route, body) => {
      const res = await app.inject({ method: 'POST', url: `/api/v1/tenants/c1/files/${route}`, payload: body });
      expect(res.statusCode).toBe(401);
    });

    it('POST …/bulk-move streams start → progress-per-path → complete', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-move',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/src/a.txt', '/src/b.txt'], destDir: '/dest' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('application/x-ndjson');
      const f = frames(res.payload);
      expect(f[0]).toEqual({ type: 'start', total: 2 });
      expect(f[1]).toMatchObject({ type: 'progress', done: 1, total: 2, current: '/src/a.txt' });
      expect(f[2]).toMatchObject({ type: 'progress', done: 2, total: 2, percent: 100 });
      expect(f[3]).toMatchObject({
        type: 'complete', succeeded: ['/src/a.txt', '/src/b.txt'], failed: [],
      });
    });

    it('POST …/bulk-move joins destDir with each basename, one /rename per path', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-move',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/src/a.txt', '/deep/nested/b.txt'], destDir: '/dest' },
      });

      const calls = vi.mocked(fileManagerRequest).mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][4]).toBe('/rename');
      expect(JSON.parse(calls[0][5]!.body as string)).toEqual({ oldPath: '/src/a.txt', newPath: '/dest/a.txt' });
      expect(JSON.parse(calls[1][5]!.body as string)).toEqual({ oldPath: '/deep/nested/b.txt', newPath: '/dest/b.txt' });
    });

    it('POST …/bulk-copy drives the sidecar /copy endpoint', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-copy',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/src/a.txt'], destDir: '/dest' },
      });
      const call = vi.mocked(fileManagerRequest).mock.calls[0];
      expect(call[4]).toBe('/copy');
      expect(JSON.parse(call[5]!.body as string)).toEqual({ sourcePath: '/src/a.txt', destPath: '/dest/a.txt' });
    });

    it('POST …/bulk-chmod sends mode and recursive on EVERY path', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-chmod',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/a', '/b'], mode: '750', recursive: true },
      });
      const calls = vi.mocked(fileManagerRequest).mock.calls;
      expect(calls.map(c => c[4])).toEqual(['/chmod', '/chmod']);
      expect(JSON.parse(calls[1][5]!.body as string)).toEqual({ path: '/b', mode: '750', recursive: true });
    });

    it('POST …/bulk-chown sends the ownership fields on EVERY path', async () => {
      await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-chown',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/a', '/b'], owner: 'www-data', group: 'www-data' },
      });
      const calls = vi.mocked(fileManagerRequest).mock.calls;
      expect(calls.map(c => c[4])).toEqual(['/chown', '/chown']);
      expect(JSON.parse(calls[0][5]!.body as string)).toMatchObject({ path: '/a', owner: 'www-data', group: 'www-data' });
    });

    it('reports a per-path failure in complete.failed and still runs the rest', async () => {
      vi.mocked(fileManagerRequest).mockImplementation(async (
        ..._args: Parameters<typeof fileManagerRequest>
      ) => {
        const body = JSON.parse(_args[5]?.body as string) as { oldPath?: string };
        if (body.oldPath === '/src/gone.txt') {
          return { status: 404, body: JSON.stringify({ error: 'Source not found' }), bodyBuffer: Buffer.from(''), headers: {} } as never;
        }
        return { status: 200, body: '{}', bodyBuffer: Buffer.from('{}'), headers: {} } as never;
      });

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-move',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/src/a.txt', '/src/gone.txt', '/src/b.txt'], destDir: '/dest' },
      });

      const f = frames(res.payload);
      const complete = f.find(x => x.type === 'complete')!;
      expect(complete.succeeded).toEqual(['/src/a.txt', '/src/b.txt']);
      expect(complete.failed).toEqual([{ path: '/src/gone.txt', error: 'Source not found' }]);
      // The client only throws on an `error` frame. A partial result must not
      // produce one, or the two files that DID move get reported as a failure.
      expect(f.some(x => x.type === 'error')).toBe(false);
    });

    it('POST …/bulk-delete carries permanent + actor and collects trash ids', async () => {
      vi.mocked(fileManagerRequest).mockResolvedValue({
        status: 200,
        body: JSON.stringify({ trashEntry: { id: 'trash-1' } }),
        bodyBuffer: Buffer.from(''),
        headers: {},
      } as never);

      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-delete',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/a', '/b'] },
      });

      const call = vi.mocked(fileManagerRequest).mock.calls[0];
      expect(call[4]).toBe('/rm');
      // `permanent` defaults to the RECOVERABLE branch and rides every path.
      expect(JSON.parse(call[5]!.body as string)).toMatchObject({ path: '/a', permanent: false, actor: 'tenant-1' });

      const complete = frames(res.payload).find(x => x.type === 'complete')!;
      expect(complete.trashedIds).toEqual(['trash-1', 'trash-1']);
    });

    it.each([
      ['an empty selection', { paths: [], destDir: '/d' }],
      ['more paths than the cap', { paths: Array.from({ length: MAX_BULK_PATHS + 1 }, (_, i) => `/f${i}`), destDir: '/d' }],
      ['a missing destDir', { paths: ['/a'] }],
    ])('POST …/bulk-move rejects %s with 400 and never opens a stream', async (_label, payload) => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-move',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload,
      });
      expect(res.statusCode).toBe(400);
      // A JSON error envelope, not a half-open NDJSON stream: validation runs
      // before reply.hijack().
      expect(res.json().error.code).toBe('INVALID_FIELD_VALUE');
      expect(fileManagerRequest).not.toHaveBeenCalled();
    });

    it('bulk-chown with no ownership field at all is rejected', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-chown',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/a'] },
      });
      expect(res.statusCode).toBe(400);
    });

    it('a storage operation blocks bulk routes with a 409 envelope, not a stream', async () => {
      tenantRows = [{ ...mockTenant, storageLifecycleState: 'resizing' }];
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/tenants/c1/files/bulk-move',
        headers: { authorization: `Bearer ${tenantToken}` },
        payload: { paths: ['/a'], destDir: '/d' },
      });
      // resolveNamespace MUST run before the reply is hijacked — otherwise the
      // error handler has no response left to write this envelope to.
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe('STORAGE_OP_IN_PROGRESS');
    });
  });
});
