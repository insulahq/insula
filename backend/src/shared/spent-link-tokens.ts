/**
 * Single use for a stateless signed link (a bundle download): the first use
 * records the token's hash; a second use, on any replica, finds it and is
 * refused. Rows outlive the link by a little and are then pruned.
 */
import crypto from 'node:crypto';
import { lt } from 'drizzle-orm';
import type { Database } from '../db/index.js';
import { spentLinkTokens } from '../db/schema.js';

const PRUNE_GRACE_MS = 60_000;

/** True when this is the token's first use; false when it was used before. */
export async function claimLinkToken(db: Database, token: string, expiresAtMs: number, nowMs: number = Date.now()): Promise<boolean> {
  await db.delete(spentLinkTokens).where(lt(spentLinkTokens.expiresAt, new Date(nowMs - PRUNE_GRACE_MS)));
  const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
  const rows = await db.insert(spentLinkTokens)
    .values({ tokenHash, expiresAt: new Date(Math.max(expiresAtMs, nowMs)) })
    .onConflictDoNothing()
    .returning({ tokenHash: spentLinkTokens.tokenHash });
  return rows.length === 1;
}

