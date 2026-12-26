import { describe, it, expect, vi } from 'vitest';
import Fastify from 'fastify';

vi.mock('./service.js', () => ({
  isPostgresRestoreInProgressClusterWide: async () => ({
    inProgress: true, startedAt: new Date(0), snapshot: 'snap-1', source: 'db',
  }),
}));

const { errorHandler } = await import('../../middleware/error-handler.js');
const { registerPostgresRestoreWriteLock } = await import('./write-lock.js');

describe('Postgres restore write lock', () => {
  it('refuses a write without running its handler', async () => {
    const app = Fastify();
    // Like the real app, whose onSend hooks are async: the 503 leaves later than the hook ends.
    app.addHook('onSend', async (_request, _reply, payload) => {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
      return payload;
    });
    app.setErrorHandler(errorHandler);
    app.decorate('db', {} as never);
    registerPostgresRestoreWriteLock(app);
    const write = vi.fn(async () => ({ data: 'written' }));
    app.post('/api/v1/tenants', write);
    app.post('/api/v1/auth/login', async () => ({ data: 'ok' }));

    const res = await app.inject({ method: 'POST', url: '/api/v1/tenants' });
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('60');
    expect(res.json().error).toMatchObject({ code: 'RESTORE_IN_PROGRESS', status: 503, remediation: expect.stringContaining('postgres-restore/status') });
    expect(write).not.toHaveBeenCalled();

    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login' })).statusCode).toBe(200);
    await app.close();
  });

  it('runs no write when the client disconnects while the refusal is on its way', async () => {
    const app = Fastify();
    app.addHook('onSend', async (_request, _reply, payload) => {
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      return payload;
    });
    app.setErrorHandler(errorHandler);
    app.decorate('db', {} as never);
    registerPostgresRestoreWriteLock(app);
    const write = vi.fn(async () => ({ data: 'deleted' }));
    app.delete('/api/v1/tenants/x', write);
    const base = await app.listen({ port: 0, host: '127.0.0.1' });

    await expect(fetch(`${base}/api/v1/tenants/x`, { method: 'DELETE', signal: AbortSignal.timeout(50) })).rejects.toThrow();
    await new Promise((resolve) => { setTimeout(resolve, 300); });
    expect(write).not.toHaveBeenCalled();
    await app.close();
  });
});
