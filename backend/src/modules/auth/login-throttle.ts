/**
 * Password sign-in throttle, per account.
 *
 * The route's rate limit is per client address, so guesses spread across
 * many addresses (or IPv6 addresses, one per guess) were never slowed down.
 * This counts failed passwords per account, whichever address they come
 * from: LOGIN_MAX_FAILED_PASSWORDS per LOGIN_FAILED_WINDOW_MS, then password
 * sign-in for that account waits out the window (passkey and SSO sign-in do
 * not). An attempt is reserved atomically BEFORE the password is checked, so
 * parallel guesses serialise on the row lock; a right password gives back
 * only its own attempt, so the owner signing in cannot refresh a guesser's
 * allowance (the step-up scheme, step-up-service.ts).
 *
 * An address with no account is counted the same way, in memory, so the
 * lock-out answer never tells a guesser whether an account exists.
 */
import { and, eq, sql } from 'drizzle-orm';
import bcrypt from 'bcrypt';
import { LRUCache } from 'lru-cache';
import type { Database } from '../../db/index.js';
import { users } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';

export const LOGIN_MAX_FAILED_PASSWORDS = 10;
export const LOGIN_FAILED_WINDOW_MS = 15 * 60 * 1000;

function lockedError(retryAfterSeconds: number): ApiError {
  return new ApiError(
    'LOGIN_LOCKED',
    'Too many wrong passwords for this account. Wait a few minutes, or sign in with a passkey or SSO.',
    429,
    { retry_after: Math.max(1, retryAfterSeconds) },
  );
}

/** Take one attempt from the account's allowance; throws LOGIN_LOCKED when there is none. */
export async function reserveLoginAttempt(db: Database, userId: string, nowMs: number = Date.now()): Promise<void> {
  const now = new Date(nowMs);
  const windowFloor = new Date(nowMs - LOGIN_FAILED_WINDOW_MS);
  const windowOver = sql`(${users.loginFailedWindowStartedAt} IS NULL OR ${users.loginFailedWindowStartedAt} < ${windowFloor})`;
  const rows = await db.update(users).set({
    loginFailedAttempts: sql`CASE WHEN ${windowOver} THEN 1 ELSE ${users.loginFailedAttempts} + 1 END`,
    loginFailedWindowStartedAt: sql`CASE WHEN ${windowOver} THEN ${now} ELSE ${users.loginFailedWindowStartedAt} END`,
  }).where(and(
    eq(users.id, userId),
    sql`(${windowOver} OR ${users.loginFailedAttempts} < ${LOGIN_MAX_FAILED_PASSWORDS})`,
  )).returning({ id: users.id });
  if (rows.length === 1) return;
  const [row] = await db
    .select({ start: users.loginFailedWindowStartedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const start = row?.start?.getTime() ?? nowMs;
  throw lockedError(Math.ceil((start + LOGIN_FAILED_WINDOW_MS - nowMs) / 1000));
}

/** A right password gives back the attempt it used — only that one. */
export async function returnLoginAttempt(db: Database, userId: string): Promise<void> {
  await db.update(users).set({
    loginFailedAttempts: sql`GREATEST(${users.loginFailedAttempts} - 1, 0)`,
  }).where(eq(users.id, userId));
}

// Unknown addresses: same allowance, in memory per replica.
const unknownAttempts = new LRUCache<string, { count: number; startMs: number }>({ max: 10_000 });

export function reserveUnknownLoginAttempt(email: string, nowMs: number = Date.now()): void {
  const entry = unknownAttempts.get(email);
  if (!entry || entry.startMs < nowMs - LOGIN_FAILED_WINDOW_MS) {
    unknownAttempts.set(email, { count: 1, startMs: nowMs });
    return;
  }
  if (entry.count >= LOGIN_MAX_FAILED_PASSWORDS) {
    throw lockedError(Math.ceil((entry.startMs + LOGIN_FAILED_WINDOW_MS - nowMs) / 1000));
  }
  unknownAttempts.set(email, { count: entry.count + 1, startMs: entry.startMs });
}

/** Tests only. */
export function _resetUnknownLoginAttempts(): void {
  unknownAttempts.clear();
}

// A real bcrypt hash at the cost new passwords get, compared against when
// there is no account (or no password): the answer then takes as long as a
// wrong password, so timing does not tell which addresses have accounts.
let dummyHash: Promise<string> | null = null;

export async function spendPasswordCheck(password: string): Promise<void> {
  dummyHash ??= bcrypt.hash('no-account-placeholder', 12);
  await bcrypt.compare(password, await dummyHash);
}
