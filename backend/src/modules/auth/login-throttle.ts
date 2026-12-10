/**
 * Password sign-in throttle, in two tiers.
 *
 * Per account and source (an IPv6 /64, like the route rate limit):
 * LOGIN_MAX_FAILED_PER_SOURCE wrong passwords per LOGIN_FAILED_WINDOW_MS,
 * then that source waits out the window for that account. One guesser can
 * therefore never lock the owner out — the owner signs in from another
 * address.
 *
 * Per account, whichever source: LOGIN_MAX_FAILED_PER_ACCOUNT. This is what
 * bounds guesses spread across many addresses; it is set high enough that
 * only such a distributed attack reaches it. Then password sign-in for the
 * account waits out the window for everyone (passkey and SSO sign-in do not).
 *
 * The account tier lives on the users row, so it holds across API replicas;
 * an attempt is reserved atomically BEFORE the password is checked, so
 * parallel guesses serialise on the row lock. The source tier is in memory
 * per replica: at most LOGIN_MAX_FAILED_PER_SOURCE times the replica count,
 * which stays below the account tier. A right password gives back only its
 * own attempt in both tiers, so the owner signing in cannot refresh a
 * guesser's allowance (the step-up scheme, step-up-service.ts).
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

export const LOGIN_MAX_FAILED_PER_SOURCE = 10;
export const LOGIN_MAX_FAILED_PER_ACCOUNT = 100;
export const LOGIN_FAILED_WINDOW_MS = 15 * 60 * 1000;

function lockedError(retryAfterSeconds: number): ApiError {
  return new ApiError(
    'LOGIN_LOCKED',
    'Too many wrong passwords for this account. Wait a few minutes, or sign in with a passkey or SSO.',
    429,
    { retry_after: Math.max(1, retryAfterSeconds) },
  );
}

/** A fixed-window failure count per key, in memory. */
class WindowCounter {
  private readonly entries = new LRUCache<string, { count: number; startMs: number }>({ max: 50_000 });

  constructor(private readonly max: number) {}

  /** Take one attempt; throws LOGIN_LOCKED when the key has none left. */
  reserve(key: string, nowMs: number): void {
    const entry = this.entries.get(key);
    if (!entry || entry.startMs < nowMs - LOGIN_FAILED_WINDOW_MS) {
      this.entries.set(key, { count: 1, startMs: nowMs });
      return;
    }
    if (entry.count >= this.max) {
      throw lockedError(Math.ceil((entry.startMs + LOGIN_FAILED_WINDOW_MS - nowMs) / 1000));
    }
    this.entries.set(key, { count: entry.count + 1, startMs: entry.startMs });
  }

  giveBack(key: string): void {
    const entry = this.entries.get(key);
    if (entry && entry.count > 0) this.entries.set(key, { count: entry.count - 1, startMs: entry.startMs });
  }

  clear(): void {
    this.entries.clear();
  }
}

const perSource = new WindowCounter(LOGIN_MAX_FAILED_PER_SOURCE);
const sourceKey = (subject: string, source: string) => `${subject}\u0000${source}`;

/**
 * Take one attempt from the account's allowance, for this source and for the
 * account; throws LOGIN_LOCKED when either has none left.
 */
export async function reserveLoginAttempt(
  db: Database, userId: string, source: string, nowMs: number = Date.now(),
): Promise<void> {
  perSource.reserve(sourceKey(userId, source), nowMs);
  const now = new Date(nowMs);
  const windowFloor = new Date(nowMs - LOGIN_FAILED_WINDOW_MS);
  const windowOver = sql`(${users.loginFailedWindowStartedAt} IS NULL OR ${users.loginFailedWindowStartedAt} < ${windowFloor})`;
  const rows = await db.update(users).set({
    loginFailedAttempts: sql`CASE WHEN ${windowOver} THEN 1 ELSE ${users.loginFailedAttempts} + 1 END`,
    loginFailedWindowStartedAt: sql`CASE WHEN ${windowOver} THEN ${now} ELSE ${users.loginFailedWindowStartedAt} END`,
  }).where(and(
    eq(users.id, userId),
    sql`(${windowOver} OR ${users.loginFailedAttempts} < ${LOGIN_MAX_FAILED_PER_ACCOUNT})`,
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

/** A right password gives back the attempt it used — only that one, in both tiers. */
export async function returnLoginAttempt(db: Database, userId: string, source: string): Promise<void> {
  perSource.giveBack(sourceKey(userId, source));
  await db.update(users).set({
    loginFailedAttempts: sql`GREATEST(${users.loginFailedAttempts} - 1, 0)`,
  }).where(eq(users.id, userId));
}

// Unknown addresses: the same two tiers, both in memory per replica.
const unknownPerSource = new WindowCounter(LOGIN_MAX_FAILED_PER_SOURCE);
const unknownPerAccount = new WindowCounter(LOGIN_MAX_FAILED_PER_ACCOUNT);

export function reserveUnknownLoginAttempt(email: string, source: string, nowMs: number = Date.now()): void {
  unknownPerSource.reserve(sourceKey(email, source), nowMs);
  unknownPerAccount.reserve(email, nowMs);
}

/** Tests only. */
export function _resetLoginAttemptCounters(): void {
  perSource.clear();
  unknownPerSource.clear();
  unknownPerAccount.clear();
}

// A real bcrypt hash at the cost new passwords get, compared against when
// there is no account (or no password): the answer then takes as long as a
// wrong password, so timing does not tell which addresses have accounts.
let dummyHash: Promise<string> | null = null;

export async function spendPasswordCheck(password: string): Promise<void> {
  dummyHash ??= bcrypt.hash('no-account-placeholder', 12);
  await bcrypt.compare(password, await dummyHash);
}
