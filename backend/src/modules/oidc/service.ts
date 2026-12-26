import { presentOidcProvider } from './present.js';
import { spendPasswordCheck } from '../auth/login-throttle.js';
import { eq, and, asc, sql } from 'drizzle-orm';
import type { CreateOidcProviderInput } from '@insula/api-contracts';
import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { oidcProviders, oidcGlobalSettings, users, tenants, hostingPlans, regions } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';
import { encrypt, decrypt } from './crypto.js';
import type { Database } from '../../db/index.js';
import { createTenant } from '../tenants/service.js';
import { normalizeEmail } from '../../lib/email-normalize.js';
import type { ProxyPanel } from './panel-proxy-names.js';

// ─── OIDC Discovery ──────────────────────────────────────────────────────────

interface OidcDiscovery {
  readonly issuer: string;
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly userinfo_endpoint?: string;
  readonly jwks_uri: string;
  readonly end_session_endpoint?: string;
  readonly backchannel_logout_supported?: boolean;
}

interface Jwks { readonly keys: readonly Record<string, unknown>[]; }

export async function fetchDiscovery(issuerUrl: string): Promise<OidcDiscovery> {
  const url = `${issuerUrl.replace(/\/$/, '')}/.well-known/openid-configuration`;
  // Wrap the entire fetch in try/catch so network-level errors (DNS,
  // TLS, connect-refused, timeout) surface as OIDC_DISCOVERY_FAILED 502
  // with the underlying reason. Without this, raw fetch() throws an
  // unwrapped TypeError that the global error handler maps to a
  // generic INTERNAL_SERVER_ERROR 500 — losing the actual cause.
  // staging: pod-egress to Dex's public URL
  // failed at create-provider time, leaving the operator with no
  // diagnostic info.
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' } });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ApiError(
      'OIDC_DISCOVERY_FAILED',
      `Failed to fetch OIDC discovery from ${url}: ${detail}`,
      502,
    );
  }
  if (!res.ok) {
    throw new ApiError('OIDC_DISCOVERY_FAILED', `Failed to fetch OIDC discovery: ${res.status} ${res.statusText}`, 502);
  }
  return res.json() as Promise<OidcDiscovery>;
}

async function fetchJwks(jwksUri: string): Promise<Jwks> {
  let res: Response;
  try {
    res = await fetch(jwksUri, { headers: { Accept: 'application/json' } });
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ApiError('OIDC_JWKS_FAILED', `Failed to fetch JWKS from ${jwksUri}: ${detail}`, 502);
  }
  if (!res.ok) throw new ApiError('OIDC_JWKS_FAILED', `Failed to fetch JWKS: ${res.status}`, 502);
  return res.json() as Promise<Jwks>;
}

// ─── Global Settings ─────────────────────────────────────────────────────────

export function generateBreakGlassPath(): string {
  return `bg-${crypto.randomBytes(16).toString('hex')}`;
}

export function generateCookieSecret(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export async function getGlobalSettings(db: Database) {
  const rows = await db.select().from(oidcGlobalSettings);
  if (rows.length === 0) {
    return {
      disableLocalAuthAdmin: false,
      disableLocalAuthTenant: false,
      hasBreakGlassSecret: false,
      protectAdminViaProxy: false,
      protectTenantViaProxy: false,
      breakGlassPath: null as string | null,
      proxyAdminProviderId: null as string | null,
      proxyTenantProviderId: null as string | null,
    };
  }
  const row = rows[0];
  return {
    disableLocalAuthAdmin: Boolean(row.disableLocalAuthAdmin),
    disableLocalAuthTenant: Boolean(row.disableLocalAuthTenant),
    hasBreakGlassSecret: Boolean(row.breakGlassSecretHash),
    protectAdminViaProxy: row.protectAdminViaProxy === 1,
    protectTenantViaProxy: row.protectTenantViaProxy === 1,
    breakGlassPath: row.breakGlassPath ?? null,
    proxyAdminProviderId: row.proxyAdminProviderId ?? null,
    proxyTenantProviderId: row.proxyTenantProviderId ?? null,
  };
}

export interface SaveGlobalSettingsInput {
  readonly disable_local_auth_admin?: boolean;
  readonly disable_local_auth_tenant?: boolean;
  readonly break_glass_secret?: string;
  readonly protect_admin_via_proxy?: boolean;
  readonly protect_client_via_proxy?: boolean;
  /** Symmetric counterpart of `protect_admin_via_proxy`; same target column. */
  readonly protect_tenant_via_proxy?: boolean;
  readonly proxy_protect_admin?: boolean;
  readonly proxy_protect_tenant?: boolean;
  readonly break_glass_path?: string | null;
  readonly proxy_admin_provider_id?: string | null;
  readonly proxy_tenant_provider_id?: string | null;
}

export async function saveGlobalSettings(db: Database, input: SaveGlobalSettingsInput, encryptionKey: string) {
  const rows = await db.select().from(oidcGlobalSettings);

  const updateValues: Record<string, unknown> = {};
  if (input.disable_local_auth_admin !== undefined) updateValues.disableLocalAuthAdmin = input.disable_local_auth_admin ? 1 : 0;
  if (input.disable_local_auth_tenant !== undefined) updateValues.disableLocalAuthTenant = input.disable_local_auth_tenant ? 1 : 0;
  if (input.break_glass_secret) updateValues.breakGlassSecretHash = await bcrypt.hash(input.break_glass_secret, 12);

  // Handle proxy protection fields (accept every naming convention in use).
  //
  // `protect_tenant_via_proxy` is the SYMMETRIC counterpart of
  // `protect_admin_via_proxy` — and it is the name a caller writes by reflex
  // once they have written the admin one. It was missing here, so anyone using
  // it got a silent no-op: the field parsed (the route did not validate at all),
  // the handler never read it, and the endpoint answered 200 having changed
  // nothing. `scripts/integration-oidc-dex.sh` has been sending exactly that
  // since it was written; its tenant intent has never been honoured, and the
  // test passed because it only asserted on `breakGlassPath`.
  //
  // Surfaced by R29a adding `.strict()` to this endpoint's schema, which turned
  // the silently-ignored field into a 400.
  const adminProxy = input.protect_admin_via_proxy ?? input.proxy_protect_admin;
  const tenantProxy = input.protect_client_via_proxy
    ?? input.protect_tenant_via_proxy
    ?? input.proxy_protect_tenant;
  if (adminProxy !== undefined) {
    updateValues.protectAdminViaProxy = adminProxy ? 1 : 0;
  }
  if (tenantProxy !== undefined) {
    updateValues.protectTenantViaProxy = tenantProxy ? 1 : 0;
  }
  if (input.break_glass_path !== undefined) {
    updateValues.breakGlassPath = input.break_glass_path;
  }
  if (input.proxy_admin_provider_id !== undefined) {
    updateValues.proxyAdminProviderId = input.proxy_admin_provider_id;
  }
  if (input.proxy_tenant_provider_id !== undefined) {
    updateValues.proxyTenantProviderId = input.proxy_tenant_provider_id;
  }

  // Validate + auto-provision when disabling admin local auth
  if (input.disable_local_auth_admin) {
    // Verify at least one admin-scoped provider is enabled
    const adminProviders = await db.select().from(oidcProviders).where(and(eq(oidcProviders.panelScope, 'admin'), eq(oidcProviders.enabled, 1)));
    if (adminProviders.length === 0) {
      throw new ApiError('NO_ADMIN_PROVIDER', 'At least one enabled admin OIDC provider is required before disabling local auth', 400);
    }
    // Auto-generate break-glass path if none exists
    const hasBreakGlass = rows[0]?.breakGlassSecretHash || rows[0]?.breakGlassPath || updateValues.breakGlassPath;
    if (!hasBreakGlass) {
      updateValues.breakGlassPath = generateBreakGlassPath();
    }
  }

  // Validate: can't enable proxy protection without at least one OIDC provider for that panel
  const wantsAdminProxy = adminProxy ?? (rows[0]?.protectAdminViaProxy === 1);
  const wantsTenantProxy = tenantProxy ?? (rows[0]?.protectTenantViaProxy === 1);

  // A protected panel needs THE provider its oauth2-proxy signs in with — not
  // merely "some enabled provider exists", which is all this used to check and
  // why enabling protection on a cluster without a configured proxy saved fine
  // and took the panel down.
  if (wantsAdminProxy) {
    await assertProxyProvider(db, 'admin', input.proxy_admin_provider_id !== undefined
      ? input.proxy_admin_provider_id : rows[0]?.proxyAdminProviderId ?? null);
  }
  if (wantsTenantProxy) {
    await assertProxyProvider(db, 'tenant', input.proxy_tenant_provider_id !== undefined
      ? input.proxy_tenant_provider_id : rows[0]?.proxyTenantProviderId ?? null);
  }

  // Auto-generate break-glass path when admin proxy is enabled and no path exists
  if (wantsAdminProxy) {
    const existingPath = input.break_glass_path !== undefined ? input.break_glass_path : rows[0]?.breakGlassPath;
    if (!existingPath) {
      updateValues.breakGlassPath = generateBreakGlassPath();
    }
  }

  // Auto-generate cookie secret when proxy is enabled and none exists yet
  if (wantsAdminProxy || wantsTenantProxy) {
    const existingSecret = rows[0]?.oauth2ProxyCookieSecretEncrypted;
    if (!existingSecret) {
      updateValues.oauth2ProxyCookieSecretEncrypted = encrypt(generateCookieSecret(), encryptionKey);
    }
  }

  if (rows.length > 0) {
    await db.update(oidcGlobalSettings).set(updateValues).where(eq(oidcGlobalSettings.id, rows[0].id));
  } else {
    await db.insert(oidcGlobalSettings).values({ id: crypto.randomUUID(), ...updateValues } as typeof oidcGlobalSettings.$inferInsert);
  }

  return getGlobalSettings(db);
}

// ─── Panel proxy provider ────────────────────────────────────────────────────

export type { ProxyPanel };

const PANEL_LABEL: Record<ProxyPanel, string> = { admin: 'admin panel', tenant: 'tenant panel' };

async function assertProxyProvider(db: Database, panel: ProxyPanel, providerId: string | null): Promise<void> {
  if (!providerId) {
    throw new ApiError('PROXY_PROVIDER_REQUIRED',
      `Choose the OIDC provider the ${PANEL_LABEL[panel]}'s OAuth2 Proxy signs in with before enabling proxy protection`, 400);
  }
  const [provider] = await db.select().from(oidcProviders).where(eq(oidcProviders.id, providerId)).limit(1);
  if (!provider || provider.enabled !== 1 || provider.panelScope !== panel) {
    throw new ApiError('PROXY_PROVIDER_INVALID',
      `The OAuth2 Proxy provider for the ${PANEL_LABEL[panel]} must be an enabled ${panel} OIDC provider`, 400);
  }
}

/** Panels whose proxy protection is ON and signs in with this provider. */
async function panelsUsingProxyProvider(db: Database, providerId: string): Promise<ProxyPanel[]> {
  const settings = await getGlobalSettings(db);
  const panels: ProxyPanel[] = [];
  if (settings.protectAdminViaProxy && settings.proxyAdminProviderId === providerId) panels.push('admin');
  if (settings.protectTenantViaProxy && settings.proxyTenantProviderId === providerId) panels.push('tenant');
  return panels;
}

function proxyProviderInUse(panels: readonly ProxyPanel[], action: string): ApiError {
  const which = panels.map((p) => PANEL_LABEL[p]).join(' and ');
  return new ApiError('PROXY_PROVIDER_IN_USE',
    `This provider signs visitors in to the ${which} OAuth2 Proxy and cannot be ${action}. `
    + 'Choose another proxy provider or turn proxy protection off first.', 409);
}

/** Exported for the route: is this provider behind a live proxy (re-sync after an edit)? */
export async function isProxyProvider(db: Database, providerId: string): Promise<boolean> {
  return (await panelsUsingProxyProvider(db, providerId)).length > 0;
}

/**
 * Put the proxy fields back to an earlier snapshot. Used when enabling
 * protection fails on the cluster (the proxy never became ready): the saved
 * setting must not claim a protection that is not in place.
 */
export async function restoreProxySettings(
  db: Database,
  previous: Pick<Awaited<ReturnType<typeof getGlobalSettings>>,
    'protectAdminViaProxy' | 'protectTenantViaProxy' | 'proxyAdminProviderId' | 'proxyTenantProviderId'>,
): Promise<void> {
  const rows = await db.select().from(oidcGlobalSettings);
  if (rows.length === 0) return;
  await db.update(oidcGlobalSettings).set({
    protectAdminViaProxy: previous.protectAdminViaProxy ? 1 : 0,
    protectTenantViaProxy: previous.protectTenantViaProxy ? 1 : 0,
    proxyAdminProviderId: previous.proxyAdminProviderId,
    proxyTenantProviderId: previous.proxyTenantProviderId,
  }).where(eq(oidcGlobalSettings.id, rows[0].id));
}

export interface PanelProxyProvider {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

/** The decrypted OIDC client a panel's oauth2-proxy uses, or null when it has none. */
export async function loadPanelProxyProvider(
  db: Database,
  providerId: string | null,
  encryptionKey: string,
): Promise<PanelProxyProvider | null> {
  if (!providerId) return null;
  const [provider] = await db.select().from(oidcProviders).where(eq(oidcProviders.id, providerId)).limit(1);
  if (!provider || provider.enabled !== 1) return null;
  return {
    issuerUrl: provider.issuerUrl,
    clientId: provider.clientId,
    clientSecret: decrypt(provider.clientSecretEncrypted, encryptionKey),
  };
}

// ─── Provider CRUD ───────────────────────────────────────────────────────────

export async function listProviders(db: Database) {
  const providers = await db.select().from(oidcProviders).orderBy(asc(oidcProviders.displayOrder));
  return providers.map(presentOidcProvider);
}

export async function getProviderById(db: Database, id: string) {
  const [provider] = await db.select().from(oidcProviders).where(eq(oidcProviders.id, id));
  if (!provider) throw new ApiError('OIDC_PROVIDER_NOT_FOUND', `OIDC provider '${id}' not found`, 404);
  return provider;
}

/**
 * Re-export of the shared contract type. This was a locally-declared interface
 * that happened to match nothing the admin panel sent: the panel had its own
 * `CreateProviderInput` with `tenant_id` / `tenant_secret`, and because both
 * sides were internally consistent, tsc never saw the mismatch. Two hand-written
 * copies of one API shape is the defect, so there is now one shape.
 */
export type SaveProviderInput = CreateOidcProviderInput;

export async function createProvider(db: Database, input: SaveProviderInput, encryptionKey: string) {
  const discovery = await fetchDiscovery(input.issuer_url);
  const encryptedSecret = encrypt(input.client_secret, encryptionKey);
  const id = crypto.randomUUID();

  await db.insert(oidcProviders).values({
    id,
    displayName: input.display_name,
    issuerUrl: input.issuer_url,
    clientId: input.client_id,
    clientSecretEncrypted: encryptedSecret,
    panelScope: input.panel_scope,
    enabled: input.enabled ? 1 : 0,
    backchannelLogoutEnabled: input.backchannel_logout_enabled ? 1 : 0,
    // Off unless asked for: an auto-provisioning provider turns every identity
    // its IdP can authenticate into a platform account.
    autoProvision: input.auto_provision === true ? 1 : 0,
    defaultRole: input.default_role ?? null,
    trustUnverifiedEmail: input.trust_unverified_email === true ? 1 : 0,
    additionalClaims: input.additional_claims ?? null,
    discoveryMetadata: discovery as unknown as Record<string, unknown>,
    displayOrder: input.display_order ?? 0,
  });

  return getProviderById(db, id);
}

export async function updateProvider(db: Database, id: string, input: Partial<SaveProviderInput>, encryptionKey: string) {
  const current = await getProviderById(db, id);
  const disabling = input.enabled === false;
  const rescoping = input.panel_scope !== undefined && input.panel_scope !== current.panelScope;
  if (disabling || rescoping) {
    const panels = await panelsUsingProxyProvider(db, id);
    if (panels.length > 0) throw proxyProviderInUse(panels, disabling ? 'disabled' : 'moved to another panel');
  }

  const updateValues: Record<string, unknown> = {};
  if (input.display_name !== undefined) updateValues.displayName = input.display_name;
  if (input.issuer_url !== undefined) updateValues.issuerUrl = input.issuer_url;
  if (input.client_id !== undefined) updateValues.clientId = input.client_id;
  if (input.client_secret) updateValues.clientSecretEncrypted = encrypt(input.client_secret, encryptionKey);
  if (input.panel_scope !== undefined) updateValues.panelScope = input.panel_scope;
  if (input.enabled !== undefined) updateValues.enabled = input.enabled ? 1 : 0;
  if (input.backchannel_logout_enabled !== undefined) updateValues.backchannelLogoutEnabled = input.backchannel_logout_enabled ? 1 : 0;
  if (input.auto_provision !== undefined) updateValues.autoProvision = input.auto_provision ? 1 : 0;
  if (input.default_role !== undefined) updateValues.defaultRole = input.default_role;
  if (input.trust_unverified_email !== undefined) updateValues.trustUnverifiedEmail = input.trust_unverified_email ? 1 : 0;
  if (input.additional_claims !== undefined) updateValues.additionalClaims = input.additional_claims;
  if (input.display_order !== undefined) updateValues.displayOrder = input.display_order;

  // Re-fetch discovery if issuer URL changed
  if (input.issuer_url) {
    const discovery = await fetchDiscovery(input.issuer_url);
    updateValues.discoveryMetadata = discovery as unknown as Record<string, unknown>;
  }

  if (Object.keys(updateValues).length > 0) {
    await db.update(oidcProviders).set(updateValues).where(eq(oidcProviders.id, id));
  }

  return getProviderById(db, id);
}

/**
 * Put a provider's sign-in credentials back to an earlier row. Used when an
 * edit could not be rolled out to the OAuth2 Proxy that signs in with it: the
 * saved provider must not differ from what the running proxy uses.
 */
export async function restoreProviderCredentials(
  db: Database,
  previous: Awaited<ReturnType<typeof getProviderById>>,
): Promise<void> {
  await db.update(oidcProviders).set({
    issuerUrl: previous.issuerUrl,
    clientId: previous.clientId,
    clientSecretEncrypted: previous.clientSecretEncrypted,
    discoveryMetadata: previous.discoveryMetadata,
  }).where(eq(oidcProviders.id, previous.id));
}

export async function deleteProvider(db: Database, id: string) {
  await getProviderById(db, id);
  const panels = await panelsUsingProxyProvider(db, id);
  if (panels.length > 0) throw proxyProviderInUse(panels, 'deleted');
  await db.delete(oidcProviders).where(eq(oidcProviders.id, id));
}

export async function testProviderConnection(db: Database, id: string) {
  const provider = await getProviderById(db, id);
  const discovery = await fetchDiscovery(provider.issuerUrl);
  const jwks = await fetchJwks(discovery.jwks_uri);
  return {
    issuer: discovery.issuer,
    authorization_endpoint: discovery.authorization_endpoint,
    token_endpoint: discovery.token_endpoint,
    jwks_uri: discovery.jwks_uri,
    backchannel_logout_supported: discovery.backchannel_logout_supported ?? false,
    keys_count: jwks.keys.length,
    status: 'connected',
  };
}

// ─── PKCE ────────────────────────────────────────────────────────────────────

export function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  return { codeVerifier, codeChallenge };
}

// ─── Authorization URL ───────────────────────────────────────────────────────

export async function buildAuthorizationUrl(
  db: Database,
  providerId: string,
  callbackUrl: string,
  state: string,
  codeChallenge: string,
): Promise<string> {
  const provider = await getProviderById(db, providerId);
  if (!provider.enabled) throw new ApiError('OIDC_NOT_ENABLED', 'This OIDC provider is not enabled', 400);

  let discovery = provider.discoveryMetadata as OidcDiscovery | null;
  if (!discovery?.authorization_endpoint) {
    discovery = await fetchDiscovery(provider.issuerUrl);
  }

  const params = new URLSearchParams({
    response_type: 'code',
    client_id: provider.clientId,
    redirect_uri: callbackUrl,
    scope: 'openid email profile',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });

  return `${discovery.authorization_endpoint}?${params.toString()}`;
}

// ─── Token Exchange ──────────────────────────────────────────────────────────

interface TokenResponse {
  readonly access_token: string;
  readonly id_token: string;
  readonly token_type: string;
}

interface IdTokenClaims {
  readonly sub: string;
  readonly email?: string;
  readonly email_verified?: boolean;
  readonly name?: string;
  readonly preferred_username?: string;
  readonly iss: string;
  readonly aud: string | string[];
  readonly exp: number;
  readonly iat: number;
  readonly sid?: string;
}

export async function exchangeCodeForTokens(
  db: Database,
  providerId: string,
  code: string,
  callbackUrl: string,
  codeVerifier: string,
  encryptionKey: string,
): Promise<{ idToken: IdTokenClaims; rawIdToken: string; provider: typeof oidcProviders.$inferSelect }> {
  const provider = await getProviderById(db, providerId);
  const clientSecret = decrypt(provider.clientSecretEncrypted, encryptionKey);

  let discovery = provider.discoveryMetadata as OidcDiscovery | null;
  if (!discovery?.token_endpoint) {
    discovery = await fetchDiscovery(provider.issuerUrl);
  }

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: callbackUrl,
    client_id: provider.clientId,
    client_secret: clientSecret,
    code_verifier: codeVerifier,
  });

  const res = await fetch(discovery.token_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!res.ok) {
    const errBody = await res.text().catch(() => 'unknown');
    throw new ApiError('OIDC_TOKEN_EXCHANGE_FAILED', `Token exchange failed: ${res.status} — ${errBody}`, 502);
  }

  const tokens = await res.json() as TokenResponse;
  const idTokenParts = tokens.id_token.split('.');
  if (idTokenParts.length !== 3) throw new ApiError('OIDC_INVALID_TOKEN', 'Invalid ID token format', 502);

  let claims: IdTokenClaims;
  try {
    claims = JSON.parse(Buffer.from(idTokenParts[1], 'base64url').toString()) as IdTokenClaims;
  } catch {
    throw new ApiError('OIDC_INVALID_TOKEN', 'Invalid ID token payload', 502);
  }
  assertIdTokenClaims(claims, {
    issuer: discovery.issuer || provider.issuerUrl,
    clientId: provider.clientId,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
  return { idToken: claims, rawIdToken: tokens.id_token, provider };
}

const ID_TOKEN_CLOCK_SKEW_SECONDS = 120;

function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
}

/**
 * The ID token comes straight from the provider's token endpoint over TLS, so
 * its signature may be taken on trust (OIDC Core 3.1.3.7, step 6) — but its
 * issuer and audience still have to be THIS provider's. Users are looked up by
 * (iss, sub): a provider whose token named another issuer could otherwise sign
 * a person in as an account linked through a different IdP.
 */
export function assertIdTokenClaims(
  claims: IdTokenClaims,
  expected: { readonly issuer: string; readonly clientId: string; readonly nowSeconds: number },
): void {
  const invalid = (why: string): ApiError =>
    new ApiError('OIDC_INVALID_TOKEN', `The identity provider returned an unusable ID token: ${why}`, 502);
  if (typeof claims?.sub !== 'string' || claims.sub.length === 0) throw invalid('no subject');
  if (typeof claims.iss !== 'string' || !sameIssuer(claims.iss, expected.issuer)) {
    throw invalid('issuer does not match the provider');
  }
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!audience.includes(expected.clientId)) throw invalid('not issued for this client');
  if (typeof claims.exp === 'number' && claims.exp + ID_TOKEN_CLOCK_SKEW_SECONDS < expected.nowSeconds) {
    throw invalid('expired');
  }
}

/** The IdP vouches for the address (some send the claim as the string "true"). */
export function isEmailVerifiedClaim(value: unknown): boolean {
  return value === true || value === 'true';
}

/** Roles an IdP-provisioned operator account may receive; never super_admin. */
export const OIDC_PROVISIONABLE_ROLES: ReadonlySet<string> = new Set(['admin', 'billing', 'support', 'read_only']);

export function provisionedRole(defaultRole: string | null | undefined): string {
  return defaultRole && OIDC_PROVISIONABLE_ROLES.has(defaultRole) ? defaultRole : 'read_only';
}

/** An active user, for a session minted after an out-of-band sign-in leg. */
export async function getActiveUserForSession(db: Database, userId: string): Promise<typeof users.$inferSelect> {
  const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
  if (!user || user.status !== 'active') {
    throw new ApiError('SIGN_IN_LINK_INVALID', 'This sign-in link is invalid or has expired. Sign in again.', 401);
  }
  return user;
}

/** True when `issuer` is the issuer of a provider that is still enabled. */
async function isEnabledProviderIssuer(db: Database, issuer: string): Promise<boolean> {
  const enabled = await db.select({ issuerUrl: oidcProviders.issuerUrl, discovery: oidcProviders.discoveryMetadata })
    .from(oidcProviders).where(eq(oidcProviders.enabled, 1));
  return enabled.some((p) => {
    const discovered = (p.discovery as { issuer?: unknown } | null)?.issuer;
    return sameIssuer(typeof discovered === 'string' && discovered ? discovered : p.issuerUrl, issuer);
  });
}

function emailNotVerified(): ApiError {
  return new ApiError(
    'OIDC_EMAIL_NOT_VERIFIED',
    'Your identity provider has not verified your e-mail address, so it cannot be matched to an account here. '
      + 'Verify the address with your identity provider, or ask an administrator.',
    403,
  );
}

// ─── User Auto-Creation / Matching ───────────────────────────────────────────

export async function findOrCreateOidcUser(
  db: Database,
  claims: IdTokenClaims,
  provider: typeof oidcProviders.$inferSelect,
): Promise<typeof users.$inferSelect> {
  const panelScope = provider.panelScope as 'admin' | 'tenant';

  // Match by OIDC subject + issuer — SCOPED TO THE PANEL, exactly like the
  // email match below.
  //
  // Without the panel predicate this lookup crossed panels. `users_oidc_unique`
  // was global, so one IdP identity could only ever be linked to ONE user row
  // on the whole platform — whichever account linked it first. Every later
  // login for the OTHER panel then resolved to that first account: signing in
  // to the tenant panel could hand back an admin-panel user (its roleName, its
  // null tenantId), and the JWT minted from it in routes.ts carries
  // `panel: user.panel`. So the tenant panel evaluated exactly one account —
  // the first one linked — instead of the tenant's own.
  const [existingByOidc] = await db.select().from(users)
    .where(and(
      eq(users.oidcIssuer, claims.iss),
      eq(users.oidcSubject, claims.sub),
      eq(users.panel, panelScope),
    ));

  if (existingByOidc) {
    const now = new Date();
    await db.update(users).set({
      lastLoginAt: now,
      lastCredentialCheckAt: now,
    }).where(eq(users.id, existingByOidc.id));
    return existingByOidc;
  }

  // Match by email (scoped to the same panel), CASE-INSENSITIVELY.
  //
  // An IdP is free to vary the casing it asserts, and an exact `=` match on a
  // differently-cased address found nothing — which on this path does not mean
  // "login failed", it means the tenant branch below falls through to
  // auto-provisioning and mints a WHOLE NEW TENANT for someone who already has
  // an account.
  //
  // Exact matches are preferred over case-insensitive ones by the ORDER BY, so
  // if a cluster still holds two rows differing only in case (possible: the
  // unique index was case-sensitive until migration 0103) the one the IdP
  // actually named still wins, deterministically.
  const email = normalizeEmail(claims.email);
  const emailTrusted = isEmailVerifiedClaim(claims.email_verified) || Boolean(provider.trustUnverifiedEmail);
  if (email) {
    const [existingByEmail] = await db.select().from(users)
      .where(and(sql`lower(${users.email}) = ${email}`, eq(users.panel, panelScope)))
      .orderBy(sql`(${users.email} = ${email}) DESC`)
      .limit(1);
    if (existingByEmail) {
      // An e-mail match is an account takeover unless the IdP vouches for the
      // address: anyone who can register "ops@…" unverified at the IdP would
      // otherwise sign in as that operator.
      if (!emailTrusted) throw emailNotVerified();
      // An account already linked to an identity at ANOTHER provider that is
      // still enabled is not re-linked by an e-mail match: a second IdP must
      // not be able to take over the first IdP's accounts. Re-linking stays
      // possible when the same IdP re-created the person (new subject), and
      // after a migration away from a provider that is no longer enabled.
      if (existingByEmail.oidcIssuer && existingByEmail.oidcSubject
        && !sameIssuer(existingByEmail.oidcIssuer, claims.iss)
        && await isEnabledProviderIssuer(db, existingByEmail.oidcIssuer)) {
        throw new ApiError(
          'OIDC_ACCOUNT_LINKED',
          'This account is already linked to a different sign-in provider. Use that provider, or ask an administrator.',
          403,
        );
      }
      const now = new Date();
      await db.update(users).set({
        oidcIssuer: claims.iss,
        oidcSubject: claims.sub,
        emailVerifiedAt: isEmailVerifiedClaim(claims.email_verified) ? now : existingByEmail.emailVerifiedAt,
        lastLoginAt: now,
        lastCredentialCheckAt: now,
      }).where(eq(users.id, existingByEmail.id));
      const [updated] = await db.select().from(users).where(eq(users.id, existingByEmail.id));
      return updated;
    }
  }

  // No existing user found — check autoProvision setting
  const autoProvision = Boolean(provider.autoProvision);

  // For tenant-scoped providers: match email to tenant account first
  // Joining a tenant (or creating one) by e-mail address needs the same
  // assurance as linking an account by it.
  if (email && !emailTrusted && (panelScope === 'tenant' || autoProvision)) throw emailNotVerified();

  // Everything below the tenant branch creates an administrator, so a tenant
  // provider must never get there.
  if (panelScope === 'tenant' && !email) {
    throw new ApiError(
      'OIDC_EMAIL_MISSING',
      'Your identity provider did not send your e-mail address, which is needed to sign in here. Contact your administrator.',
      403,
    );
  }

  if (panelScope === 'tenant' && email) {
    // Case-insensitive for the same reason as the user lookup above: an IdP
    // that varies the casing must not cause a second tenant to be created for
    // an apex that already exists.
    const [matchingTenant] = await db.select().from(tenants)
      .where(sql`lower(${tenants.primaryEmail}) = ${email}`)
      .orderBy(sql`(${tenants.primaryEmail} = ${email}) DESC`)
      .limit(1);

    if (matchingTenant) {
      const id = crypto.randomUUID();
      return createTenantOwner(db, claims, id, async () => {
        await db.insert(users).values(tenantOwnerRow(claims, id, email, matchingTenant.id));
      });
    }

    // No existing tenant — check if auto-provisioning is allowed
    if (!autoProvision) {
      throw new ApiError(
        'OIDC_USER_NOT_FOUND',
        'Your account is not registered on this platform. Contact your administrator.',
        403,
      );
    }

    // The tenant and its owner, or neither.
    const id = crypto.randomUUID();
    return createTenantOwner(db, claims, id, () => db.transaction(async (txRaw) => {
      const tx = txRaw as unknown as Database;
      const tenantId = await createTenantForSignUp(tx, claims.name?.trim() || email.split('@')[0]!, email);
      await tx.insert(users).values(tenantOwnerRow(claims, id, email, tenantId));
    }));
  }

  // Admin-scoped: check autoProvision before creating
  if (!autoProvision) {
    throw new ApiError(
      'OIDC_USER_NOT_FOUND',
      'Your account is not registered on this platform. Contact your administrator.',
      403,
    );
  }

  const id = crypto.randomUUID();
  const now = new Date();
  await db.insert(users).values({
    id,
    email: email ?? `${claims.sub}@oidc`,
    fullName: claims.name ?? claims.preferred_username ?? 'OIDC User',
    passwordHash: null,
    roleName: provisionedRole(provider.defaultRole),
    panel: 'admin',
    status: 'active',
    oidcIssuer: claims.iss,
    oidcSubject: claims.sub,
    emailVerifiedAt: isEmailVerifiedClaim(claims.email_verified) ? now : null,
    lastLoginAt: now,
    lastCredentialCheckAt: now,
  });
  const [created] = await db.select().from(users).where(eq(users.id, id));
  return created;
}

function tenantOwnerRow(claims: IdTokenClaims, id: string, email: string, tenantId: string): typeof users.$inferInsert {
  const now = new Date();
  return {
    id,
    email,
    fullName: (claims.name ?? claims.preferred_username ?? 'Tenant User').slice(0, 255),
    passwordHash: null,
    roleName: 'tenant_admin',
    panel: 'tenant',
    tenantId,
    status: 'active',
    oidcIssuer: claims.iss,
    oidcSubject: claims.sub,
    emailVerifiedAt: isEmailVerifiedClaim(claims.email_verified) ? now : null,
    lastLoginAt: now,
    lastCredentialCheckAt: now,
  };
}

/** Runs `create`; when the same person's other sign-in was faster, theirs counts. */
async function createTenantOwner(
  db: Database, claims: IdTokenClaims, id: string, create: () => Promise<void>,
): Promise<typeof users.$inferSelect> {
  try {
    await create();
  } catch (err) {
    const [first] = await db.select().from(users).where(and(
      eq(users.oidcIssuer, claims.iss), eq(users.oidcSubject, claims.sub), eq(users.panel, 'tenant'),
    ));
    if (first) return first;
    throw err;
  }
  const [created] = await db.select().from(users).where(eq(users.id, id));
  return created;
}

/**
 * A tenant for someone who signs in for the first time: on the cheapest plan on
 * offer, in the region of the platform's own tenant. Like any new tenant it is
 * registered only; an operator provisions it, and can change the plan first.
 */
async function createTenantForSignUp(db: Database, name: string, email: string): Promise<string> {
  // An address is one login across both panels.
  const [taken] = await db.select({ id: users.id }).from(users)
    .where(sql`lower(${users.email}) = ${email}`).limit(1);
  if (taken) {
    throw new ApiError(
      'EMAIL_IN_USE',
      'This email address already belongs to another account on this platform. Contact your administrator.',
      409,
    );
  }
  const [plan] = await db.select({ id: hostingPlans.id }).from(hostingPlans)
    .where(eq(hostingPlans.status, 'active'))
    .orderBy(asc(hostingPlans.monthlyPriceUsd), asc(hostingPlans.code))
    .limit(1);
  if (!plan) {
    throw new ApiError('NO_ACTIVE_PLAN', 'Sign-up is not possible at the moment. Contact your administrator.', 409);
  }
  const [platformRegion] = await db.select({ id: regions.id }).from(tenants)
    .innerJoin(regions, eq(regions.id, tenants.regionId))
    .where(eq(tenants.isSystem, true))
    .limit(1);
  const tenant = await createTenant(
    db,
    { name: name.slice(0, 255), primary_email: email, plan_id: plan.id, region_id: platformRegion?.id },
    'system',
    // The caller adds the owner, who signs in through the provider: no password.
    { skipAdminUser: true },
  );
  return tenant.id;
}

// ─── Backchannel Logout ──────────────────────────────────────────────────────

interface LogoutTokenClaims {
  readonly sub?: string;
  readonly sid?: string;
  readonly iss: string;
  readonly events: Record<string, Record<string, never>>;
}

export function parseLogoutToken(logoutToken: string): LogoutTokenClaims {
  const parts = logoutToken.split('.');
  if (parts.length !== 3) throw new ApiError('INVALID_LOGOUT_TOKEN', 'Invalid logout token format', 400);
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()) as LogoutTokenClaims;
  if (!claims.events?.['http://schemas.openid.net/event/backchannel-logout']) {
    throw new ApiError('INVALID_LOGOUT_TOKEN', 'Not a backchannel logout token', 400);
  }
  if (!claims.sub && !claims.sid) throw new ApiError('INVALID_LOGOUT_TOKEN', 'Logout token must contain sub or sid', 400);
  return claims;
}

export async function handleBackchannelLogout(db: Database, logoutToken: string): Promise<{ loggedOutUsers: number }> {
  const claims = parseLogoutToken(logoutToken);
  if (!claims.sub) return { loggedOutUsers: 0 };

  const matchingUsers = await db.select().from(users)
    .where(and(eq(users.oidcIssuer, claims.iss), eq(users.oidcSubject, claims.sub)));

  for (const user of matchingUsers) {
    await db.update(users).set({ lastLoginAt: null }).where(eq(users.id, user.id));
  }
  return { loggedOutUsers: matchingUsers.length };
}

// ─── Break-Glass Path Regeneration ───────────────────────────────────────────

export async function regenerateBreakGlassPath(db: Database): Promise<string> {
  const rows = await db.select().from(oidcGlobalSettings);
  const newPath = generateBreakGlassPath();

  if (rows.length > 0) {
    await db.update(oidcGlobalSettings).set({ breakGlassPath: newPath }).where(eq(oidcGlobalSettings.id, rows[0].id));
  } else {
    await db.insert(oidcGlobalSettings).values({
      id: crypto.randomUUID(),
      breakGlassPath: newPath,
    } as typeof oidcGlobalSettings.$inferInsert);
  }

  return newPath;
}

// ─── Cookie Secret Management ───────────────────────────────────────────────

export async function getDecryptedCookieSecret(db: Database, encryptionKey: string): Promise<string | null> {
  const rows = await db.select().from(oidcGlobalSettings);
  if (rows.length === 0 || !rows[0].oauth2ProxyCookieSecretEncrypted) return null;
  return decrypt(rows[0].oauth2ProxyCookieSecretEncrypted, encryptionKey);
}

export async function regenerateCookieSecret(db: Database, encryptionKey: string): Promise<string> {
  const rows = await db.select().from(oidcGlobalSettings);
  const newSecret = generateCookieSecret();
  const encrypted = encrypt(newSecret, encryptionKey);

  if (rows.length > 0) {
    await db.update(oidcGlobalSettings)
      .set({ oauth2ProxyCookieSecretEncrypted: encrypted })
      .where(eq(oidcGlobalSettings.id, rows[0].id));
  } else {
    await db.insert(oidcGlobalSettings).values({
      id: crypto.randomUUID(),
      oauth2ProxyCookieSecretEncrypted: encrypted,
    } as typeof oidcGlobalSettings.$inferInsert);
  }

  return newSecret;
}

// ─── Auth Status Checks ──────────────────────────────────────────────────────

export async function isLocalAuthDisabled(db: Database, panel: 'admin' | 'tenant' = 'admin'): Promise<boolean> {
  const settings = await getGlobalSettings(db);
  return panel === 'admin' ? settings.disableLocalAuthAdmin : settings.disableLocalAuthTenant;
}

export async function getAuthStatus(db: Database, panel: 'admin' | 'tenant') {
  const globalSettings = await getGlobalSettings(db);
  const providers = await db.select().from(oidcProviders)
    .where(and(eq(oidcProviders.panelScope, panel), eq(oidcProviders.enabled, 1)))
    .orderBy(asc(oidcProviders.displayOrder));

  const localAuthDisabled = panel === 'admin' ? globalSettings.disableLocalAuthAdmin : globalSettings.disableLocalAuthTenant;
  const proxyProtected = panel === 'admin' ? globalSettings.protectAdminViaProxy : globalSettings.protectTenantViaProxy;

  const proxyProviderId = panel === 'admin' ? globalSettings.proxyAdminProviderId : globalSettings.proxyTenantProviderId;

  return {
    localAuthEnabled: !localAuthDisabled,
    proxyProtected,
    proxyProviderId: proxyProtected && providers.some((p) => p.id === proxyProviderId) ? proxyProviderId : null,
    providers: providers.map((p) => ({
      id: p.id,
      displayName: p.displayName,
      issuerUrl: p.issuerUrl,
    })),
  };
}

// ─── Break-Glass Login ───────────────────────────────────────────────────────

export async function breakGlassLogin(db: Database, email: string, password: string, secret: string) {
  // Verify break-glass secret
  const rows = await db.select().from(oidcGlobalSettings);
  if (rows.length === 0 || !rows[0].breakGlassSecretHash) {
    throw new ApiError('BREAK_GLASS_NOT_CONFIGURED', 'Break-glass emergency login is not configured', 403);
  }

  const secretValid = await bcrypt.compare(secret, rows[0].breakGlassSecretHash);
  if (!secretValid) {
    throw new ApiError('INVALID_BREAK_GLASS', 'Invalid break-glass secret', 403);
  }

  // Now verify email+password as normal
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  // A disabled account stays out, emergency or not.
  if (!user || !user.passwordHash || user.panel !== 'admin' || user.status !== 'active') {
    await spendPasswordCheck(password);
    throw new ApiError('INVALID_TOKEN', 'Invalid credentials', 401);
  }

  // Not counted against the account's password allowance: the secret already
  // gated this, and the route allows 3 tries per 15 minutes. Sharing the
  // allowance would let anyone who knows the address lock the emergency way
  // in by guessing at /auth/login — during the outage it exists for.
  const passwordValid = await bcrypt.compare(password, user.passwordHash);
  if (!passwordValid) {
    throw new ApiError('INVALID_TOKEN', 'Invalid credentials', 401);
  }

  const now = new Date();
  await db.update(users).set({
    lastLoginAt: now,
    lastCredentialCheckAt: now,
  }).where(eq(users.id, user.id));

  return {
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.roleName,
    panel: user.panel,
    tenantId: user.tenantId,
  };
}
