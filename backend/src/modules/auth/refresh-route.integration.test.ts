/**
 * POST /auth/refresh and /auth/logout against the real app and database:
 * two requests with one token, a replay after the grace window, and sign-out
 * with a token another tab has just rotated.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { getTestDb, runMigrations, isDbAvailable } from '../../test-helpers/db.js';
import { buildTestApp } from '../../test-helpers/app.js';
import { users, refreshTokens } from '../../db/schema.js';
import { hashNewPassword } from './service.js';
import { ROTATION_GRACE_MS } from './refresh-token-service.js';

const skipIntegration = !await isDbAvailable();

describe.skipIf(skipIntegration)('POST /auth/refresh (integration)', () => {
  const userId = crypto.randomUUID();
  const email = `${userId}@refresh-route.example.test`;
  let app: FastifyInstance;
  let db: ReturnType<typeof getTestDb>;

  beforeAll(async () => {
    await runMigrations();
    db = getTestDb();
    await db.insert(users).values({
      id: userId, email, passwordHash: await hashNewPassword('right-password'),
      fullName: 'Refresh', roleName: 'admin', panel: 'admin', status: 'active',
    });
    app = await buildTestApp();
    await app.ready();
  });
  afterAll(async () => {
    await app?.close();
    await db.delete(users).where(eq(users.id, userId));
  });

  async function signIn(): Promise<string> {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: 'right-password' } });
    expect(res.statusCode).toBe(200);
    return (res.json() as { data: { refreshToken: string } }).data.refreshToken;
  }
  const refresh = (token: string) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: { refreshToken: token } });

  it('two requests with one token: one rotates, the other is refused, the session lives on', async () => {
    const token = await signIn();
    const [a, b] = await Promise.all([refresh(token), refresh(token)]);
    const codes = [a.statusCode, b.statusCode].sort();
    expect(codes).toEqual([200, 401]);
    const winner = (a.statusCode === 200 ? a : b).json() as { data: { refreshToken: string } };
    // The successor still works: the loser did not end the session.
    expect((await refresh(winner.data.refreshToken)).statusCode).toBe(200);
  });

  it('the same token a moment later is refused, and the successor keeps working', async () => {
    const token = await signIn();
    const first = await refresh(token);
    expect(first.statusCode).toBe(200);
    const successor = (first.json() as { data: { refreshToken: string } }).data.refreshToken;
    const late = await refresh(token);
    expect(late.statusCode).toBe(401);
    expect((await refresh(successor)).statusCode).toBe(200);
  });

  it('a replay after the grace window ends the whole session', async () => {
    const token = await signIn();
    const first = await refresh(token);
    const successor = (first.json() as { data: { refreshToken: string } }).data.refreshToken;
    // Age the rotation past the grace window.
    await db.update(refreshTokens)
      .set({ revokedAt: new Date(Date.now() - ROTATION_GRACE_MS - 1000) })
      .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.revokedReason, 'rotated')));
    expect((await refresh(token)).statusCode).toBe(401);
    expect((await refresh(successor)).statusCode).toBe(401);
  });

  it('sign-out with the live token ends the session', async () => {
    const token = await signIn();
    const out = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', payload: { refreshToken: token } });
    expect(out.statusCode).toBe(200);
    expect((await refresh(token)).statusCode).toBe(401);
  });

  it('sign-out with a token another tab just rotated ends the session', async () => {
    const token = await signIn();
    const first = await refresh(token);
    const successor = (first.json() as { data: { refreshToken: string } }).data.refreshToken;
    const out = await app.inject({ method: 'POST', url: '/api/v1/auth/logout', payload: { refreshToken: token } });
    expect(out.statusCode).toBe(200);
    expect((await refresh(successor)).statusCode).toBe(401);
  });
});
