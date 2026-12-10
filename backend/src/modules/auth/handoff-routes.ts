/**
 * POST /auth/impersonation/exchange — the tenant panel's half of "Login as
 * tenant".
 *
 * The admin panel's POST /admin/impersonate/:tenantId answers with a
 * single-use sign-in code (not the impersonation token) and opens the tenant
 * panel at `/login?login_code=<code>`. The tenant panel trades the code here.
 * The code crosses from the admin host to the tenant host, so it cannot be
 * bound to a cookie; it is single-use, lives a minute, and everything it
 * stands for is checked again at redemption — the staff member is still active
 * staff, the tenant still open, its admin still the same person.
 *
 * No auth hook: the code is the credential (like /auth/login's password).
 */
import type { FastifyInstance } from 'fastify';
import { eq } from 'drizzle-orm';
import { loginHandoffExchangeSchema, type ImpersonationExchangeResponseData } from '@insula/api-contracts';
import { users } from '../../db/schema.js';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import { consumeHandoffCode, readCookieFromHeader } from './login-handoff.js';
import { findImpersonationTarget, signImpersonationToken } from '../tenants/impersonation.js';

export const IMPERSONATION_TTL_SECONDS = 3600;

const IMPERSONATING_ROLES: ReadonlySet<string> = new Set(['super_admin', 'admin', 'support']);

function invalidLink(): ApiError {
  return new ApiError('SIGN_IN_LINK_INVALID', 'This sign-in link is invalid or has expired. Sign in again.', 401);
}

export async function handoffRoutes(app: FastifyInstance): Promise<void> {
  app.post('/auth/impersonation/exchange', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
  }, async (request) => {
    const parsed = loginHandoffExchangeSchema.safeParse(request.body ?? {});
    const handoff = await consumeHandoffCode(
      app.db, parsed.success ? parsed.data.code : undefined, 'impersonation',
      (name) => readCookieFromHeader(request.headers.cookie, name),
    );
    if (!handoff.impersonatorId || !handoff.tenantId) throw invalidLink();

    // The staff member who asked must still be active staff on the admin panel.
    const [impersonator] = await app.db
      .select({ status: users.status, panel: users.panel, roleName: users.roleName })
      .from(users)
      .where(eq(users.id, handoff.impersonatorId))
      .limit(1);
    if (!impersonator || impersonator.status !== 'active' || impersonator.panel !== 'admin'
      || !IMPERSONATING_ROLES.has(impersonator.roleName)) {
      throw invalidLink();
    }

    const tenantId = handoff.tenantId;
    const { assertTenantOpenForSignIn } = await import('../tenant-archive/sessions.js');
    await assertTenantOpenForSignIn(app.db, tenantId);
    const target = await findImpersonationTarget(app.db, tenantId);
    if (target.id !== handoff.userId) throw invalidLink();

    const token = signImpersonationToken(app, {
      target, tenantId, impersonatorId: handoff.impersonatorId, ttlSeconds: IMPERSONATION_TTL_SECONDS,
    });
    const exchanged: ImpersonationExchangeResponseData = {
      token,
      user: {
        id: target.id,
        email: target.email,
        fullName: target.fullName,
        role: 'tenant_admin',
        panel: 'tenant',
        tenantId,
      },
      impersonatedBy: handoff.impersonatorId,
      expiresIn: IMPERSONATION_TTL_SECONDS,
    };
    return success(exchanged);
  });
}
