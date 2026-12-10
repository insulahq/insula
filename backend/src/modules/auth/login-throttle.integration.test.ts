import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import { eq } from 'drizzle-orm';
import { getTestDb, runMigrations, isDbAvailable } from '../../test-helpers/db.js';
import { users } from '../../db/schema.js';
import { authenticateUser, hashNewPassword } from './service.js';
import {
  LOGIN_MAX_FAILED_PER_SOURCE, LOGIN_MAX_FAILED_PER_ACCOUNT, LOGIN_FAILED_WINDOW_MS, reserveLoginAttempt, _resetLoginAttemptCounters,
} from './login-throttle.js';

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
    _resetLoginAttemptCounters();
    await db.update(users).set({ loginFailedAttempts: 0, loginFailedWindowStartedAt: null }).where(eq(users.id, userId));
  });

  const attempt = (password: string, source = 'source-a') =>
    authenticateUser(db, email, password, source).then(() => 'ok', (e: { code?: string }) => e.code);

  it('locks one source out after its allowance — the right password from it then waits too', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_PER_SOURCE; i++) {
      expect(await attempt('wrong')).toBe('INVALID_TOKEN');
    }
    expect(await attempt('wrong')).toBe('LOGIN_LOCKED');
    expect(await attempt('right-password')).toBe('LOGIN_LOCKED');
  });

  it('a guesser locked out does not lock out the owner signing in from another address', async () => {
    for (let i = 0; i <= LOGIN_MAX_FAILED_PER_SOURCE; i++) await attempt('wrong', 'guesser');
    expect(await attempt('wrong', 'guesser')).toBe('LOGIN_LOCKED');
    expect(await attempt('right-password', 'owner')).toBe('ok');
  });

  it('locks the account for every source once guesses spread over many sources reach the account allowance', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_PER_ACCOUNT; i++) {
      expect(await attempt('wrong', `spread-${i}`)).toBe('INVALID_TOKEN');
    }
    expect(await attempt('wrong', 'fresh-source')).toBe('LOGIN_LOCKED');
    expect(await attempt('right-password', 'owner')).toBe('LOGIN_LOCKED');
  });

  it('opens again once the window has passed', async () => {
    for (let i = 0; i < LOGIN_MAX_FAILED_PER_ACCOUNT; i++) await attempt('wrong', `spread-${i}`);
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
      Array.from({ length: LOGIN_MAX_FAILED_PER_ACCOUNT + 15 }, (_, i) => reserveLoginAttempt(db, userId, `parallel-${i}`)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(LOGIN_MAX_FAILED_PER_ACCOUNT);
  });

  it('an address with no account locks the same way, so the lock-out does not reveal accounts', async () => {
    const nobody = `nobody-${userId}@throttle.example.test`;
    const unknown = (p: string, source = 'source-a') =>
      authenticateUser(db, nobody, p, source).then(() => 'ok', (e: { code?: string }) => e.code);
    for (let i = 0; i < LOGIN_MAX_FAILED_PER_SOURCE; i++) expect(await unknown('x')).toBe('INVALID_TOKEN');
    expect(await unknown('x')).toBe('LOGIN_LOCKED');
    expect(await unknown('x', 'source-b')).toBe('INVALID_TOKEN');
    for (let i = 1; i < LOGIN_MAX_FAILED_PER_ACCOUNT - LOGIN_MAX_FAILED_PER_SOURCE; i++) await unknown('x', `spread-${i}`);
    expect(await unknown('x', 'fresh-source')).toBe('LOGIN_LOCKED');
  });

  it('a wrong password for an unknown address costs about as much time as for a real one', async () => {
    const time = async (fn: () => Promise<unknown>) => { const t = performance.now(); await fn(); return performance.now() - t; };
    await attempt('warm-up');
    const known = await time(() => attempt('wrong'));
    const unknown = await time(() => authenticateUser(db, `ghost-${userId}@throttle.example.test`, 'wrong', 'source-a').catch(() => undefined));
    // bcrypt at cost 12 dominates both; without the dummy compare the
    // unknown address answered in well under a tenth of the time.
    expect(unknown).toBeGreaterThan(known * 0.5);
  });
});
