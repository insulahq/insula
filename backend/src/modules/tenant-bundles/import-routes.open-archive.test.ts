/**
 * Reading an uploaded bundle from the tenant's file manager, over real
 * sockets. The file manager can go between the readiness check and the read
 * (stopped, idle-scaled, restarted); a restart re-creates its Service, at a
 * new address, and the one retry must go there.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ensureReady = vi.fn();

vi.mock('../k8s-provisioner/k8s-client.js', () => ({ createK8sClients: () => ({}) }));
vi.mock('../file-manager/idle-cleanup.js', () => ({ recordFileManagerAccess: () => undefined }));
vi.mock('../file-manager/service.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../file-manager/service.js')>()),
  ensureFileManagerReady: (...args: unknown[]) => ensureReady(...args),
}));

const { openUploadedArchive } = await import('./import-routes.js');

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => { s.closeAllConnections(); s.close(r); })));
});

async function listen(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

/** An address nothing listens on: a connection there is refused. */
async function goneAddress(): Promise<string> {
  const s = http.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}`;
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
}

const warn = vi.fn();
const app = { config: { FILE_MANAGER_IMAGE: 'fm:test' }, log: { warn } } as unknown as FastifyInstance;

describe('openUploadedArchive', () => {
  beforeEach(() => {
    ensureReady.mockReset();
    warn.mockReset();
  });

  it('after the file manager went away, reads from the address it answers at once started again', async () => {
    const asked: string[] = [];
    const restarted = await listen((req, res) => { asked.push(req.url ?? ''); res.end('archive-bytes'); });
    ensureReady
      .mockResolvedValueOnce({ directUrl: await goneAddress() })
      .mockResolvedValueOnce({ directUrl: restarted });

    const stream = await openUploadedArchive(app, 'tenant-a', 'imports/x/bundle.tar.zst');

    expect(await readAll(stream)).toBe('archive-bytes');
    expect(ensureReady).toHaveBeenCalledTimes(2);
    expect(ensureReady.mock.calls[1][3]).toEqual({ skipCache: true });
    expect(asked).toHaveLength(1);
    expect(new URL(asked[0], 'http://x').searchParams.get('path')).toBe('/imports/x/bundle.tar.zst');
  });

  it('a failure after the request was sent is not retried, and its message does not show the internal address', async () => {
    const resets = await listen((req) => { req.socket.destroy(); });
    ensureReady.mockResolvedValue({ directUrl: resets });

    const err = await openUploadedArchive(app, 'tenant-a', 'imports/x/bundle.tar.zst').catch((e: unknown) => e);

    expect(err).toMatchObject({ code: 'FILE_ERROR', status: 502 });
    expect((err as Error).message).not.toMatch(/127\.0\.0\.1|socket hang up|ECONNRESET/);
    expect(ensureReady).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'tenant-a' }), expect.stringMatching(/reading the uploaded archive failed/));
  });
});
