/**
 * Who an OIDC sign-in may become.
 *
 * The (issuer, subject) match is the identity; an e-mail match is a claim the
 * IdP makes about a person, and linking on it is an account takeover unless
 * the IdP vouches for the address. These tests pin the rules the callback
 * relies on: verified e-mail for linking and for joining a tenant, no
 * cross-provider re-linking while the first provider is enabled, never a
 * super_admin from provisioning, and ID tokens that name this provider.
 */
import { describe, it, expect, vi } from 'vitest';
import { users, tenants, oidcProviders } from '../../db/schema.js';
import {
  findOrCreateOidcUser, assertIdTokenClaims, isEmailVerifiedClaim, provisionedRole,
} from './service.js';

type Row = Record<string, unknown>;

/** Bound values of a Drizzle condition (eq() Params and raw sql strings). */
function paramValues(node: unknown, out: unknown[], depth = 0, seen = new Set<unknown>()): void {
  if (node == null || depth > 20) return;
  if (Array.isArray(node)) {
    for (const n of node) {
      if (typeof n === 'string') out.push(n);
      else paramValues(n, out, depth + 1, seen);
    }
    return;
  }
  if (typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  const o = node as Record<string, unknown>;
  if ('value' in o && (typeof o.value === 'string' || typeof o.value === 'number')) out.push(o.value);
  for (const k of Object.keys(o)) {
    if (k === 'table' || k === 'value') continue;
    paramValues(o[k], out, depth + 1, seen);
  }
}

function thenable(result: unknown[]) {
  const p = Promise.resolve(result) as Promise<unknown[]> & { orderBy: () => unknown; limit: () => unknown };
  p.orderBy = () => p;
  p.limit = () => p;
  return p;
}

interface World {
  readonly users?: Row[];
  readonly tenants?: Row[];
  readonly providers?: Row[];
}

/** A db whose SELECTs answer from `world`; records UPDATEs and INSERTs. */
function makeDb(world: World) {
  const updates: Row[] = [];
  const inserts: Array<{ table: unknown; values: Row }> = [];
  const select = vi.fn().mockImplementation(() => ({
    from: (table: unknown) => ({
      where: (cond: unknown) => {
        const vals: unknown[] = [];
        paramValues(cond, vals);
        if (table === users) {
          return thenable((world.users ?? []).filter((u) => {
            // (iss, sub, panel) lookup or lower(email) + panel lookup, or by id.
            if (vals.includes(u.id)) return true;
            const bySubject = vals.includes(u.oidcSubject) && vals.includes(u.oidcIssuer) && vals.includes(u.panel);
            const byEmail = typeof u.email === 'string' && vals.includes((u.email as string).toLowerCase()) && vals.includes(u.panel);
            return bySubject || byEmail;
          }));
        }
        if (table === tenants) {
          return thenable((world.tenants ?? []).filter((t) => vals.includes((t.primaryEmail as string).toLowerCase())));
        }
        if (table === oidcProviders) {
          return thenable((world.providers ?? []).filter((p) => p.enabled === 1));
        }
        return thenable([]);
      },
    }),
  }));
  const update = vi.fn().mockImplementation(() => ({
    set: (values: Row) => {
      updates.push(values);
      return { where: vi.fn().mockResolvedValue(undefined) };
    },
  }));
  const insert = vi.fn().mockImplementation((table: unknown) => ({
    values: (values: Row) => {
      inserts.push({ table, values });
      if (table === users) (world.users as Row[] | undefined)?.push(values);
      return Promise.resolve(undefined);
    },
  }));
  return { db: { select, update, insert } as unknown as Parameters<typeof findOrCreateOidcUser>[0], updates, inserts };
}

const provider = (overrides: Row = {}) => ({
  id: 'prov-1',
  displayName: 'Corp IdP',
  issuerUrl: 'https://idp.example.test',
  clientId: 'insula',
  clientSecretEncrypted: 'x',
  panelScope: 'admin' as const,
  enabled: 1,
  backchannelLogoutEnabled: 0,
  autoProvision: 0,
  defaultRole: null as string | null,
  trustUnverifiedEmail: 0,
  additionalClaims: null as string[] | null,
  discoveryMetadata: null as Record<string, unknown> | null,
  displayOrder: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
}) as unknown as Parameters<typeof findOrCreateOidcUser>[2];

const claims = (overrides: Row = {}) => ({
  sub: 'sub-attacker',
  iss: 'https://idp.example.test',
  aud: 'insula',
  exp: 9_999_999_999,
  iat: 1_000_000_000,
  email: 'ops@example.test',
  ...overrides,
}) as unknown as Parameters<typeof findOrCreateOidcUser>[1];

const operator = (overrides: Row = {}): Row => ({
  id: 'u-ops', email: 'ops@example.test', panel: 'admin', roleName: 'super_admin',
  tenantId: null, status: 'active', oidcIssuer: null, oidcSubject: null, emailVerifiedAt: null,
  ...overrides,
});

describe('linking an OIDC sign-in to an existing account by e-mail', () => {
  it('refuses an address the IdP has not verified — no takeover by registering "ops@…"', async () => {
    const { db, updates } = makeDb({ users: [operator()] });
    await expect(findOrCreateOidcUser(db, claims(), provider()))
      .rejects.toMatchObject({ code: 'OIDC_EMAIL_NOT_VERIFIED', status: 403 });
    expect(updates).toHaveLength(0);
  });

  it('refuses email_verified: false the same way', async () => {
    const { db } = makeDb({ users: [operator()] });
    await expect(findOrCreateOidcUser(db, claims({ email_verified: false }), provider()))
      .rejects.toMatchObject({ code: 'OIDC_EMAIL_NOT_VERIFIED' });
  });

  it('links when the IdP verified the address', async () => {
    const { db, updates } = makeDb({ users: [operator()] });
    const result = await findOrCreateOidcUser(db, claims({ email_verified: true }), provider());
    expect(result.id).toBe('u-ops');
    expect(updates[0]).toMatchObject({ oidcIssuer: 'https://idp.example.test', oidcSubject: 'sub-attacker' });
  });

  it('accepts the string "true" some IdPs send', async () => {
    const { db } = makeDb({ users: [operator()] });
    const result = await findOrCreateOidcUser(db, claims({ email_verified: 'true' }), provider());
    expect(result.id).toBe('u-ops');
  });

  it('links an unverified address only when the provider is set to trust it', async () => {
    const { db } = makeDb({ users: [operator()] });
    const result = await findOrCreateOidcUser(db, claims(), provider({ trustUnverifiedEmail: 1 }));
    expect(result.id).toBe('u-ops');
  });

  it('does not re-link an account another ENABLED provider already owns', async () => {
    const linked = operator({ oidcIssuer: 'https://first-idp.example.test', oidcSubject: 'sub-real' });
    const { db, updates } = makeDb({
      users: [linked],
      providers: [
        { issuerUrl: 'https://first-idp.example.test', discovery: null, enabled: 1 },
        { issuerUrl: 'https://idp.example.test', discovery: null, enabled: 1 },
      ],
    });
    await expect(findOrCreateOidcUser(db, claims({ email_verified: true }), provider()))
      .rejects.toMatchObject({ code: 'OIDC_ACCOUNT_LINKED', status: 403 });
    expect(updates).toHaveLength(0);
  });

  it('re-links after a migration away from a provider that is no longer enabled', async () => {
    const linked = operator({ oidcIssuer: 'https://retired-idp.example.test', oidcSubject: 'sub-old' });
    const { db, updates } = makeDb({
      users: [linked],
      providers: [{ issuerUrl: 'https://idp.example.test', discovery: null, enabled: 1 }],
    });
    const result = await findOrCreateOidcUser(db, claims({ email_verified: true }), provider());
    expect(result.id).toBe('u-ops');
    expect(updates[0]).toMatchObject({ oidcIssuer: 'https://idp.example.test' });
  });

  it('re-links when the SAME IdP re-created the person (new subject, verified address)', async () => {
    const linked = operator({ oidcIssuer: 'https://idp.example.test', oidcSubject: 'sub-before' });
    const { db } = makeDb({
      users: [linked],
      providers: [{ issuerUrl: 'https://idp.example.test', discovery: null, enabled: 1 }],
    });
    const result = await findOrCreateOidcUser(db, claims({ email_verified: true, sub: 'sub-after' }), provider());
    expect(result.id).toBe('u-ops');
  });
});

describe('joining a tenant by its primary e-mail', () => {
  const tenant = { id: 't-1', primaryEmail: 'owner@shop.example.test' };

  it('refuses an unverified address — no tenant_admin seat for whoever registered it', async () => {
    const { db, inserts } = makeDb({ users: [], tenants: [tenant] });
    await expect(findOrCreateOidcUser(
      db,
      claims({ email: 'owner@shop.example.test' }),
      provider({ panelScope: 'tenant' }),
    )).rejects.toMatchObject({ code: 'OIDC_EMAIL_NOT_VERIFIED' });
    expect(inserts).toHaveLength(0);
  });

  it('joins with a verified address', async () => {
    const { db, inserts } = makeDb({ users: [], tenants: [tenant] });
    await findOrCreateOidcUser(
      db,
      claims({ email: 'owner@shop.example.test', email_verified: true }),
      provider({ panelScope: 'tenant' }),
    );
    expect(inserts[0]?.values).toMatchObject({ roleName: 'tenant_admin', tenantId: 't-1' });
  });
});

describe('auto-provisioning operator accounts', () => {
  it('never provisions a super_admin, whatever the provider row says', async () => {
    const { db, inserts } = makeDb({ users: [] });
    await findOrCreateOidcUser(
      db,
      claims({ email: 'new@example.test', email_verified: true }),
      provider({ autoProvision: 1, defaultRole: 'super_admin' }),
    );
    expect(inserts[0]?.values).toMatchObject({ roleName: 'read_only', panel: 'admin' });
  });

  it('keeps an allowed default role', async () => {
    const { db, inserts } = makeDb({ users: [] });
    await findOrCreateOidcUser(
      db,
      claims({ email: 'new@example.test', email_verified: true }),
      provider({ autoProvision: 1, defaultRole: 'support' }),
    );
    expect(inserts[0]?.values).toMatchObject({ roleName: 'support' });
  });

  it('never makes an administrator of someone from a tenant provider that sends no address', async () => {
    const { db, inserts } = makeDb({ users: [] });
    await expect(findOrCreateOidcUser(
      db,
      claims({ email: undefined }),
      provider({ panelScope: 'tenant', autoProvision: 1, defaultRole: 'admin' }),
    )).rejects.toMatchObject({ code: 'OIDC_EMAIL_MISSING', status: 403 });
    expect(inserts).toHaveLength(0);
  });

  it('does not provision on an unverified address', async () => {
    const { db, inserts } = makeDb({ users: [] });
    await expect(findOrCreateOidcUser(
      db,
      claims({ email: 'new@example.test' }),
      provider({ autoProvision: 1 }),
    )).rejects.toMatchObject({ code: 'OIDC_EMAIL_NOT_VERIFIED' });
    expect(inserts).toHaveLength(0);
  });

  it('refuses an unknown identity when auto-provisioning is off', async () => {
    const { db } = makeDb({ users: [] });
    await expect(findOrCreateOidcUser(
      db,
      claims({ email: 'new@example.test', email_verified: true }),
      provider({ autoProvision: 0 }),
    )).rejects.toMatchObject({ code: 'OIDC_USER_NOT_FOUND' });
  });
});

describe('provisionedRole', () => {
  it.each([
    ['super_admin', 'read_only'], ['admin', 'admin'], ['billing', 'billing'], ['support', 'support'],
    ['read_only', 'read_only'], [null, 'read_only'], ['tenant_admin', 'read_only'], ['', 'read_only'],
  ])('%s → %s', (input, expected) => {
    expect(provisionedRole(input)).toBe(expected);
  });
});

describe('isEmailVerifiedClaim', () => {
  it.each([[true, true], ['true', true], [false, false], ['false', false], [undefined, false], [1, false]])(
    '%s → %s', (input, expected) => { expect(isEmailVerifiedClaim(input)).toBe(expected); },
  );
});

describe('assertIdTokenClaims — the ID token must be THIS provider\'s', () => {
  const expected = { issuer: 'https://idp.example.test', clientId: 'insula', nowSeconds: 2_000_000_000 };
  const good = { sub: 's', iss: 'https://idp.example.test', aud: 'insula', exp: 2_000_000_100, iat: 1 };

  it('accepts a matching token', () => {
    expect(() => assertIdTokenClaims(good as never, expected)).not.toThrow();
  });

  it('ignores a trailing-slash difference in the issuer', () => {
    expect(() => assertIdTokenClaims({ ...good, iss: 'https://idp.example.test/' } as never, expected)).not.toThrow();
  });

  it('accepts an audience array that contains the client', () => {
    expect(() => assertIdTokenClaims({ ...good, aud: ['other', 'insula'] } as never, expected)).not.toThrow();
  });

  it('rejects another issuer — a provider cannot sign someone in as another IdP\'s account', () => {
    expect(() => assertIdTokenClaims({ ...good, iss: 'https://other-idp.example.test' } as never, expected))
      .toThrow(/issuer does not match/);
  });

  it('rejects a token issued for another client', () => {
    expect(() => assertIdTokenClaims({ ...good, aud: 'someone-else' } as never, expected))
      .toThrow(/not issued for this client/);
  });

  it('rejects an expired token (beyond the clock-skew allowance)', () => {
    expect(() => assertIdTokenClaims({ ...good, exp: 1_999_999_000 } as never, expected)).toThrow(/expired/);
  });

  it('rejects a token without a subject', () => {
    expect(() => assertIdTokenClaims({ ...good, sub: '' } as never, expected)).toThrow(/no subject/);
  });
});
