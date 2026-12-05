import { eq, and, ilike, sql, inArray, getTableColumns } from 'drizzle-orm';
import { likePattern } from '../../shared/like-pattern.js';
import { domains, dnsRecords, emailDomains, mailboxes, emailAliases, ingressRoutes, sslCertificates } from '../../db/schema.js';
import { domainNotFound, duplicateEntry } from '../../shared/errors.js';
import { ApiError } from '../../shared/errors.js';

import { getTenantById } from '../tenants/service.js';
import { assertTenantActive } from '../tenants/guards.js';
import { getActiveServersForDomain, getActiveServersForDomainGroup, getProviderForServer, getDefaultGroup, getPrimaryServersForGroup, getActiveServers, getProviderGroupById } from '../dns-servers/service.js';
import { canManageDnsZone } from '../dns-servers/authority.js';
import { getReservedPlatformHostnames } from '../system-tenant/reserved-subdomains.js';
import { reconcileIngress } from './k8s-ingress.js';
import { assertNoCrossAccountOverlap, normalizeDomainName } from './overlap.js';
import { deleteDomainCertificate, ensureDomainCertificate } from '../certificates/service.js';
import { createRoute } from '../ingress-routes/service.js';
import { removeWebmailIngress, destroyStalwartArtifactsForEmailDomain } from '../email-domains/service.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { Database } from '../../db/index.js';
import type { CreateDomainInput, UpdateDomainInput } from './schema.js';
import type { PaginationMeta } from '../../shared/response.js';
import type { VerificationResult } from './verification.js';
import { certificateExpiryState, MANAGED_CERT_PLACEHOLDER } from '../certificates/renewal-policy.js';

// ─── Verification Status Helpers ─────────────────────────────────────────────

export type VerificationTransition =
  | 'first_pass'   // pending|unverified → verified, verifiedAt was null
  | 'recovery'     // unverified → verified, verifiedAt was already set
  | 'regression'   // verified → unverified
  | 'first_fail'   // pending|unverified → unverified, verifiedAt was null
  | 'no_change';   // any other / same status

/**
 * Does this verification transition mean we should (re-)ask for a certificate?
 *
 * ACME issuance is gated on verification: `ensureDomainCertificate` refuses to
 * order for an unverified domain, because a doomed order burns shared Let's
 * Encrypt rate limits and raises cert-not-ready alerts nobody can action. That
 * gate means SOMETHING has to ask again at the moment a domain actually
 * verifies — and every caller that runs a verification is such a moment.
 *
 * This lives in one place because it did not, once: the rule was threaded into
 * the hourly verification cron but missed on the create path, where the cert is
 * attempted BEFORE the post-create verification runs. A domain whose DNS was
 * already correct therefore got no certificate until the next hourly sweep —
 * the exact "certificates take unreasonably long" problem the gate was added to
 * fix. Caught by integration-all: `cert skipped (domain is 'unverified')`.
 *
 * `no_change` is excluded deliberately — an already-verified domain re-passing
 * its check must not re-enter issuance on every sweep.
 */
export function shouldIssueCertificateAfter(transition: VerificationTransition): boolean {
  return transition === 'first_pass' || transition === 'recovery';
}

/**
 * Atomically update a domain's verification status and cache, then return
 * the old status, new status, and lifecycle transition type.
 *
 * Call this after every DNS verification run (cron or manual).
 * Reads the current row inside the function to derive the transition type.
 */
export async function setDomainVerificationStatus(
  db: Database,
  domainId: string,
  result: VerificationResult,
): Promise<{ previousStatus: string; newStatus: 'verified' | 'unverified'; transition: VerificationTransition }> {
  const [current] = await db
    .select({ status: domains.status, verifiedAt: domains.verifiedAt })
    .from(domains)
    .where(eq(domains.id, domainId));

  if (!current) {
    throw new ApiError('DOMAIN_NOT_FOUND', `Domain ${domainId} not found`, 404);
  }

  const previousStatus = current.status;
  const newStatus: 'verified' | 'unverified' = result.verified ? 'verified' : 'unverified';
  const wasVerified = previousStatus === 'verified';
  const hadVerifiedAt = current.verifiedAt !== null && current.verifiedAt !== undefined;

  let transition: VerificationTransition;
  if (result.verified) {
    if (wasVerified) {
      transition = 'no_change';
    } else if (hadVerifiedAt) {
      transition = 'recovery';
    } else {
      transition = 'first_pass';
    }
  } else {
    if (wasVerified) {
      transition = 'regression';
    } else if (!hadVerifiedAt) {
      transition = 'first_fail';
    } else {
      transition = 'no_change';
    }
  }

  const updateValues: Record<string, unknown> = {
    status: newStatus,
    verificationCacheAt: new Date(),
    verificationCacheResult: result,
  };
  if (transition === 'first_pass') {
    updateValues.verifiedAt = new Date();
  }

  await db.update(domains).set(updateValues).where(eq(domains.id, domainId));

  return { previousStatus, newStatus, transition };
}

/** Enrich domain rows with TLS cert summary from ssl_certificates. */
async function enrichWithCertInfo(
  db: Database,
  rows: (typeof domains.$inferSelect)[],
): Promise<(typeof domains.$inferSelect & {
  tlsCertStatus: 'active' | 'expiring' | 'expired' | 'pending' | 'failed' | 'none';
  tlsCertIssuer: string | null;
  tlsCertExpiresAt: string | null;
  tlsCertWildcard: boolean;
  tlsCertError: string | null;
  tlsCertErrorAt: string | null;
  tlsCertIssuerName: string | null;
  tlsCertFallbackActive: boolean;
})[]> {
  if (rows.length === 0) return [];
  const domainIds = rows.map((r) => r.id);
  const certs = await db
    .select({
      domainId: sslCertificates.domainId,
      issuer: sslCertificates.issuer,
      subject: sslCertificates.subject,
      notBefore: sslCertificates.notBefore,
      expiresAt: sslCertificates.expiresAt,
      // An uploaded certificate is renewed by nobody, whatever the domain's
      // auto-renew flag says (the upload does not clear it).
      managed: sql<boolean>`${sslCertificates.privateKeyEncrypted} = ${MANAGED_CERT_PLACEHOLDER}`,
      status: sslCertificates.status,
      lastError: sslCertificates.lastError,
      lastErrorAt: sslCertificates.lastErrorAt,
      issuerName: sslCertificates.issuerName,
      isWildcard: sslCertificates.isWildcard,
      fallbackActive: sslCertificates.fallbackActive,
    })
    .from(sslCertificates)
    .where(inArray(sslCertificates.domainId, domainIds));

  const certMap = new Map(certs.map((c) => [c.domainId, c]));
  const now = new Date();

  return rows.map((row) => {
    const cert = certMap.get(row.id);
    if (!cert) {
      return {
        ...row,
        tlsCertStatus: row.sslAutoRenew ? 'pending' as const : 'none' as const,
        tlsCertIssuer: null,
        tlsCertExpiresAt: null,
        tlsCertWildcard: false,
        tlsCertError: null,
        tlsCertErrorAt: null,
        tlsCertIssuerName: null,
        tlsCertFallbackActive: false,
      };
    }
    // Judged against the certificate's own lifetime and renewal schedule
    // (certificates/renewal-policy.ts): an auto-renewed certificate is
    // "expiring" only once renewal is overdue, never while it is merely
    // inside its renewal window.
    const expiry = certificateExpiryState(
      { notBefore: cert.notBefore, notAfter: cert.expiresAt },
      { autoRenewed: row.sslAutoRenew === 1 && cert.managed === true, now },
    );
    const expired = expiry === 'expired';
    const expiring = expiry === 'expiring';
    const isWildcard = cert.isWildcard === 1 || (cert.subject?.startsWith('*.') ?? false);

    // Issuance state comes FIRST: a domain whose order is failing has no
    // usable certificate, and reporting the expiry of a cert that was
    // never issued (or has since been replaced by a failing renewal) is
    // exactly the reassurance that hid this class of bug.
    const issuanceState =
      cert.status === 'failed'
        ? ('failed' as const)
        : cert.expiresAt === null && (cert.status === 'issuing' || cert.status === 'unknown')
          ? ('pending' as const)
          : null;

    return {
      ...row,
      tlsCertStatus:
        issuanceState ??
        ((expired ? 'expired' : expiring ? 'expiring' : 'active') as 'active' | 'expiring' | 'expired'),
      tlsCertIssuer: cert.issuer ?? null,
      tlsCertExpiresAt: cert.expiresAt ? cert.expiresAt.toISOString() : null,
      tlsCertWildcard: isWildcard,
      tlsCertError: cert.lastError ?? null,
      tlsCertErrorAt: cert.lastErrorAt ? cert.lastErrorAt.toISOString() : null,
      tlsCertIssuerName: cert.issuerName ?? null,
      tlsCertFallbackActive: cert.fallbackActive === 1,
    };
  });
}
import type { DomainDeletePreview } from '@insula/api-contracts';
import { encodeListCursor, listCursorCondition, listOrderBy, listSortKeySelect, resolveListSort, withoutSortKey, type SortFields } from '../../shared/list-sort.js';

export interface CreateDomainOptions {
  /**
   * Skip the cross-account overlap check (overlap.ts). For staff only: an
   * operator may give a tenant a subdomain of another tenant's domain, or of
   * the platform apex, on purpose. A tenant adding its own domain never may.
   */
  readonly allowCrossAccountOverlap?: boolean;
}

export async function createDomain(
  db: Database,
  tenantId: string,
  rawInput: CreateDomainInput & { master_ip?: string; dns_group_id?: string },
  k8s?: K8sClients,
  opts: CreateDomainOptions = {},
) {
  // DNS names are case-insensitive, so `Example.test` IS `example.test`. The
  // contract schema lowercases already; this covers callers that bypass it.
  const input = { ...rawInput, domain_name: normalizeDomainName(rawInput.domain_name) };

  // Verify tenant exists
  const tenant = await getTenantById(db, tenantId);
  assertTenantActive(tenant, 'configure domains');

  // Secondary DNS mode requires master_ip
  if (input.dns_mode === 'secondary' && !input.master_ip) {
    throw new ApiError(
      'MISSING_REQUIRED_FIELD',
      'master_ip is required when dns_mode is secondary',
      400,
      { field: 'master_ip' },
    );
  }

  // SYSTEM tenant reservation (ADR-040 §3 Q5): block hostnames the
  // platform uses for its own UIs/services for ALL non-system tenants.
  // The SYSTEM tenant owns platform-managed hostnames (mail, admin,
  // webmail, etc.) so it must be ABLE to register them as proper
  // `domains` rows for the routing pipeline. The bootstrap path
  // populates the apex via a direct DB insert (skipping this function),
  // but operator-driven SYSTEM-owned subdomains (e.g. for transactional
  // mailboxes under noreply.<apex>) need this path. Skip the reserved
  // check only when the caller is the SYSTEM tenant.
  let platformApex = '';
  if (!tenant.isSystem) {
    const reserved = await getReservedPlatformHostnames(db);
    platformApex = reserved.apex;
    const requestedHost = input.domain_name;
    if (reserved.fqdns.has(requestedHost)) {
      const reason = reserved.reasons.get(requestedHost) ?? 'platform-reserved hostname';
      throw new ApiError(
        'RESERVED_PLATFORM_HOSTNAME',
        `'${requestedHost}' is reserved for platform use (${reason}). It cannot be registered as a tenant domain.`,
        409,
        {
          hostname: requestedHost,
          reservedFor: reason,
          operatorError: {
            code: 'RESERVED_PLATFORM_HOSTNAME',
            title: 'Reserved platform hostname',
            detail: `'${requestedHost}' is used by the platform itself (${reason}). It cannot be registered as a tenant domain.`,
            remediation: [
              'Pick a different hostname for the tenant domain.',
              'If the platform should no longer use this hostname, update Settings → Platform URLs first.',
            ],
            retryable: false,
          },
        },
      );
    }
  }

  // Resolve DNS group: use provided, or fall back to default
  let dnsGroupId = input.dns_group_id ?? null;
  if (!dnsGroupId) {
    const defaultGroup = await getDefaultGroup(db);
    if (defaultGroup) {
      dnsGroupId = defaultGroup.id;
    }
  }

  // Validate group exists if provided
  const group = dnsGroupId ? await getProviderGroupById(db, dnsGroupId) : null;

  // Whether the platform will run this domain's zone, and with which apex NS
  // set, is decided before the row is written: a refusal below used to leave
  // the domain behind, so the retry it asked for failed as a duplicate.
  const activeServers = await getActiveServersForDomainGroup(db, dnsGroupId).catch(() => []);
  // Apex NS set for the new zone, from the domain's provider group.
  // Deduped: PowerDNS rejects an RRset containing the same record twice with
  // a 422, which silently took out zone provisioning for any group that had
  // a hostname entered twice.
  const groupNsHostnames = group
    ? Array.from(new Set((group.nsHostnames ?? []).map((ns) => ns.trim()).filter(Boolean)))
    : [];
  const isSecondary = input.dns_mode === 'secondary' && Boolean(input.master_ip);
  const platformOwnsZone = canManageDnsZone({
    dnsMode: input.dns_mode,
    activeServers: activeServers.map((s) => ({
      id: s.id,
      providerType: s.providerType,
      enabled: s.enabled,
      role: s.role,
    })),
  });

  if (platformOwnsZone && groupNsHostnames.length === 0) {
    // Refuse rather than mint a lame delegation. A primary zone whose NS
    // records point at names that don't exist resolves for nobody, and the
    // old code produced exactly that silently.
    throw new ApiError(
      'DNS_GROUP_MISSING_NAMESERVERS',
      `Cannot provision a primary DNS zone for '${input.domain_name}': its DNS provider group has no nameserver hostnames configured.`,
      400,
      {
        domain: input.domain_name,
        dnsGroupId,
        operatorError: {
          code: 'DNS_GROUP_MISSING_NAMESERVERS',
          title: 'DNS provider group has no nameservers',
          detail:
            `A primary zone needs an apex NS record set. The provider group assigned to '${input.domain_name}' ` +
            `has an empty ns_hostnames list, so the zone would be created pointing at nameservers that do not exist.`,
          remediation: [
            'Open Settings → DNS → Provider Groups and set the nameserver hostnames (e.g. ns1./ns2. of your DNS servers).',
            'Then create the domain again.',
          ],
          retryable: true,
        },
      },
    );
  }

  const id = crypto.randomUUID();
  // The duplicate and overlap checks and the insert hold one advisory lock,
  // keyed on the name's last two labels: any two names that could overlap
  // share them, so two tenants adding `example.test` and `shop.example.test`
  // at once cannot both pass the check.
  await db.transaction(async (txRaw) => {
    const tx = txRaw as unknown as Database;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`domain-name/${input.domain_name.split('.').slice(-2).join('.')}`}, 0))`);

    // Check for duplicate domain name. Case-insensitive: rows written before
    // names were lowercased may hold capitals, and a second row that differs
    // only in case would share the first one's zone and hostnames.
    const [existing] = await tx
      .select({ id: domains.id })
      .from(domains)
      .where(sql`lower(${domains.domainName}) = ${input.domain_name}`);
    if (existing) {
      throw duplicateEntry('domain', input.domain_name);
    }

    if (!tenant.isSystem && !opts.allowCrossAccountOverlap) {
      await assertNoCrossAccountOverlap(tx, tenantId, input.domain_name, platformApex);
    }

    await tx.insert(domains).values({
      id,
      tenantId,
      domainName: input.domain_name,
      dnsMode: input.dns_mode,
      masterIp: input.dns_mode === 'secondary' ? (input.master_ip ?? null) : null,
      deploymentId: input.deployment_id ?? null,
      dnsGroupId,
      status: 'unverified',
    });
  });

  const [created] = await db.select().from(domains).where(eq(domains.id, id));

  // ─── DNS zone provisioning ──────────────────────────────────────────────
  //
  // ONLY when the platform is authoritative for the zone. This block used to
  // run for every dnsMode except `secondary`, which meant `cname` domains —
  // where DNS is by definition the customer's to run — still got a zone
  // created on the platform's own servers. That is not merely useless, it is
  // destructive: creating `x.<apex>` as a child zone makes the name EXIST,
  // and per RFC 4592 a wildcard never covers a name that exists, so the
  // platform's own `*.<apex>` stopped resolving for that host.
  //
  // `canManageDnsZone()` is the same predicate dns-records/service.ts already
  // gates record CRUD on — which is why records were correctly skipped in
  // cname mode while the zone was created anyway. Now both agree.
  const encryptionKey = process.env.PLATFORM_ENCRYPTION_KEY ?? '0'.repeat(64) /* Dev-only fallback — production requires PLATFORM_ENCRYPTION_KEY env var */;

  if (isSecondary || platformOwnsZone) {
    for (const server of activeServers) {
      try {
        const provider = getProviderForServer(server, encryptionKey);
        if (isSecondary && provider.createSlaveZone) {
          await provider.createSlaveZone(input.domain_name, input.master_ip as string);
        } else if (platformOwnsZone) {
          const zoneKind = (server.zoneDefaultKind as 'Native' | 'Master') ?? 'Native';
          // NS comes from the group — providers no longer invent placeholders.
          await provider.createZone(input.domain_name, zoneKind, groupNsHostnames);
        }
      } catch (err) {
        // Still non-blocking (one unreachable server must not fail the whole
        // domain), but NEVER silent again — the previous bare `catch {}` with
        // no logging is why broken zones went unnoticed for weeks.
        console.warn(
          `[dns] Zone provisioning failed for '${input.domain_name}' on ${server.displayName}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }

    // Import the records the new zone already has (SOA, NS, …) into the local table.
    if (created) {
      try {
        const { importRemoteOnlyRecords } = await import('../dns-records/service.js');
        await importRemoteOnlyRecords(db, tenantId, created.id);
      } catch (err) {
        console.warn(
          `[dns] Initial record sync failed for '${input.domain_name}':`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  } else {
    console.log(
      `[dns] Skipping zone provisioning for '${input.domain_name}' — platform is not authoritative ` +
        `(dnsMode=${input.dns_mode}). Customer-managed DNS: creating a zone here would shadow the platform wildcard.`,
    );
  }

  // Auto-create ingress route if workload was selected
  if (input.deployment_id && created) {
    try {
      await createRoute(db, created.id, tenantId, input.domain_name, input.deployment_id);
    } catch (err) {
      // Route creation failure shouldn't block domain creation, but
      // MUST be logged. A silently-swallowed createRoute leaves the
      // operator with a domain in the API and no Ingress in K8s
      // (the "domain shows OK in UI but HTTPS hits fake cert + 404"
      // bug they hit on x.staging.example.test).
      console.warn(`[domains.createDomain] createRoute failed for ${input.domain_name} → deployment ${input.deployment_id}: ${(err as Error).message}`);
    }
  }

  // Reconcile Ingress in k8s
  if (k8s) {
    const tenant = await getTenantById(db, tenantId);
    if (tenant.kubernetesNamespace) {
      try {
        await reconcileIngress(db, k8s, tenantId, tenant.kubernetesNamespace);
      } catch (err) {
        // Ingress reconciliation failure shouldn't block domain creation
        // BUT must be logged — silent swallowing was the root cause of
        // "domain shows OK in API but Ingress missing in K8s" bugs that
        // had operators add domains via UI and hit 404 + fake cert.
        console.warn(`[domains.createDomain] reconcileIngress failed for ${tenant.kubernetesNamespace} (domain=${input.domain_name}): ${(err as Error).message}`);
      }
    }
  }

  // Auto-provision TLS certificate via cert-manager
  if (k8s) {
    try {
      await ensureDomainCertificate(db, k8s, id);
    } catch (err) {
      // Non-blocking — cert can be provisioned later via reconciler
      console.warn(`[domains.createDomain] ensureDomainCertificate failed for ${input.domain_name}: ${(err as Error).message}`);
    }
  }

  // Phase 2: fire-and-forget post-create DNS verification. No notification on
  // the immediate result — DNS may not have propagated. The 72h grace
  // notification (in the verification cron) covers brand-new domains.
  void (async () => {
    try {
      const { verifyDomain: runVerify, getPlatformConfig } = await import('./verification.js');
      const platformConfig = await getPlatformConfig(db);
      const result = await runVerify(input.domain_name, input.dns_mode, platformConfig, db);
      const { transition } = await setDomainVerificationStatus(db, id, result);

      // The ensureDomainCertificate call ABOVE ran while this domain was still
      // 'unverified', so the gate skipped it. Ask again now that the domain has
      // actually verified — otherwise it waits for the hourly cron.
      if (k8s && shouldIssueCertificateAfter(transition)) {
        try {
          await ensureDomainCertificate(db, k8s, id);
        } catch (certErr) {
          // Non-blocking: the ingress reconciler retries, and a cert failure
          // must not make domain creation look broken.
          console.warn(
            `[domains.createDomain] post-verification ensureDomainCertificate failed for ${input.domain_name}: ${(certErr as Error).message}`,
          );
        }
        // Re-reconcile the tenant IngressRoute too. The reconcile that ran at
        // route/domain creation happened while this domain was still
        // 'unverified', so ensureRouteCertificate skipped and the IngressRoute
        // was built with NO tls.secretName — Traefik serves its DEFAULT cert
        // for the host. The Certificate going Ready moments later changes
        // nothing on its own: no reconcile loop revisits tenant IngressRoutes,
        // so the route would keep the default cert until some unrelated
        // mutation re-reconciled. (Caught by integration-all: `cert-manager
        // Certificate Ready=True (after 20s)` followed by `TLS cert does NOT
        // cover <host> … cert names: …traefik.default`.)
        try {
          await reconcileIngress(db, k8s, tenantId, tenant.kubernetesNamespace);
        } catch (ingErr) {
          console.warn(
            `[domains.createDomain] post-verification reconcileIngress failed for ${tenant.kubernetesNamespace}: ${(ingErr as Error).message}`,
          );
        }
      }
    } catch (err) {
      // Non-fatal — domain stays 'unverified' until next cron tick
      console.warn(`[domains.createDomain] post-create verify failed: ${(err as Error).message}`);
    }
  })();

  return created;
}

export async function getDomainById(db: Database, tenantId: string, domainId: string) {
  const [domain] = await db
    .select()
    .from(domains)
    .where(and(eq(domains.id, domainId), eq(domains.tenantId, tenantId)));
  if (!domain) throw domainNotFound(domainId);
  return domain;
}

/** Columns the admin Domains list sorts by on the server. The Tenant column sorts by the tenant's NAME. */
export const ADMIN_DOMAIN_SORT_FIELDS: SortFields = {
  domainName: { expr: domains.domainName, kind: 'text' },
  tenantName: { expr: sql`(SELECT t.name FROM tenants t WHERE t.id = ${domains.tenantId})`, kind: 'text' },
  status: { expr: domains.status, kind: 'text' },
  dnsMode: { expr: domains.dnsMode, kind: 'text' },
  sslAutoRenew: { expr: domains.sslAutoRenew, kind: 'numeric' },
  createdAt: { expr: domains.createdAt, kind: 'timestamp' },
};

export async function listAllDomains(
  db: Database,
  params: { limit: number; cursor?: string; sortParam?: string; search?: string },
): Promise<{ data: typeof domains.$inferSelect[]; pagination: PaginationMeta }> {
  const { limit, cursor, search } = params;
  const sort = resolveListSort(params.sortParam, ADMIN_DOMAIN_SORT_FIELDS, { field: 'createdAt', direction: 'desc' });

  const conditions = [];
  if (search) {
    conditions.push(ilike(domains.domainName, likePattern(search)));
  }
  const after = listCursorCondition(cursor, 'domain', sort, ADMIN_DOMAIN_SORT_FIELDS, domains.id);
  if (after) conditions.push(after);

  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db
    .select({ ...getTableColumns(domains), sortKey: listSortKeySelect(sort, ADMIN_DOMAIN_SORT_FIELDS) })
    .from(domains)
    .where(where)
    .orderBy(...listOrderBy(sort, ADMIN_DOMAIN_SORT_FIELDS, domains.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore && page.length > 0
    ? encodeListCursor('domain', sort, page[page.length - 1])
    : null;
  const data = withoutSortKey(page);

  const countConditions = [];
  if (search) {
    countConditions.push(ilike(domains.domainName, likePattern(search)));
  }
  const countWhere = countConditions.length > 0 ? and(...countConditions) : undefined;
  const [countResult] = await db.select({ count: sql<number>`count(*)` }).from(domains).where(countWhere);

  const enriched = await enrichWithCertInfo(db, data);
  return {
    data: enriched,
    pagination: {
      cursor: nextCursor,
      has_more: hasMore,
      page_size: enriched.length,
      total_count: Number(countResult?.count ?? 0),
    },
  };
}

export async function listDomains(
  db: Database,
  tenantId: string,
  params: { limit: number; cursor?: string; sortParam?: string; search?: string },
): Promise<{ data: typeof domains.$inferSelect[]; pagination: PaginationMeta }> {
  const { limit, cursor, search } = params;
  // Same fields as the admin list (its Tenant column is constant here).
  const sort = resolveListSort(params.sortParam, ADMIN_DOMAIN_SORT_FIELDS, { field: 'createdAt', direction: 'desc' });

  const conditions = [eq(domains.tenantId, tenantId)];
  if (search) {
    conditions.push(ilike(domains.domainName, likePattern(search)));
  }
  // The total counts the tenant's (searched) domains; the cursor only narrows the page.
  const filterWhere = and(...conditions);
  const after = listCursorCondition(cursor, 'domain', sort, ADMIN_DOMAIN_SORT_FIELDS, domains.id);
  const where = after ? and(...conditions, after) : filterWhere;

  const rows = await db
    .select({ ...getTableColumns(domains), sortKey: listSortKeySelect(sort, ADMIN_DOMAIN_SORT_FIELDS) })
    .from(domains)
    .where(where)
    .orderBy(...listOrderBy(sort, ADMIN_DOMAIN_SORT_FIELDS, domains.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const nextCursor = hasMore && page.length > 0
    ? encodeListCursor('domain', sort, page[page.length - 1])
    : null;
  const data = withoutSortKey(page);

  const [countResult] = await db.select({ count: sql<number>`count(*)` }).from(domains).where(filterWhere);

  const enriched = await enrichWithCertInfo(db, data);
  return {
    data: enriched,
    pagination: {
      cursor: nextCursor,
      has_more: hasMore,
      page_size: enriched.length,
      total_count: Number(countResult?.count ?? 0),
    },
  };
}

export async function updateDomain(db: Database, tenantId: string, domainId: string, input: UpdateDomainInput & { dns_group_id?: string | null }, k8s?: K8sClients) {
  await getDomainById(db, tenantId, domainId);

  const updateValues: Record<string, unknown> = {};
  if (input.dns_mode !== undefined) updateValues.dnsMode = input.dns_mode;
  if (input.ssl_auto_renew !== undefined) updateValues.sslAutoRenew = input.ssl_auto_renew ? 1 : 0;
  if (input.status !== undefined) updateValues.status = input.status;
  if (input.deployment_id !== undefined) updateValues.deploymentId = input.deployment_id;
  if (input.dns_group_id !== undefined) updateValues.dnsGroupId = input.dns_group_id;

  if (Object.keys(updateValues).length > 0) {
    await db.update(domains).set(updateValues).where(eq(domains.id, domainId));
  }

  // Reconcile Ingress if workload mapping or DNS mode changed
  if (k8s && (input.deployment_id !== undefined || input.dns_mode !== undefined)) {
    const tenant = await getTenantById(db, tenantId);
    if (tenant.kubernetesNamespace) {
      try {
        await reconcileIngress(db, k8s, tenantId, tenant.kubernetesNamespace);
      } catch (err) {
        console.warn(`[domains.updateDomain] reconcileIngress failed for ${tenant.kubernetesNamespace}: ${(err as Error).message}`);
      }
    }
  }

  // Phase 2c: if dnsMode changed, the cert strategy may have changed
  // too (e.g. primary → cname flips a wildcard DNS-01 cert back to a
  // per-hostname HTTP-01 cert). Re-run the domain cert ensurer so the
  // new issuer is picked up on the next reconcile.
  if (k8s && input.dns_mode !== undefined) {
    try {
      await ensureDomainCertificate(db, k8s, domainId);
    } catch (err) {
      console.warn(`[domains.updateDomain] ensureDomainCertificate failed: ${(err as Error).message}`);
    }
  }

  return getDomainById(db, tenantId, domainId);
}

export interface DeleteDomainResult {
  readonly deleted: {
    readonly emailDomains: number;
    readonly mailboxes: number;
    readonly aliases: number;
    readonly dnsRecords: number;
    readonly ingressRoutes: number;
  };
}

export async function deleteDomain(
  db: Database,
  tenantId: string,
  domainId: string,
  k8s?: K8sClients,
): Promise<DeleteDomainResult> {
  const domainRow = await getDomainById(db, tenantId, domainId);

  // The platform's own domains belong to the SYSTEM tenant (ADR-040), which
  // cannot be deleted. Deleting its apex would also delete the platform's DNS
  // zone at the provider below. The single DELETE route never refused it, and
  // the admin bulk delete now runs this same function, so the guard is here.
  const owner = await getTenantById(db, tenantId);
  if (owner.isSystem) {
    throw new ApiError(
      'SYSTEM_DOMAIN_PROTECTED',
      `${domainRow.domainName} belongs to the SYSTEM tenant — the platform's own domains cannot be deleted`,
      409,
    );
  }

  // Resolve DNS servers BEFORE deleting the domain (need dnsGroupId which is on the domain row)
  const encryptionKey = process.env.PLATFORM_ENCRYPTION_KEY ?? '0'.repeat(64);
  let dnsServersToClean: Awaited<ReturnType<typeof getActiveServersForDomain>> = [];
  try {
    dnsServersToClean = await getActiveServersForDomain(db, domainId);
  } catch { /* no servers */ }

  // Phase 3 round-3: capture cascade counts BEFORE the delete so we
  // can return them to the caller for audit logging and UI feedback.
  // The FK cascades from migration 0020 handle the actual row removal
  // atomically when we delete the domains row below.
  const edRows = await db
    .select({ id: emailDomains.id, stalwartDomainId: emailDomains.stalwartDomainId })
    .from(emailDomains)
    .where(eq(emailDomains.domainId, domainId));
  const edIds = edRows.map((r) => r.id);

  const mailboxCount = edIds.length > 0
    ? Number(
      (await db
        .select({ count: sql<number>`count(*)` })
        .from(mailboxes)
        .where(inArray(mailboxes.emailDomainId, edIds)))[0]?.count ?? 0,
    )
    : 0;
  const aliasCount = edIds.length > 0
    ? Number(
      (await db
        .select({ count: sql<number>`count(*)` })
        .from(emailAliases)
        .where(inArray(emailAliases.emailDomainId, edIds)))[0]?.count ?? 0,
    )
    : 0;
  const dnsRecordCount = Number(
    (await db
      .select({ count: sql<number>`count(*)` })
      .from(dnsRecords)
      .where(eq(dnsRecords.domainId, domainId)))[0]?.count ?? 0,
  );
  const ingressRouteCount = Number(
    (await db
      .select({ count: sql<number>`count(*)` })
      .from(ingressRoutes)
      .where(eq(ingressRoutes.domainId, domainId)))[0]?.count ?? 0,
  );

  // Phase 3 round-3: tear down the per-email-domain webmail Ingress
  // for every email_domains row BEFORE the FK cascade nukes the DB
  // row. removeWebmailIngress reads the DB to resolve the hostname
  // and namespace, so it must run while the rows still exist.
  if (k8s) {
    for (const edId of edIds) {
      try {
        await removeWebmailIngress(db, k8s, edId);
      } catch (err) {
        console.warn(
          `[domains] removeWebmailIngress failed for ${edId}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  // Phase 2c: delete TLS cert before the domain row — deleteDomainCertificate
  // reads the domain to resolve the tenant namespace and cert name.
  if (k8s) {
    try {
      await deleteDomainCertificate(db, k8s, domainId);
    } catch {
      // Non-blocking — logged inside the cert module
    }
  }

  // Stalwart-side cleanup (mailbox principals → DKIM → Domain
  // principal) BEFORE the FK cascade removes the rows the helper
  // reads. The SQL cascade only ever touched the platform DB — every
  // deleted domain used to strand its Stalwart Domain + DKIM rows
  // forever. Best-effort: failures are
  // logged inside the helper and never block the delete.
  for (const ed of edRows) {
    await destroyStalwartArtifactsForEmailDomain(db, ed);
  }

  // Delete domain from DB. Migration 0020 added ON DELETE CASCADE for
  // email_domains, mailboxes, email_aliases, dns_records, and
  // ingress_routes → domains, so all child rows disappear atomically.
  await db.delete(domains).where(eq(domains.id, domainId));

  // Delete zone from DNS servers
  for (const server of dnsServersToClean) {
    try {
      const provider = getProviderForServer(server, encryptionKey);
      await provider.deleteZone(domainRow.domainName);
      console.log(`[dns] Deleted zone ${domainRow.domainName} from ${server.displayName}`);
    } catch (err) {
      console.warn(`[dns] Failed to delete zone ${domainRow.domainName} from ${server.displayName}:`, err instanceof Error ? err.message : String(err));
    }
  }

  // Reconcile Ingress after domain removal
  if (k8s) {
    const tenant = await getTenantById(db, tenantId);
    if (tenant.kubernetesNamespace) {
      try {
        await reconcileIngress(db, k8s, tenantId, tenant.kubernetesNamespace);
      } catch {
        // Non-blocking
      }
    }
  }

  return {
    deleted: {
      emailDomains: edIds.length,
      mailboxes: mailboxCount,
      aliases: aliasCount,
      dnsRecords: dnsRecordCount,
      ingressRoutes: ingressRouteCount,
    },
  };
}

// Phase 3 round-3: dynamic delete preview. Returns the exact set of
// resources that deleteDomain would remove, with enough detail for
// the UI to list each one by name. Pure read — no side effects.
// Review HIGH-3: the DomainDeletePreview type is the single source of
// truth in @insula/api-contracts; see packages/api-contracts/src/domains.ts.
export async function getDomainDeletePreview(
  db: Database,
  tenantId: string,
  domainId: string,
): Promise<DomainDeletePreview> {
  const domainRow = await getDomainById(db, tenantId, domainId);

  // DNS records for this domain
  const dnsRecordRows = await db
    .select({
      id: dnsRecords.id,
      type: dnsRecords.recordType,
      name: dnsRecords.recordName,
    })
    .from(dnsRecords)
    .where(eq(dnsRecords.domainId, domainId));

  // Email domain (0 or 1 due to unique index on domainId)
  const [edRow] = await db
    .select({
      id: emailDomains.id,
      webmailEnabled: emailDomains.webmailEnabled,
    })
    .from(emailDomains)
    .where(eq(emailDomains.domainId, domainId));

  let emailDomainInfo: DomainDeletePreview['emailDomain'] = null;
  if (edRow) {
    const mailboxRows = await db
      .select({ id: mailboxes.id, fullAddress: mailboxes.fullAddress })
      .from(mailboxes)
      .where(eq(mailboxes.emailDomainId, edRow.id));
    const aliasRows = await db
      .select({ id: emailAliases.id, sourceAddress: emailAliases.sourceAddress })
      .from(emailAliases)
      .where(eq(emailAliases.emailDomainId, edRow.id));
    emailDomainInfo = {
      id: edRow.id,
      webmailEnabled: Boolean(edRow.webmailEnabled),
      mailboxes: mailboxRows,
      aliases: aliasRows,
    };
  }

  // Ingress routes for this domain
  const routeRows = await db
    .select({ id: ingressRoutes.id, hostname: ingressRoutes.hostname })
    .from(ingressRoutes)
    .where(eq(ingressRoutes.domainId, domainId));

  const webmailIngressHostname = emailDomainInfo && emailDomainInfo.webmailEnabled
    ? `webmail.${domainRow.domainName}`
    : null;

  return {
    domainName: domainRow.domainName,
    dnsRecords: dnsRecordRows,
    emailDomain: emailDomainInfo,
    ingressRoutes: routeRows,
    webmailIngressHostname,
  };
}

/**
 * Migrate a domain's DNS from one provider group to another.
 * Flow:
 * 1. Get domain + current records from local DB
 * 2. Create zone on target group's servers
 * 3. Sync all records to target group
 * 4. Update domain.dnsGroupId
 * 5. Delete zone from old group's servers
 * 6. Return success
 */
export async function migrateDomainDns(
  db: Database,
  tenantId: string,
  domainId: string,
  targetGroupId: string,
) {
  const domainRow = await getDomainById(db, tenantId, domainId);
  const encryptionKey = process.env.PLATFORM_ENCRYPTION_KEY ?? '0'.repeat(64);

  // Validate target group exists
  await getProviderGroupById(db, targetGroupId);

  // Import the records only the old provider has (NS, SOA, hand-made ones) into
  // the local table first. Additive: the local rows are what gets pushed to the
  // target, and the old replace-everything sync lost any the old server lacked.
  try {
    const { importRemoteOnlyRecords } = await import('../dns-records/service.js');
    await importRemoteOnlyRecords(db, tenantId, domainId);
    const synced = await db.select().from(dnsRecords).where(eq(dnsRecords.domainId, domainId));
    console.log(`[dns-migrate] Synced ${synced.length} records from source provider for ${domainRow.domainName}`);
  } catch (err) {
    console.warn(`[dns-migrate] Failed to sync from source provider:`, err instanceof Error ? err.message : String(err));
  }

  // Get current records (now includes synced NS/SOA from provider)
  const records = await db.select().from(dnsRecords).where(eq(dnsRecords.domainId, domainId));
  console.log(`[dns-migrate] ${records.length} records to push to target for ${domainRow.domainName}`);

  // Determine old group servers
  const oldGroupId = domainRow.dnsGroupId;
  const oldServers = oldGroupId
    ? await getPrimaryServersForGroup(db, oldGroupId)
    : await getActiveServers(db);

  // Get target group servers
  const targetServers = await getPrimaryServersForGroup(db, targetGroupId);
  if (targetServers.length === 0) {
    throw new ApiError('NO_TARGET_SERVERS', 'Target group has no primary servers', 400);
  }

  // A zone is created with its group's nameservers or not at all (providers
  // refuse placeholder NS). Say so before anything moves.
  const targetGroup = await getProviderGroupById(db, targetGroupId);
  if (!targetGroup.nsHostnames || targetGroup.nsHostnames.length === 0) {
    throw new ApiError(
      'TARGET_GROUP_NO_NAMESERVERS',
      `DNS provider group '${targetGroup.name}' has no nameservers configured, so the zone cannot be created there. Add its NS hostnames first.`,
      400,
    );
  }

  // Step 1: Create zone on target group's servers. This used to pass no
  // nameservers: the provider refused, the empty catch swallowed it, and
  // every record was then pushed into a zone that did not exist — the move
  // aborted with "all record pushes failed" every time. An existing zone is
  // returned as is, so a failure here is real; it is logged, and the push
  // count below decides whether the move goes ahead.
  for (const server of targetServers) {
    try {
      const provider = getProviderForServer(server, encryptionKey);
      const zoneKind = (server.zoneDefaultKind as 'Native' | 'Master') ?? 'Native';
      await provider.createZone(domainRow.domainName, zoneKind, targetGroup.nsHostnames);
    } catch (err) {
      console.warn(`[dns-migrate] Creating zone ${domainRow.domainName} on ${server.displayName} failed:`, err instanceof Error ? err.message : String(err));
    }
  }

  // Replace auto-created NS records with target group's configured nameservers
  if (targetGroup.nsHostnames && targetGroup.nsHostnames.length > 0) {
    for (const server of targetServers) {
      try {
        const provider = getProviderForServer(server, encryptionKey);
        if (provider.replaceNsRecords) {
          await provider.replaceNsRecords(domainRow.domainName, targetGroup.nsHostnames);
        }
      } catch (err) {
        console.warn(`[dns-migrate] Failed to set NS records on ${server.displayName}:`, err instanceof Error ? err.message : String(err));
      }
    }
  }

  // Step 2: Sync all records to target group — track failures
  let pushFailures = 0;
  for (const record of records) {
    for (const server of targetServers) {
      try {
        const provider = getProviderForServer(server, encryptionKey);
        await provider.createRecord(domainRow.domainName, {
          type: record.recordType,
          name: record.recordName ?? '@',
          content: record.recordValue ?? '',
          ttl: record.ttl ?? 3600,
          priority: record.priority ?? undefined,
          // An SRV row without these cannot be written at all.
          weight: record.weight ?? undefined,
          port: record.port ?? undefined,
        });
      } catch (err) {
        pushFailures++;
        console.warn(`[dns-migrate] Failed to push ${record.recordType} ${record.recordName} to ${server.displayName}:`, err instanceof Error ? err.message : String(err));
      }
    }
  }

  // If ALL record pushes failed, abort — don't delete the old zone
  if (records.length > 0 && pushFailures === records.length * targetServers.length) {
    throw new ApiError('MIGRATION_FAILED', `Migration aborted: all ${pushFailures} record pushes to the target group failed. The old zone has been preserved. Check that the target group has a working DNS server.`, 500);
  }

  // Step 3: Update domain.dnsGroupId
  await db.update(domains).set({ dnsGroupId: targetGroupId }).where(eq(domains.id, domainId));
  console.log(`[dns-migrate] Updated ${domainRow.domainName} to group ${targetGroupId} (${pushFailures} push failures)`);

  // Step 4: Delete zone from old group's servers
  for (const server of oldServers) {
    try {
      const provider = getProviderForServer(server, encryptionKey);
      await provider.deleteZone(domainRow.domainName);
      console.log(`[dns-migrate] Deleted zone ${domainRow.domainName} from ${server.displayName}`);
    } catch (err) {
      console.warn(`[dns-migrate] Failed to delete zone from ${server.displayName}:`, err instanceof Error ? err.message : String(err));
    }
  }

  return getDomainById(db, tenantId, domainId);
}
