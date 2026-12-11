/**
 * Sign-in hand-off codes: a browser that finished a sign-in on another leg
 * (the OIDC callback, an operator's "Login as tenant") receives a random
 * single-use code in its redirect URL and trades it for the session with a
 * POST. The redirect never carries a credential: the code is useless once
 * redeemed, expires within a minute, and an OIDC code is redeemable only from
 * the browser that started the flow (its binding cookie).
 *
 * Before this the redirect carried the access JWT itself
 * (`/login?token=<jwt>&user=…`) — into browser history, access logs and, for
 * the OIDC callback, to any URL the authorize request named.
 */
import crypto from 'node:crypto';
import { and, eq, gt, isNull, lt } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { loginHandoffCodes } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';

export type HandoffPurpose = 'oidc' | 'impersonation';

/** Long enough for a redirect and one POST; short enough to be worthless in a log. */
export const HANDOFF_TTL_SECONDS = 60;

export interface HandoffInput {
  readonly purpose: HandoffPurpose;
  readonly userId: string;
  readonly impersonatorId?: string;
  readonly tenantId?: string;
  /** The browser-binding cookie (name + value) the code must be redeemed with. */
  readonly binding?: { readonly cookieName: string; readonly valueHash: string };
}

export interface HandoffRecord {
  readonly purpose: HandoffPurpose;
  readonly userId: string;
  readonly impersonatorId: string | null;
  readonly tenantId: string | null;
}

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Constant-time comparison of two hex digests of equal, known length. */
export function hashesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && ab.length > 0 && crypto.timingSafeEqual(ab, bb);
}

/** A code shaped like one we issue: 43 base64url characters (32 random bytes). */
export function isWellFormedHandoffCode(code: unknown): code is string {
  return typeof code === 'string' && /^[A-Za-z0-9_-]{43}$/.test(code);
}

export async function createHandoffCode(db: Database, input: HandoffInput): Promise<string> {
  const code = crypto.randomBytes(32).toString('base64url');
  await db.insert(loginHandoffCodes).values({
    codeHash: sha256Hex(code),
    purpose: input.purpose,
    userId: input.userId,
    impersonatorId: input.impersonatorId ?? null,
    tenantId: input.tenantId ?? null,
    bindingHash: input.binding?.valueHash ?? null,
    bindingCookie: input.binding?.cookieName ?? null,
    expiresAt: new Date(Date.now() + HANDOFF_TTL_SECONDS * 1000),
  });
  return code;
}

function invalidHandoff(): ApiError {
  // One answer for unknown, expired, used, wrong purpose and wrong browser:
  // the caller learns nothing about which it was.
  return new ApiError(
    'SIGN_IN_LINK_INVALID',
    'This sign-in link is invalid or has expired. Sign in again.',
    401,
  );
}

/**
 * Redeem a code exactly once. `readCookie` returns a cookie of the requesting
 * browser by name; a code bound to a cookie is redeemed only when that cookie
 * carries the bound value. Throws 401 SIGN_IN_LINK_INVALID otherwise.
 */
export async function consumeHandoffCode(
  db: Database,
  code: unknown,
  purpose: HandoffPurpose,
  readCookie: (name: string) => string | undefined,
): Promise<HandoffRecord> {
  if (!isWellFormedHandoffCode(code)) throw invalidHandoff();
  const codeHash = sha256Hex(code);
  const now = new Date();

  const [row] = await db.select().from(loginHandoffCodes)
    .where(and(
      eq(loginHandoffCodes.codeHash, codeHash),
      eq(loginHandoffCodes.purpose, purpose),
      isNull(loginHandoffCodes.consumedAt),
      gt(loginHandoffCodes.expiresAt, now),
    ))
    .limit(1);
  if (!row) throw invalidHandoff();

  if (row.bindingHash) {
    const presented = row.bindingCookie ? readCookie(row.bindingCookie) : undefined;
    if (!presented || !hashesEqual(sha256Hex(presented), row.bindingHash)) throw invalidHandoff();
  }

  // The claim is the UPDATE: of two concurrent redemptions only one row comes back.
  const claimed = await db.update(loginHandoffCodes)
    .set({ consumedAt: now })
    .where(and(eq(loginHandoffCodes.codeHash, codeHash), isNull(loginHandoffCodes.consumedAt)))
    .returning({ codeHash: loginHandoffCodes.codeHash });
  if (claimed.length !== 1) throw invalidHandoff();

  return {
    purpose: row.purpose,
    userId: row.userId,
    impersonatorId: row.impersonatorId,
    tenantId: row.tenantId,
  };
}

/** Drop codes past their expiry (used or not); they can no longer be redeemed. */
export async function pruneHandoffCodes(db: Database): Promise<void> {
  await db.delete(loginHandoffCodes).where(lt(loginHandoffCodes.expiresAt, new Date()));
}

/** Read one cookie from a raw Cookie header. */
export function readCookieFromHeader(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const pair of header.split(';')) {
    const eqAt = pair.indexOf('=');
    if (eqAt === -1) continue;
    if (pair.slice(0, eqAt).trim() !== name) continue;
    const value = pair.slice(eqAt + 1).trim();
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}
