import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getTestDb, runMigrations, isDbAvailable } from '../../test-helpers/db.js';
import { loginHandoffCodes } from '../../db/schema.js';
import {
  createHandoffCode, consumeHandoffCode, pruneHandoffCodes, sha256Hex,
} from './login-handoff.js';

const skipIntegration = !await isDbAvailable();

describe.skipIf(skipIntegration)('login hand-off codes (integration)', () => {
  let db: ReturnType<typeof getTestDb>;
  const userId = crypto.randomUUID();
  const noCookies = (): string | undefined => undefined;

  beforeAll(async () => {
    await runMigrations();
    db = getTestDb();
  });
  beforeEach(async () => {
    await db.delete(loginHandoffCodes).where(eq(loginHandoffCodes.userId, userId));
  });

  it('stores only the hash of the code', async () => {
    const code = await createHandoffCode(db, { purpose: 'oidc', userId });
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const rows = await db.select().from(loginHandoffCodes).where(eq(loginHandoffCodes.userId, userId));
    expect(rows).toHaveLength(1);
    expect(rows[0].codeHash).toBe(sha256Hex(code));
    expect(JSON.stringify(rows[0])).not.toContain(code);
  });

  it('redeems once; a second redemption fails', async () => {
    const code = await createHandoffCode(db, { purpose: 'impersonation', userId, impersonatorId: crypto.randomUUID(), tenantId: crypto.randomUUID() });
    const first = await consumeHandoffCode(db, code, 'impersonation', noCookies);
    expect(first.userId).toBe(userId);
    await expect(consumeHandoffCode(db, code, 'impersonation', noCookies))
      .rejects.toMatchObject({ code: 'SIGN_IN_LINK_INVALID', status: 401 });
  });

  it('of two concurrent redemptions exactly one wins', async () => {
    const code = await createHandoffCode(db, { purpose: 'oidc', userId });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => consumeHandoffCode(db, code, 'oidc', noCookies)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('is bound to its purpose', async () => {
    const code = await createHandoffCode(db, { purpose: 'oidc', userId });
    await expect(consumeHandoffCode(db, code, 'impersonation', noCookies)).rejects.toMatchObject({ status: 401 });
    // …and the wrong-purpose attempt did not burn it.
    await expect(consumeHandoffCode(db, code, 'oidc', noCookies)).resolves.toMatchObject({ userId });
  });

  it('a bound code needs its cookie, with the bound value', async () => {
    const secret = 'browser-secret';
    const code = await createHandoffCode(db, {
      purpose: 'oidc', userId, binding: { cookieName: '__Host-insula-oidc-abc', valueHash: sha256Hex(secret) },
    });
    await expect(consumeHandoffCode(db, code, 'oidc', noCookies)).rejects.toMatchObject({ status: 401 });
    await expect(consumeHandoffCode(db, code, 'oidc', () => 'wrong')).rejects.toMatchObject({ status: 401 });
    await expect(consumeHandoffCode(db, code, 'oidc', (n) => (n === '__Host-insula-oidc-abc' ? secret : undefined)))
      .resolves.toMatchObject({ userId });
  });

  it('refuses an expired code, and pruning removes it', async () => {
    const code = await createHandoffCode(db, { purpose: 'oidc', userId });
    await db.update(loginHandoffCodes)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(loginHandoffCodes.codeHash, sha256Hex(code)));
    await expect(consumeHandoffCode(db, code, 'oidc', noCookies)).rejects.toMatchObject({ status: 401 });
    await pruneHandoffCodes(db);
    const rows = await db.select().from(loginHandoffCodes).where(eq(loginHandoffCodes.userId, userId));
    expect(rows).toHaveLength(0);
  });

  it.each([undefined, '', 'short', 'x'.repeat(43) + '!', 42])('refuses a malformed code (%s)', async (code) => {
    await expect(consumeHandoffCode(db, code, 'oidc', noCookies)).rejects.toMatchObject({ status: 401 });
  });
});
