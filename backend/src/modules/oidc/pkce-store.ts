/**
 * Postgres-backed OIDC flow state (state → PKCE verifier, return URL, provider,
 * browser binding). Previously an in-memory per-replica Map, which broke the
 * OIDC flow whenever /authorize and /callback landed on different platform-api
 * pods. See migrations 0086_oidc_pkce_state.sql and 0202_login_handoff_codes.sql.
 */
import { eq, lt } from 'drizzle-orm';
import { oidcPkceState } from '../../db/schema.js';
import type { Database } from '../../db/index.js';

export interface PkceEntry {
  codeVerifier: string;
  frontendRedirect: string;
  providerId: string;
  /** sha256 of the binding cookie set at /authorize; null on rows from before it existed. */
  browserBindingHash: string | null;
  expiresAt: number;
}

// Postgres-backed PKCE state store. Previously this was an in-memory
// per-replica Map, which broke the OIDC flow whenever /authorize and
// /callback landed on different platform-api pods (the second pod had
// no record of the state). See migration 0086_oidc_pkce_state.sql.
export const pkceStore = {
  async set(db: Database, state: string, entry: PkceEntry): Promise<void> {
    await db.insert(oidcPkceState).values({
      state,
      codeVerifier: entry.codeVerifier,
      frontendRedirect: entry.frontendRedirect,
      providerId: entry.providerId,
      browserBindingHash: entry.browserBindingHash,
      expiresAt: new Date(entry.expiresAt),
    });
  },
  async get(db: Database, state: string): Promise<PkceEntry | undefined> {
    const [row] = await db.select().from(oidcPkceState).where(eq(oidcPkceState.state, state)).limit(1);
    if (!row) return undefined;
    if (row.expiresAt.getTime() < Date.now()) return undefined;
    return {
      codeVerifier: row.codeVerifier,
      frontendRedirect: row.frontendRedirect,
      providerId: row.providerId,
      browserBindingHash: row.browserBindingHash ?? null,
      expiresAt: row.expiresAt.getTime(),
    };
  },
  async delete(db: Database, state: string): Promise<void> {
    await db.delete(oidcPkceState).where(eq(oidcPkceState.state, state));
  },
  async pruneExpired(db: Database): Promise<void> {
    await db.delete(oidcPkceState).where(lt(oidcPkceState.expiresAt, new Date()));
  },
};

