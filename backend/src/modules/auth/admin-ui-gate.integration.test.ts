import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getTestDb, runMigrations, isDbAvailable } from '../../test-helpers/db.js';
import { users, refreshTokens } from '../../db/schema.js';
import { issueRefreshToken, revokeRefreshTokenById, revokeAllUserRefreshTokens } from './refresh-token-service.js';
import { isSessionEnded, _resetGateUserCache } from './admin-ui-gate.js';

const skipIntegration = !await isDbAvailable();

describe.skipIf(skipIntegration)('admin-UI gate: has the session ended? (integration)', () => {
  const userId = crypto.randomUUID();
  let db: ReturnType<typeof getTestDb>;

  beforeAll(async () => {
    await runMigrations();
    db = getTestDb();
    await db.insert(users).values({
      id: userId, email: `${userId}@gate.example.test`, passwordHash: 'unused',
      fullName: 'Gate', roleName: 'admin', panel: 'admin', status: 'active',
    });
  });
  afterAll(async () => { await db.delete(users).where(eq(users.id, userId)); });
  beforeEach(async () => {
    _resetGateUserCache();
    await db.delete(refreshTokens).where(eq(refreshTokens.userId, userId));
  });

  it('a live session has not ended, however often it rotated', async () => {
    const first = await issueRefreshToken(db, { userId, panel: 'admin' });
    await revokeRefreshTokenById(db, first.id, 'rotated');
    const second = await issueRefreshToken(db, { userId, panel: 'admin', familyId: first.familyId });
    await revokeRefreshTokenById(db, second.id, 'rotated');
    await issueRefreshToken(db, { userId, panel: 'admin', familyId: first.familyId });
    expect(await isSessionEnded(db, first.familyId)).toBe(false);
  });

  it('sign-out ends it', async () => {
    const issued = await issueRefreshToken(db, { userId, panel: 'admin' });
    await revokeRefreshTokenById(db, issued.id, 'logout');
    expect(await isSessionEnded(db, issued.familyId)).toBe(true);
  });

  it('a password change ends every session of the account', async () => {
    const a = await issueRefreshToken(db, { userId, panel: 'admin' });
    const b = await issueRefreshToken(db, { userId, panel: 'admin' });
    await revokeAllUserRefreshTokens(db, userId, 'password_change');
    expect(await isSessionEnded(db, a.familyId)).toBe(true);
    expect(await isSessionEnded(db, b.familyId)).toBe(true);
  });

  it('ending one session leaves another one live', async () => {
    const ended = await issueRefreshToken(db, { userId, panel: 'admin' });
    const live = await issueRefreshToken(db, { userId, panel: 'admin' });
    await revokeRefreshTokenById(db, ended.id, 'admin_revoke');
    expect(await isSessionEnded(db, ended.familyId)).toBe(true);
    expect(await isSessionEnded(db, live.familyId)).toBe(false);
  });
});
