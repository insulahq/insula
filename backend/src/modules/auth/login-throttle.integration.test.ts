import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getTestDb, runMigrations, isDbAvailable } from '../../test-helpers/db.js';
import { users } from '../../db/schema.js';
import { authenticateUser, hashNewPassword } from './service.js';
import { LOGIN_MAX_FAILED_PASSWORDS, LOGIN_FAILED_WINDOW_MS, reserveLoginAttempt, _resetUnknownLoginAttempts } from './login-throttle.js';

const skipIntegration = !await isDbAvailable();

describe.skipIf(skipIntegration)('password sign-in throttle (integration)', () => {
  let db: ReturnType<typeof getTestDb>;
  const userId = crypto.randomUUID();
  const email = `${userId}@throttle.example.test`;

  beforeAll(async () => {
    await runMigrations();
    db = getTestDb();
    await db.insert(users).values({
      id: userId, email, passwordHash: await hashNewPassword('right-password'),
      fullName: 'Throttle', roleName: 'admin', panel: 'admin', status: 'active',
    });
  });
  afterAll(async () => { await db.delete(users).where(eq(users.id, userId)); });
  beforeEach(async () => {
    _resetUnknownLoginAttempts();
    await db.update(users).set({ loginFailedAttempts: 0, loginFailedWindowStartedAt: null }).where(eq(users.id, userId));
  });

  const attempt = (password: string) => authenticateUser(db, email, password).then(() => 'ok', (e: { code?: string }) => e.code);

  it('locks password sign-in after the allowance of wrong passwords — the right one then waits too', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_PASSWORDS; i++) {
      expect(await attempt('wrong')).toBe('INVALID_TOKEN');
    }
    expect(await attempt('wrong')).toBe('LOGIN_LOCKED');
    expect(await attempt('right-password')).toBe('LOGIN_LOCKED');
  });

  it('opens again once the window has passed', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_PASSWORDS; i++) await attempt('wrong');
    await db.update(users)
      .set({ loginFailedWindowStartedAt: new Date(Date.now() - LOGIN_FAILED_WINDOW_MS - 1000) })
      .where(eq(users.id, userId));
    expect(await attempt('right-password')).toBe('ok');
  });

  it('a right password gives back only its own attempt', async () => {
    for (let i = 0; i < 4; i++) await attempt('wrong');
    expect(await attempt('right-password')).toBe('ok');
    const [row] = await db.select({ n: users.loginFailedAttempts }).from(users).where(eq(users.id, userId));
    expect(row!.n).toBe(4);
  });

  it('parallel guesses cannot exceed the allowance', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: LOGIN_MAX_FAILED_PASSWORDS + 15 }, () => reserveLoginAttempt(db, userId)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(LOGIN_MAX_FAILED_PASSWORDS);
  });

  it('an address with no account locks the same way, so the lock-out does not reveal accounts', async () => {
    const nobody = `nobody-${userId}@throttle.example.test`;
    const unknown = (p: string) => authenticateUser(db, nobody, p).then(() => 'ok', (e: { code?: string }) => e.code);
    for (let i = 0; i < LOGIN_MAX_FAILED_PASSWORDS; i++) expect(await unknown('x')).toBe('INVALID_TOKEN');
    expect(await unknown('x')).toBe('LOGIN_LOCKED');
  });

  it('a wrong password for an unknown address costs about as much time as for a real one', async () => {
    const time = async (fn: () => Promise<unknown>) => { const t = performance.now(); await fn(); return performance.now() - t; };
    await attempt('warm-up');
    const known = await time(() => attempt('wrong'));
    const unknown = await time(() => authenticateUser(db, `ghost-${userId}@throttle.example.test`, 'wrong').catch(() => undefined));
    // bcrypt at cost 12 dominates both; without the dummy compare the
    // unknown address answered in well under a tenth of the time.
    expect(unknown).toBeGreaterThan(known * 0.5);
  });
});
