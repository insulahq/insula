import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import crypto from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { getTestDb, runMigrations, isDbAvailable } from '../test-helpers/db.js';
import { spentLinkTokens } from '../db/schema.js';
import { claimLinkToken } from './spent-link-tokens.js';

const skipIntegration = !await isDbAvailable();
const hash = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

describe.skipIf(skipIntegration)('single-use links (integration)', () => {
  let db: ReturnType<typeof getTestDb>;
  const prefix = `t-${crypto.randomUUID()}`;

  beforeAll(async () => { await runMigrations(); db = getTestDb(); });
  afterAll(async () => {
    const ours = ['a', 'b', 'c', 'old', 'live', 'trigger'].map((s) => hash(`${prefix}-${s}`));
    await db.delete(spentLinkTokens).where(inArray(spentLinkTokens.tokenHash, ours));
  });

  it('the first use claims the link; a second is refused', async () => {
    const token = `${prefix}-a`;
    expect(await claimLinkToken(db, token, Date.now() + 300_000)).toBe(true);
    expect(await claimLinkToken(db, token, Date.now() + 300_000)).toBe(false);
  });

  it('stores only the hash', async () => {
    const token = `${prefix}-b`;
    await claimLinkToken(db, token, Date.now() + 300_000);
    const rows = await db.select().from(spentLinkTokens).where(eq(spentLinkTokens.tokenHash, hash(token)));
    expect(rows).toHaveLength(1);
    const raw = await db.select().from(spentLinkTokens).where(eq(spentLinkTokens.tokenHash, token));
    expect(raw).toHaveLength(0);
  });

  it('parallel uses of one link: exactly one wins', async () => {
    const token = `${prefix}-c`;
    const results = await Promise.all(Array.from({ length: 8 }, () => claimLinkToken(db, token, Date.now() + 300_000)));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it('prunes rows whose link expired, without touching live ones', async () => {
    const now = Date.now();
    await claimLinkToken(db, `${prefix}-old`, now - 10 * 60_000, now - 10 * 60_000);
    await claimLinkToken(db, `${prefix}-live`, now + 300_000, now);
    await claimLinkToken(db, `${prefix}-trigger`, now + 300_000, now);
    const old = await db.select().from(spentLinkTokens).where(eq(spentLinkTokens.tokenHash, hash(`${prefix}-old`)));
    const live = await db.select().from(spentLinkTokens).where(eq(spentLinkTokens.tokenHash, hash(`${prefix}-live`)));
    expect(old).toHaveLength(0);
    expect(live).toHaveLength(1);
  });
});
