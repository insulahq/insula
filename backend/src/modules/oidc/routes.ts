import { dataResponseSchema, loginProviderResponseSchema } from '@insula/api-contracts';
import { presentOidcProvider } from './present.js';
import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole } from '../../middleware/auth.js';
import * as service from './service.js';
import type { SaveGlobalSettingsInput } from './service.js';
import { createOidcProviderSchema, updateOidcProviderSchema,
  saveOidcGlobalSettingsSchema, loginHandoffExchangeSchema,
} from '@insula/api-contracts';
import { success } from '../../shared/response.js';
import { parseBody } from '../../shared/validate-body.js';
import { ApiError } from '../../shared/errors.js';
import { syncProxyIngressAnnotations } from './ingress-proxy-manager.js';
import { syncPanelProxies, panelProxySyncConfig } from './panel-proxy-sync.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { isTotpEnabled, verifyTotpFactor } from '../auth/totp-service.js';
import { issueSession } from '../auth/session.js';
import {
  consumeHandoffCode, createHandoffCode, pruneHandoffCodes, readCookieFromHeader, sha256Hex, hashesEqual,
} from '../auth/login-handoff.js';
import {
  buildAllowedOrigins, loadConfiguredPanelUrls, validateFrontendRedirect,
  oidcFlowCookieName, oidcFlowCookie, OIDC_FLOW_COOKIE_TTL_SECONDS,
} from './redirect-policy.js';

import { pkceStore } from './pkce-store.js';

/** Refusals the person reads on the login page, not as JSON at the callback's address. */
const SIGN_IN_REFUSALS: ReadonlySet<string> = new Set([
  'OIDC_USER_NOT_FOUND', 'OIDC_EMAIL_MISSING', 'OIDC_EMAIL_NOT_VERIFIED', 'OIDC_ACCOUNT_LINKED', 'EMAIL_IN_USE', 'NO_ACTIVE_PLAN',
]);

export async function oidcRoutes(app: FastifyInstance): Promise<void> {
  // Periodically prune expired PKCE rows (DB-side TTL). Single-row
  // entries are tiny (< 200 B), so this matters mostly for hygiene
  // and keeping the index small. 5-minute cadence matches the
  // previous in-memory cleanup.
  const pkceCleanupTimer = setInterval(() => {
    void pkceStore.pruneExpired(app.db).catch((err) => {
      app.log.warn({ err }, 'oidc-pkce: prune failed');
    });
    void pruneHandoffCodes(app.db).catch((err) => {
      app.log.warn({ err }, 'login-handoff: prune failed');
    });
  }, 300_000);
  app.addHook('onClose', () => clearInterval(pkceCleanupTimer));
  const resolveEncryptionKey = (): string => {
    const k = app.config?.PLATFORM_ENCRYPTION_KEY ?? process.env.PLATFORM_ENCRYPTION_KEY;
    if (k && k.length >= 32) return k;
    if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') return '0'.repeat(64);
    throw new Error('PLATFORM_ENCRYPTION_KEY is required (oidc routes)');
  };
  const encryptionKey = resolveEncryptionKey();

  // ─── Public: Auth status (login page) ──────────────────────────────────────

  app.get('/auth/oidc/status', async (request) => {
    const query = request.query as { panel?: string };
    const panel = (query.panel === 'tenant' ? 'tenant' : 'admin') as 'admin' | 'tenant';
    const status = await service.getAuthStatus(app.db, panel);
    return success(status);
  });

  // ─── Public: Authorization redirect (per provider) ─────────────────────────

  // Resolve the public scheme behind nginx-ingress. Fastify's
  // `request.protocol` is unreliable here in Fastify v5 — even with
  // `trustProxy: true`, it returned 'http' on staging. Read
  // X-Forwarded-Proto directly (set by nginx-ingress to the actual
  // tenant scheme via $pass_access_scheme) and fall back to
  // request.protocol only if the header is missing. Surfaced by
  // integration-oidc-dex.sh: Dex's static tenant only allows https://
  // redirect_uris, so an http:// scheme produces "Unregistered
  // redirect_uri" and the entire auth flow breaks.
  const resolveScheme = (request: { headers: Record<string, string | string[] | undefined>; protocol: string; log?: { info: (obj: object, msg: string) => void } }): string => {
    const xfp = request.headers['x-forwarded-proto'];
    const value = Array.isArray(xfp) ? xfp[0] : xfp;
    let resolved: string;
    if (typeof value === 'string' && value.length > 0) {
      // X-Forwarded-Proto can be a comma-separated list across multiple proxies.
      resolved = value.split(',')[0].trim().toLowerCase();
    } else {
      resolved = request.protocol;
    }
    // Defensive: when running behind nginx-ingress on a public host, the
    // platform's admin/client panels always serve over HTTPS. If the
    // header is missing AND `request.protocol` falls back to "http"
    // (Fastify v5 quirk), force HTTPS for any non-localhost host so the
    // OIDC redirect_uri Dex sees matches the registered staticTenant.
    if (resolved !== 'https') {
      const host = (request.headers.host as string | undefined) ?? '';
      const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1') || host.startsWith('[::1]');
      if (!isLocal && host.length > 0) {
        request.log?.info({ host, xfp: value, fallback_protocol: request.protocol }, 'oidc-redirect: forcing https for non-local host');
        resolved = 'https';
      }
    }
    return resolved;
  };

  /** Expire every OIDC binding cookie the browser sent, keeping the session cookies just set. */
  const clearFlowCookies = (
    request: { headers: { cookie?: string } },
    reply: { getHeader: (n: string) => unknown; header: (n: string, v: unknown) => unknown },
  ): void => {
    const names = (request.headers.cookie ?? '').split(';')
      .map((pair) => pair.split('=')[0]?.trim() ?? '')
      .filter((name) => name.startsWith('__Host-insula-oidc-'));
    if (names.length === 0) return;
    const existing = reply.getHeader('set-cookie');
    const current = Array.isArray(existing) ? existing.map(String) : existing ? [String(existing)] : [];
    reply.header('Set-Cookie', [...current, ...names.map((name) => oidcFlowCookie(name, '', 0))]);
  };

  app.get('/auth/oidc/authorize/:providerId', async (request, reply) => {
    const { providerId } = request.params as { providerId: string };
    const query = request.query as { redirect_uri?: string };
    if (!query.redirect_uri) throw new ApiError('MISSING_REDIRECT_URI', 'redirect_uri is required', 400);

    const host = request.headers.host ?? request.hostname;
    const requestOrigin = `${resolveScheme(request)}://${host}`;
    // The callback sends the browser here with a sign-in code: only a panel's
    // own /login page may receive it (redirect-policy.ts).
    const allowedOrigins = buildAllowedOrigins(
      requestOrigin,
      await loadConfiguredPanelUrls(app.db),
      app.config?.CORS_ORIGINS,
    );
    const frontendRedirect = validateFrontendRedirect(query.redirect_uri, allowedOrigins);

    const state = crypto.randomUUID();
    const { codeVerifier, codeChallenge } = service.generatePkce();
    // Bind the flow to this browser: the callback and the code exchange both
    // require this cookie back (no login CSRF, no code redeemed elsewhere).
    const flowSecret = crypto.randomBytes(32).toString('base64url');

    await pkceStore.set(app.db, state, {
      codeVerifier,
      frontendRedirect,
      providerId,
      browserBindingHash: sha256Hex(flowSecret),
      expiresAt: Date.now() + OIDC_FLOW_COOKIE_TTL_SECONDS * 1000,
    });

    const backendCallback = `${requestOrigin}/api/v1/auth/oidc/callback`;

    const authUrl = await service.buildAuthorizationUrl(app.db, providerId, backendCallback, state, codeChallenge);
    reply.header('Set-Cookie', oidcFlowCookie(oidcFlowCookieName(state), flowSecret, OIDC_FLOW_COOKIE_TTL_SECONDS));
    return reply.redirect(authUrl);
  });

  // ─── Public: OIDC callback ─────────────────────────────────────────────────

  app.get('/auth/oidc/callback', async (request, reply) => {
    const query = request.query as { code?: string; state?: string; error?: string; error_description?: string };

    if (query.error) {
      const pkce = query.state ? await pkceStore.get(app.db, query.state) : undefined;
      if (pkce) await pkceStore.delete(app.db, query.state!);
      const redirect = pkce?.frontendRedirect ?? '/login';
      return reply.redirect(`${redirect}?error=${encodeURIComponent(query.error_description ?? query.error)}`);
    }

    if (!query.code || !query.state) throw new ApiError('OIDC_CALLBACK_INVALID', 'Missing code or state', 400);

    const pkce = await pkceStore.get(app.db, query.state);
    if (!pkce) throw new ApiError('OIDC_STATE_INVALID', 'Invalid or expired state', 400);
    await pkceStore.delete(app.db, query.state);

    // The flow must finish in the browser that started it.
    const flowCookieName = oidcFlowCookieName(query.state);
    if (pkce.browserBindingHash) {
      const presented = readCookieFromHeader(request.headers.cookie, flowCookieName);
      if (!presented || !hashesEqual(sha256Hex(presented), pkce.browserBindingHash)) {
        const sep = pkce.frontendRedirect.includes('?') ? '&' : '?';
        return reply.redirect(
          `${pkce.frontendRedirect}${sep}error=oidc_browser_mismatch&message=${encodeURIComponent(
            'This sign-in was started in a different browser or tab, or took too long. Sign in again.',
          )}`,
        );
      }
    }

    const host = request.headers.host ?? request.hostname;
    const callbackUrl = `${resolveScheme(request)}://${host}/api/v1/auth/oidc/callback`;

    const { idToken, provider } = await service.exchangeCodeForTokens(
      app.db, pkce.providerId, query.code, callbackUrl, pkce.codeVerifier, encryptionKey,
    );

    let user: Awaited<ReturnType<typeof service.findOrCreateOidcUser>>;
    try {
      user = await service.findOrCreateOidcUser(app.db, idToken, provider);
    } catch (err) {
      if (err instanceof ApiError && SIGN_IN_REFUSALS.has(err.code)) {
        const frontendRedirect = pkce.frontendRedirect;
        const sep = frontendRedirect.includes('?') ? '&' : '?';
        return reply.redirect(
          `${frontendRedirect}${sep}error=${err.code.toLowerCase()}&message=${encodeURIComponent(err.message)}`,
        );
      }
      throw err;
    }

    // An archived tenant is closed to its users, whichever way they sign in.
    const { tenantArchivedError, tenantClosedForSignIn } = await import('../tenant-archive/sessions.js');
    if (user.tenantId && await tenantClosedForSignIn(app.db, user.tenantId, { fresh: true })) {
      const frontendRedirect = pkce.frontendRedirect;
      const sep = frontendRedirect.includes('?') ? '&' : '?';
      return reply.redirect(
        `${frontendRedirect}${sep}error=tenant_archived&message=${encodeURIComponent(tenantArchivedError().message)}`,
      );
    }

    // No credential in the URL: a single-use code, redeemable only with this
    // browser's binding cookie, which the panel trades for the session at
    // POST /auth/oidc/exchange.
    const code = await createHandoffCode(app.db, {
      purpose: 'oidc',
      userId: user.id,
      binding: pkce.browserBindingHash
        ? { cookieName: flowCookieName, valueHash: pkce.browserBindingHash }
        : undefined,
    });
    const frontendRedirect = pkce.frontendRedirect;
    const separator = frontendRedirect.includes('?') ? '&' : '?';
    return reply.redirect(`${frontendRedirect}${separator}oidc_code=${code}`);
  });

  // ─── Public: trade the callback's sign-in code for the session ─────────────

  app.post('/auth/oidc/exchange', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = loginHandoffExchangeSchema.safeParse(request.body ?? {});
    const handoff = await consumeHandoffCode(
      app.db, parsed.success ? parsed.data.code : undefined, 'oidc',
      (name) => readCookieFromHeader(request.headers.cookie, name),
    );
    const user = await service.getActiveUserForSession(app.db, handoff.userId);
    // The tenant may have been archived between the callback and now.
    const { tenantArchivedError, tenantClosedForSignIn } = await import('../tenant-archive/sessions.js');
    if (user.tenantId && await tenantClosedForSignIn(app.db, user.tenantId, { fresh: true })) {
      throw tenantArchivedError();
    }
    // A full session like a password sign-in: a 30-minute access token in a
    // refresh-token family, revocable by logout, disable and password change.
    const session = await issueSession(app, request, reply, {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.roleName,
      panel: user.panel ?? 'admin',
      tenantId: user.tenantId ?? null,
    });
    clearFlowCookies(request, reply);
    return reply.send({ data: session });
  });

  // ─── Public: Backchannel logout ────────────────────────────────────────────

  app.post('/auth/oidc/backchannel-logout', async (request, reply) => {
    const body = request.body as { logout_token?: string } | string;
    let logoutToken: string;
    if (typeof body === 'string') {
      logoutToken = new URLSearchParams(body).get('logout_token') ?? '';
    } else {
      logoutToken = body?.logout_token ?? '';
    }
    if (!logoutToken) throw new ApiError('MISSING_LOGOUT_TOKEN', 'logout_token is required', 400);

    const result = await service.handleBackchannelLogout(app.db, logoutToken);
    app.log.info({ loggedOutUsers: result.loggedOutUsers }, 'Backchannel logout processed');
    return reply.status(200).send();
  });

  // ─── Public: Break-glass emergency login ───────────────────────────────────

  app.post('/auth/break-glass', {
    config: { rateLimit: { max: 3, timeWindow: '15 minutes' } },
  }, async (request, reply) => {
    const body = request.body as {
      email?: string; password?: string; break_glass_secret?: string; code?: string; backup_code?: string;
    };
    if (!body.email || !body.password || !body.break_glass_secret) {
      throw new ApiError('MISSING_REQUIRED_FIELD', 'email, password, and break_glass_secret are required', 400);
    }

    const user = await service.breakGlassLogin(app.db, body.email, body.password, body.break_glass_secret);

    // An emergency sign-in is still a PASSWORD sign-in: a user who turned on
    // an authenticator app needs its code (or a backup code) here too, or the
    // break-glass secret would quietly bypass their second factor.
    if (await isTotpEnabled(app.db, user.id)) {
      const code = typeof body.code === 'string' && body.code.trim() !== '' ? body.code : undefined;
      const backupCode = typeof body.backup_code === 'string' && body.backup_code.trim() !== '' ? body.backup_code : undefined;
      if (!code && !backupCode) {
        throw new ApiError('TOTP_REQUIRED', 'This account uses an authenticator app. Enter its code (or a backup code).', 401);
      }
      const encryptionKey = (app.config as unknown as { PLATFORM_ENCRYPTION_KEY: string }).PLATFORM_ENCRYPTION_KEY;
      await verifyTotpFactor(app.db, encryptionKey, user.id, code ? { code } : { backupCode: backupCode as string });
    }

    // A full, revocable session (30-minute access token + refresh family), not
    // a free-standing 24-hour token that outlived a disable or a logout.
    const session = await issueSession(app, request, reply, {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      role: user.role,
      panel: 'admin',
      tenantId: null,
    });
    return reply.send(success({ ...session, breakGlass: true }));
  });

  // ─── Admin: Provider CRUD ──────────────────────────────────────────────────

  app.get('/admin/oidc/providers', {
    config: { apiResponse: dataResponseSchema(loginProviderResponseSchema.array()) },
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async () => success(await service.listProviders(app.db)));

  app.post('/admin/oidc/providers', {
    config: { apiResponse: dataResponseSchema(loginProviderResponseSchema) },
    // Sign-in providers decide who becomes an operator, and with what role:
    // super_admin only (an admin could otherwise mint a super_admin).
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (request, reply) => {
    // Validate against the SHARED schema, not a hand-rolled truthiness check.
    // The old check could only say "a required field is missing"; it could not
    // say that the caller sent `tenant_id` instead of `client_id`, which is
    // exactly what the admin panel was doing.
    const parsed = createOidcProviderSchema.safeParse(request.body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
        .join('; ');
      throw new ApiError('MISSING_REQUIRED_FIELD', detail, 400);
    }
    const provider = await service.createProvider(app.db, parsed.data, encryptionKey);
    return reply.status(201).send(success(presentOidcProvider(provider)));
  });

  app.patch('/admin/oidc/providers/:id', {
    config: { apiResponse: dataResponseSchema(loginProviderResponseSchema) },
    // Sign-in providers decide who becomes an operator, and with what role:
    // super_admin only (an admin could otherwise mint a super_admin).
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (request) => {
    const { id } = request.params as { id: string };
    // `.strict()` is load-bearing on PATCH: an unrecognised key here is not a
    // validation nicety, it is a field the update silently skips, returning
    // 200 with nothing written. That is how editing a provider's Client ID
    // appeared to work while changing nothing.
    const parsed = updateOidcProviderSchema.safeParse(request.body);
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
        .join('; ');
      throw new ApiError('INVALID_FIELD', detail, 400);
    }
    const before = await service.getProviderById(app.db, id);
    const updated = await service.updateProvider(app.db, id, parsed.data, encryptionKey);
    // An edited issuer / client / secret must reach the proxy that signs in
    // with it. Its old pods keep serving until the new ones are Ready; if they
    // never are, the edit is undone (DB and proxy) and the reason returned —
    // the saved provider must not drift from what the running proxy uses.
    const credentialsChanged = parsed.data.issuer_url !== undefined || parsed.data.client_id !== undefined
      || parsed.data.client_secret !== undefined;
    if (credentialsChanged && await service.isProxyProvider(app.db, id)) {
      const cfg = panelProxySyncConfig(app.config as Record<string, unknown>);
      try {
        await syncPanelProxies(app.db, cfg, { waitReady: true });
      } catch (err) {
        app.log.warn({ err, providerId: id }, 'oidc: provider edit did not roll out to its OAuth2 Proxy — reverting');
        await service.restoreProviderCredentials(app.db, before);
        await syncPanelProxies(app.db, cfg, { waitReady: false }).catch((rollbackErr: unknown) => {
          app.log.error({ err: rollbackErr }, 'oidc: OAuth2 Proxy rollback after provider edit failed');
        });
        if (err instanceof ApiError) throw err;
        throw new ApiError('OAUTH2_PROXY_SYNC_FAILED',
          `The provider change could not be applied to its OAuth2 Proxy and was undone: ${err instanceof Error ? err.message : String(err)}`, 502);
      }
    }
    return success(presentOidcProvider(updated));
  });

  app.delete('/admin/oidc/providers/:id', {
    // Sign-in providers decide who becomes an operator, and with what role:
    // super_admin only (an admin could otherwise mint a super_admin).
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (request, reply) => {
    const { id } = request.params as { id: string };
    await service.deleteProvider(app.db, id);
    return reply.status(204).send();
  });

  app.post('/admin/oidc/providers/:id/test', {
    // Sign-in providers decide who becomes an operator, and with what role:
    // super_admin only (an admin could otherwise mint a super_admin).
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (request) => {
    const { id } = request.params as { id: string };
    const result = await service.testProviderConnection(app.db, id);
    return success(result);
  });

  // ─── Admin: Global Auth Settings ───────────────────────────────────────────

  app.get('/admin/oidc/settings', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
  }, async () => success(await service.getGlobalSettings(app.db)));

  app.put('/admin/oidc/settings', {
    // Sign-in providers decide who becomes an operator, and with what role:
    // super_admin only (an admin could otherwise mint a super_admin).
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (request) => {
    const input = parseBody(saveOidcGlobalSettingsSchema, request.body);
    const before = await service.getGlobalSettings(app.db);
    const settings = await service.saveGlobalSettings(app.db, input, encryptionKey);

    const proxyChanged = before.protectAdminViaProxy !== settings.protectAdminViaProxy
      || before.protectTenantViaProxy !== settings.protectTenantViaProxy
      || before.proxyAdminProviderId !== settings.proxyAdminProviderId
      || before.proxyTenantProviderId !== settings.proxyTenantProviderId
      || before.breakGlassPath !== settings.breakGlassPath;
    if (!proxyChanged) return success(settings);

    // A panel that is newly protected, or protected through a different
    // provider, must have a WORKING proxy before its routes depend on it.
    const enabling = (settings.protectAdminViaProxy
        && (!before.protectAdminViaProxy || before.proxyAdminProviderId !== settings.proxyAdminProviderId))
      || (settings.protectTenantViaProxy
        && (!before.protectTenantViaProxy || before.proxyTenantProviderId !== settings.proxyTenantProviderId));
    const cfg = panelProxySyncConfig(app.config as Record<string, unknown>);
    try {
      await syncPanelProxies(app.db, cfg, { waitReady: enabling });
    } catch (err) {
      app.log.warn({ err }, 'oidc settings: OAuth2 Proxy sync failed');
      if (enabling) {
        // Do not leave a setting that claims a protection that is not in
        // place: put the proxy fields back and converge the cluster to them.
        await service.restoreProxySettings(app.db, before);
        await syncPanelProxies(app.db, cfg, { waitReady: false }).catch((rollbackErr: unknown) => {
          app.log.error({ err: rollbackErr }, 'oidc settings: OAuth2 Proxy rollback sync failed');
        });
      }
      if (err instanceof ApiError) throw err;
      throw new ApiError('OAUTH2_PROXY_SYNC_FAILED',
        `Could not apply OAuth2 Proxy protection on the cluster: ${err instanceof Error ? err.message : String(err)}`, 502);
    }

    return success(await service.getGlobalSettings(app.db));
  });

  // ─── Admin: Regenerate Break-Glass Path ───────────────────────────────────

  app.post('/admin/oidc/regenerate-break-glass', {
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (_request) => {
    const newPath = await service.regenerateBreakGlassPath(app.db);

    // Update K8s Ingress with the new break-glass path
    try {
      const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
      const k8s = createK8sClients(kubeconfigPath);
      const settings = await service.getGlobalSettings(app.db);
      const { getSettings } = await import('../system-settings/service.js');
      const { extractHost } = await import('../system-settings/ingress-reconciler.js');
      const sysSettings = await getSettings(app.db);
      const adminHost = extractHost(sysSettings.adminPanelUrl);
      await syncProxyIngressAnnotations(k8s, {
        protectAdminViaProxy: settings.protectAdminViaProxy,
        protectTenantViaProxy: settings.protectTenantViaProxy,
        breakGlassPath: newPath,
        adminHost,
        tenantHost: extractHost(sysSettings.tenantPanelUrl),
      });
    } catch (err) {
      app.log.warn({ err }, 'Failed to sync OAuth2 proxy Ingress annotations after break-glass regeneration');
    }

    return success({ breakGlassPath: newPath });
  });

  // ─── Admin: Regenerate Cookie Secret ──────────────────────────────────────

  app.post('/admin/oidc/regenerate-cookie-secret', {
    onRequest: [authenticate, requireRole('super_admin')],
  }, async (_request) => {
    await service.regenerateCookieSecret(app.db, encryptionKey);

    // The cookie secret is part of each panel proxy's configuration hash, so
    // re-applying rolls exactly the proxies that exist — the Deployments are
    // platform-api's own, not Flux's, so no restart annotation is involved.
    const settings = await service.getGlobalSettings(app.db);
    if (settings.protectAdminViaProxy || settings.protectTenantViaProxy) {
      try {
        await syncPanelProxies(app.db, panelProxySyncConfig(app.config as Record<string, unknown>), { waitReady: false });
      } catch (err) {
        app.log.warn({ err }, 'oidc: OAuth2 Proxy re-sync after cookie-secret regeneration failed');
        throw new ApiError('OAUTH2_PROXY_SYNC_FAILED',
          'The cookie secret was regenerated but the OAuth2 Proxies could not be updated', 502);
      }
    }

    return success({ regenerated: true });
  });
}
