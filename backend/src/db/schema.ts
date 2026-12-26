import {
  pgTable,
  pgEnum,
  varchar,
  text,
  integer,
  numeric,
  bigint,
  bigserial,
  boolean,
  timestamp,
  jsonb,
  uuid,
  inet,
  customType,
  uniqueIndex,
  index,
  primaryKey,
  doublePrecision,
} from 'drizzle-orm/pg-core';
import { sql, isNotNull } from 'drizzle-orm';
import type {
  BackupDatabaseDumps,
  CatalogEntryResponse,
  CustomDeploymentSpec,
  ImapSyncJobStatus,
  LifecycleHookErrorEnvelope,
  NotificationDeliveryStatus,
  PlatformStorageApplyRun as ApplyRunContract,
  PleskDiscoveryResponse,
  WebmailStatus,
} from '@insula/api-contracts';

// PostgreSQL bytea — Drizzle has no first-class bytea helper, so we
// declare a custom type that maps Buffer ↔ bytea. Used for WebAuthn
// credential ids, public keys, challenges, and the random
// passkey_user_handle (migration 0061).
const bytea = customType<{ data: Buffer; default: false }>({
  dataType() { return 'bytea'; },
});

// ─── Enums ───

export const panelEnum = pgEnum('panel', ['admin', 'tenant']);
export const userStatusEnum = pgEnum('user_status', ['active', 'disabled', 'pending']);
export const regionStatusEnum = pgEnum('region_status', ['active', 'maintenance', 'offline']);
// ADR-062. The tier IS the kernel share weight — 5m/30m/100m land on
// cpu.weight 1/2/4. See CPU_TIER_MILLICORES in @insula/api-contracts.
export const cpuTierEnum = pgEnum('cpu_tier', ['normal', 'high', 'highest']);
// Per-tenant switch. Existing tenants stay 'legacy' until an operator
// migrates them one at a time; there is no flag day.
export const cpuSchedulingModeEnum = pgEnum('cpu_scheduling_mode', ['legacy', 'tiered']);
export const planStatusEnum = pgEnum('plan_status', ['active', 'deprecated']);
// Tenant lifecycle states:
//   active     — running normally
//   pending    — provisioned but not yet migrated / payment pending
//   suspended  — admin paused: workloads scaled to 0, quota near-zero,
//                PVC preserved, billing paused. Reversible via resume.
//   archived   — churned / paid off-boarding: PVC destroyed, snapshot
//                retained per snapshot_retention_days. Reversible via
//                restore (new PVC from snapshot).
//   cancelled  — hard terminated, snapshot also released. Not reversible.
export const tenantStatusEnum = pgEnum('tenant_status', ['active', 'suspended', 'archived', 'pending']);
export const tenantStorageTierEnum = pgEnum('tenant_storage_tier', ['local', 'ha']);
// Active storage-lifecycle operation (null when idle). Separate from
// tenants.status so the UI can show both "active & resizing" without
// losing the underlying state. Mirrors storage_operations.state for the
// operation currently owning this tenant.
export const storageLifecycleStateEnum = pgEnum('storage_lifecycle_state', [
  'idle', 'snapshotting', 'quiescing', 'resizing', 'replacing', 'restoring', 'unquiescing', 'archiving', 'failed',
]);
export const storageOperationTypeEnum = pgEnum('storage_operation_type', [
  'snapshot', 'resize', 'suspend', 'resume', 'archive', 'restore',
  // 0059_storage_op_fsck.sql: filesystem check (xfs_repair -n /
  // e2fsck -n) and repair (without -n). Both run via the
  // storage-lifecycle quiesce orchestrator.
  'fsck',
  // 0136: a workload-health auto-heal. Recorded as a real operation so
  // mustBeIdle blocks concurrent operator ops on the same RWO volume, so
  // quiesce-watchdog Leg B does not fire mid-heal, and so Leg A can recover the
  // tenant if the process dies partway through.
  'autoheal',
  // 0144: "Move back" of a running tenant — stop it, let the volume detach,
  // re-pin, start it on the target (tenant-migration/stop-move-start.ts).
  'relocate',
]);
export const storageSnapshotKindEnum = pgEnum('storage_snapshot_kind', [
  'manual', 'pre-resize', 'pre-suspend', 'pre-archive', 'scheduled', 'pre-restore',
]);
export const storageSnapshotStatusEnum = pgEnum('storage_snapshot_status', [
  'creating', 'ready', 'expired', 'failed',
]);
export const provisioningStatusEnum = pgEnum('provisioning_status', ['unprovisioned', 'provisioning', 'provisioned', 'failed']);
export const domainStatusEnum = pgEnum('domain_status', ['unverified', 'verified', 'active', 'pending', 'suspended', 'deleted']);
export const dnsModeEnum = pgEnum('dns_mode', ['primary', 'cname', 'secondary']);
export const dnsProviderTypeEnum = pgEnum('dns_provider_type', ['powerdns', 'rndc', 'cloudflare', 'route53', 'hetzner', 'cloudns', 'mock']);
export const zoneDefaultKindEnum = pgEnum('zone_default_kind', ['Native', 'Master']);
export const catalogRepoStatusEnum = pgEnum('catalog_repo_status', ['active', 'error', 'syncing']);
export const catalogEntryTypeEnum = pgEnum('catalog_entry_type', ['application', 'runtime', 'database', 'service', 'static']);
export const catalogEntryStatusEnum = pgEnum('catalog_entry_status', ['available', 'beta', 'deprecated']);
export const deploymentStatusEnum = pgEnum('deployment_status', ['deploying', 'running', 'stopped', 'failed', 'deleting', 'upgrading', 'pending', 'deleted']);
// ADR-036 (custom deployments). Discriminates a row's origin.
//   - 'catalog' : the row was created from a workload (ADR-025) or
//                 application (ADR-026) catalog entry; `catalog_entry_id`
//                 is NOT NULL and the components/volumes/env are
//                 resolved by joining catalog_entries.
//   - 'custom'  : tenant-supplied container or compose stack;
//                 `catalog_entry_id` is NULL and the spec lives
//                 entirely in the new `custom_spec` jsonb column.
export const deploymentSourceEnum = pgEnum('deployment_source', ['catalog', 'custom']);

// Migration 0076 — private_workers + polymorphic ingress_routes target.
export const privateWorkerStatusEnum = pgEnum('private_worker_status', [
  'pending',
  'active',
  'revoked',
  'suspended',
]);
export const ingressTargetTypeEnum = pgEnum('ingress_target_type', [
  'deployment',
  'private_worker',
]);
export const notificationTypeEnum = pgEnum('notification_type', ['info', 'warning', 'error', 'success']);
// NFS was dropped (migration 0027) — the unprivileged
// rclone-shim DaemonSet (R-X19) has no rclone NFS-client backend and
// kernel-mount would re-introduce CAP_SYS_ADMIN. See ADR-043
// postscript. (Number 0026 was already taken on main by
// drop_pg_dump_schedules; this migration was 0026_drop_nfs in the
// original PR but renamed to avoid the prefix collision.)
export const storageTypeEnum = pgEnum('storage_type', ['ssh', 's3', 'cifs']);
export const metricTypeEnum = pgEnum('metric_type', ['cpu_cores', 'memory_gb', 'storage_gb', 'bandwidth_gb']);
/** Rollup resolution: hourly rows kept 30d, folded to daily kept 1y, folded to monthly kept 5y. */
export const usageResolutionEnum = pgEnum('usage_resolution', ['hourly', 'daily', 'monthly']);
export const cronJobTypeEnum = pgEnum('cron_job_type', ['webcron', 'deployment']);
export const httpMethodEnum = pgEnum('http_method', ['GET', 'POST', 'PUT']);
export const lastRunStatusEnum = pgEnum('last_run_status', ['success', 'failed', 'running']);
export const actorTypeEnum = pgEnum('actor_type', ['user', 'system', 'webhook']);
export const provTaskTypeEnum = pgEnum('prov_task_type', ['provision_namespace', 'deploy_workload', 'deprovision']);
export const provTaskStatusEnum = pgEnum('prov_task_status', ['pending', 'running', 'completed', 'failed']);
export const scopeTypeEnum = pgEnum('scope_type', ['global', 'region', 'tenant']);
export const dnsRecordTypeEnum = pgEnum('dns_record_type', ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'NS', 'CAA', 'PTR', 'SOA', 'ALIAS', 'DNAME']);
export const tlsModeEnum = pgEnum('tls_mode', ['auto', 'custom', 'none']);
export const ingressStatusEnum = pgEnum('ingress_status', ['active', 'pending', 'error']);
export const billingStatusEnum = pgEnum('billing_status', ['draft', 'invoiced', 'paid', 'failed']);
export const mailboxStatusEnum = pgEnum('mailbox_status', ['active', 'disabled']);
// `forward_only` is a dead legacy value — never creatable via any API and
// migrated to `mailbox` in 0085 (Postgres cannot cheaply drop enum values).
// `send_only` = SMTP-submission-only account (no-reply@): no inbox access,
// inbound rejected or forwarded without a local copy. See api-contracts
// mailboxTypeSchema for the authoritative wire-facing enum.
export const mailboxTypeEnum = pgEnum('mailbox_type', ['mailbox', 'forward_only', 'send_only']);
export const accessLevelEnum = pgEnum('access_level', ['full', 'read_only']);
export const smtpProviderTypeEnum = pgEnum('smtp_provider_type', ['direct', 'mailgun', 'postmark', 'stalwart-internal']);

// ─── Notification system (Phase 1, migrations 0035-0041) ───
// Severity is a separate axis from the legacy `notification_type` enum.
// The latter stays for UI back-compat (info/warning/error/success badges);
// the former (info/warning/error/critical) drives quiet-hours bypass
// and operator-paging escalation.
export const notificationSeverityEnum = pgEnum('notification_severity_enum', [
  'info', 'warning', 'error', 'critical',
]);
// Channel ids are intentionally narrow in Phase 1 — in_app + email only.
// SMS/Slack/Telegram/webhook are deferred (separate phase, separate
// migration). Adding a value here MUST coordinate with channels/registry.ts.
export const channelIdEnum = pgEnum('channel_id_enum', ['in_app', 'email', 'ntfy']);
// GDPR legal basis per category — controls whether opt-out is enforceable.
export const notificationGdprBasisEnum = pgEnum('notification_gdpr_basis_enum', [
  'contract', 'legitimate_interest', 'consent',
]);
// Dedicated provider type for the notification system (NOT to be
// confused with smtp_provider_type which is for tenant outbound mail).
export const notificationProviderTypeEnum = pgEnum('notification_provider_type', [
  'stalwart-internal', 'smtp', 'postmark', 'brevo', 'mailjet', 'mailgun-eu', 'ntfy',
]);
export const upgradeStatusEnum = pgEnum('upgrade_status', [
  'pending', 'backing_up', 'pre_check', 'upgrading', 'health_check',
  'rolling_back', 'completed', 'failed', 'rolled_back',
]);
export const triggerTypeEnum = pgEnum('trigger_type', ['manual', 'batch', 'forced']);
export const catalogVersionStatusEnum = pgEnum('catalog_version_status', ['available', 'deprecated', 'eol']);
export const panelScopeEnum = pgEnum('panel_scope', ['admin', 'tenant']);
export const wwwRedirectEnum = pgEnum('www_redirect', ['none', 'add-www', 'remove-www']);

// ─── Admin & Shared Tables ───

export const users = pgTable('users', {
  id: varchar('id', { length: 36 }).primaryKey(),
  email: varchar('email', { length: 255 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }),
  fullName: varchar('full_name', { length: 255 }).notNull(),
  roleName: varchar('role_name', { length: 50 }).notNull().default('read_only'),
  panel: panelEnum().notNull().default('admin'),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'cascade' }),
  status: userStatusEnum().notNull().default('pending'),
  emailVerifiedAt: timestamp('email_verified_at'),
  lastLoginAt: timestamp('last_login_at'),
  // Renewable credential-check freshness — bumped by EVERY successful
  // credential challenge (password login, passkey verify, step-up). Read
  // by privileged operations (e.g. node-terminal session creation) to
  // decide whether to require a step-up re-auth. Distinct from
  // lastLoginAt (one event per session) — this is renewable inside an
  // existing session. NULL = stale.
  lastCredentialCheckAt: timestamp('last_credential_check_at'),
  // When this person last stepped up anywhere — for display only. The gates
  // read the per-session auth_step_ups (migration 0179); this column is what
  // pods still on the old code read during the rollout.
  lastStepUpAt: timestamp('last_step_up_at'),
  // Wrong step-up passwords in the current window (migration 0181): an
  // attempt is reserved before the password is checked, per credential holder.
  stepUpFailedAttempts: integer('step_up_failed_attempts').notNull().default(0),
  stepUpFailedWindowStartedAt: timestamp('step_up_failed_window_started_at', { withTimezone: true }),
  // Password sign-in throttle, per account (auth/login-throttle.ts, migration 0203).
  loginFailedAttempts: integer('login_failed_attempts').notNull().default(0),
  loginFailedWindowStartedAt: timestamp('login_failed_window_started_at', { withTimezone: true }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  oidcSubject: varchar('oidc_subject', { length: 255 }),
  oidcIssuer: varchar('oidc_issuer', { length: 500 }),
  // `timezone` (a per-user display zone) is retired: the panels show every
  // time in the browser's zone. The column stays until a later migration
  // drops it (expand/contract, see 0148), and bundle restores skip it
  // (RETIRED_BUNDLE_COLUMNS in backup-restore/executors/_shared.ts).
  // Passkey integration (migration 0061). NULL = password-only (default).
  // 'alternative' = either factor logs in. 'second_factor' = password
  // then passkey, 2-step. Setting 'second_factor' requires ≥1 verified
  // passkey (enforced in passkey-service); deleting the last passkey
  // while in second_factor mode is rejected.
  passkeyMode: varchar('passkey_mode', { length: 16 }),
  // Random per-user value embedded as WebAuthn userHandle on every
  // assertion. Keeping this distinct from users.id avoids leaking
  // internal row UUIDs to authenticators / password managers and lets
  // us rotate without invalidating credentials.
  passkeyUserHandle: bytea('passkey_user_handle'),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('users_email_unique').on(table.email),
  // PANEL-SCOPED. A global (issuer, subject) index meant one IdP identity could
  // be linked to only ONE user row platform-wide, so the same person could not
  // hold both an admin and a tenant account — and the subject lookup in
  // findOrCreateOidcUser would return whichever linked first, for either panel.
  // Widening the key is a relaxation, so no existing row can conflict.
  uniqueIndex('users_oidc_unique').on(table.oidcIssuer, table.oidcSubject, table.panel),
]);

export const oidcProviders = pgTable('oidc_providers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  issuerUrl: varchar('issuer_url', { length: 500 }).notNull(),
  // OIDC protocol identifiers — DO NOT rename to tenant_*. These are
  // the OAuth2 client_id / client_secret of the IdP-registered relying
  // party (this platform). Bulk rename mistakenly renamed both to
  // tenant_* on first commit; reverted here. Follow-up migration
  // 0001_rename_oidc_client_id.sql renames the live column too.
  clientId: varchar('client_id', { length: 255 }).notNull(),
  clientSecretEncrypted: varchar('client_secret_encrypted', { length: 500 }).notNull(),
  panelScope: panelScopeEnum().notNull(),
  enabled: integer('enabled').notNull().default(0),
  backchannelLogoutEnabled: integer('backchannel_logout_enabled').notNull().default(0),
  discoveryMetadata: jsonb('discovery_metadata').$type<Record<string, unknown>>(),
  displayOrder: integer('display_order').notNull().default(0),
  autoProvision: integer('auto_provision').notNull().default(0),
  defaultRole: varchar('default_role', { length: 50 }).default('read_only'),
  // Link by e-mail even without `email_verified: true` (IdPs that never send it).
  trustUnverifiedEmail: integer('trust_unverified_email').notNull().default(0),
  additionalClaims: jsonb('additional_claims').$type<string[]>(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

export const oidcGlobalSettings = pgTable('oidc_global_settings', {
  id: varchar('id', { length: 36 }).primaryKey(),
  disableLocalAuthAdmin: integer('disable_local_auth_admin').notNull().default(0),
  disableLocalAuthTenant: integer('disable_local_auth_tenant').notNull().default(0),
  breakGlassSecretHash: varchar('break_glass_secret_hash', { length: 255 }),
  protectAdminViaProxy: integer('protect_admin_via_proxy').notNull().default(0),
  protectTenantViaProxy: integer('protect_tenant_via_proxy').notNull().default(0),
  breakGlassPath: varchar('break_glass_path', { length: 100 }),
  oauth2ProxyCookieSecretEncrypted: text('oauth2_proxy_cookie_secret_encrypted'),
  // Provider each panel's oauth2-proxy signs in with (migration 0147).
  proxyAdminProviderId: varchar('proxy_admin_provider_id', { length: 36 }).references(() => oidcProviders.id, { onDelete: 'set null' }),
  proxyTenantProviderId: varchar('proxy_tenant_provider_id', { length: 36 }).references(() => oidcProviders.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// Postgres-backed PKCE state for the OIDC authorization-code flow.
// Replaces the prior in-memory Map which lost state across the
// /authorize → /callback hop when the two requests landed on
// different platform-api replicas. See migration 0086.
export const oidcPkceState = pgTable('oidc_pkce_state', {
  state: text('state').primaryKey(),
  codeVerifier: text('code_verifier').notNull(),
  frontendRedirect: text('frontend_redirect').notNull(),
  providerId: text('provider_id').notNull(),
  // sha256 of the cookie /authorize set in the browser that started the flow.
  browserBindingHash: text('browser_binding_hash'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

// Single-use codes a browser trades for a session (auth/login-handoff.ts).
// A single-use download link at its first use (migration 0204).
export const spentLinkTokens = pgTable('spent_link_tokens', {
  tokenHash: text('token_hash').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
});

export const loginHandoffCodes = pgTable('login_handoff_codes', {
  codeHash: text('code_hash').primaryKey(),
  purpose: text('purpose').$type<'oidc' | 'impersonation'>().notNull(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  impersonatorId: varchar('impersonator_id', { length: 36 }),
  tenantId: varchar('tenant_id', { length: 36 }),
  bindingHash: text('binding_hash'),
  bindingCookie: text('binding_cookie'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const rbacRoles = pgTable('rbac_roles', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 50 }).notNull(),
  description: text('description'),
  isSystemRole: integer('is_system_role').notNull().default(0),
  permissions: jsonb('permissions').$type<string[]>(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('rbac_roles_name_unique').on(table.name),
]);

export const regions = pgTable('regions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  code: varchar('code', { length: 50 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  provider: varchar('provider', { length: 50 }).notNull(),
  kubernetesApiEndpoint: varchar('kubernetes_api_endpoint', { length: 500 }),
  status: regionStatusEnum().notNull().default('active'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('regions_code_unique').on(table.code),
]);

export const hostingPlans = pgTable('hosting_plans', {
  id: varchar('id', { length: 36 }).primaryKey(),
  code: varchar('code', { length: 50 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  // RETIRED (ADR-062): no longer a plan parameter — not offered, not
  // accepted by the API. It is the reservation of a tenant still on the old
  // model, read only until cpu-migration/auto-migrate.ts has moved every such
  // tenant to shares; the column goes with the legacy model in a later
  // release. New plans store `cpu_burst_cores / 2` (the inverse of the old
  // derivation), so a tenant not yet moved is sized consistently.
  cpuLimit: numeric('cpu_limit', { precision: 5, scale: 2 }).notNull(),
  // ADR-062. null tier = the default share (`high`).
  cpuTier: cpuTierEnum('cpu_tier'),
  // The most one application may burst to. Always stated (migration 0159
  // wrote down the ceiling every plan without one had derived).
  cpuBurstCores: numeric('cpu_burst_cores', { precision: 6, scale: 2 }).notNull().default('1'),
  memoryLimit: numeric('memory_limit', { precision: 5, scale: 2 }).notNull(),
  storageLimit: numeric('storage_limit', { precision: 10, scale: 2 }).notNull(),
  // Plan-level MONTHLY data-transfer cap (GB). Metered from Traefik router
  // response bytes month-to-date; at 100% the tenant's HTTP serving is capped
  // (509 page) until the calendar month rolls over. Per-tenant override lives
  // on tenants.bandwidth_limit_override. Default 100 GB/month on every plan.
  bandwidthGbLimit: integer('bandwidth_gb_limit').notNull().default(100),
  monthlyPriceUsd: numeric('monthly_price_usd', { precision: 10, scale: 2 }).notNull(),
  maxSubUsers: integer('max_sub_users').notNull().default(3),
  // Plan-level cap on total mailboxes across all the tenant
  // email domains. Can be overridden per-tenant via
  // tenants.max_mailboxes_override.
  maxMailboxes: integer('max_mailboxes').notNull().default(50),
  // How many applications a tenant may have: catalog apps, custom containers,
  // compose stacks and private workers (not revoked), stopped ones included
  // (deployments/application-limit.ts).
  // Per-tenant override: tenants.max_applications_override. Migration 0166.
  maxApplications: integer('max_applications').notNull().default(20),
  // Plan-level ceiling on an INDIVIDUAL mailbox's size (MB). Defaults the
  // quota of new mailboxes and caps quota edits (mailboxes/limit.ts +
  // mailboxes/service.ts). Per-tenant override via
  // tenants.max_mailbox_size_mb_override. Migration 0064.
  maxMailboxSizeMb: integer('max_mailbox_size_mb').notNull().default(1024),
  // R6 PR 1 (mig 0057): plan-level outbound send limits. NOT NULL so
  // every tenant resolves a limit through its plan; per-tenant
  // overrides live on tenants.email_send_rate_limit(_daily).
  emailHourlySendLimit: integer('email_hourly_send_limit').notNull().default(50),
  emailDailySendLimit: integer('email_daily_send_limit').notNull().default(100),
  // Backup quota — see migration 0066 / ADR-032.
  defaultBackupRetentionDays: integer('default_backup_retention_days').notNull().default(30),
  maxBackupRetentionDays: integer('max_backup_retention_days').notNull().default(90),
  maxBackups: integer('max_backups').notNull().default(10),
  maxBackupSizeBytes: bigint('max_backup_size_bytes', { mode: 'number' }).notNull().default(53687091200),
  // Snapshot quota — Phase 6 of the snapshot-storage overhaul. Same
  // shape as the backup-bundle quotas above; enforced by the snapshot
  // orchestrator pre-flight check, NOT by k8s ResourceQuota (snapshots
  // don't live on the tenant's PVC). System snapshots have a separate
  // platform_settings-driven cap.
  maxSnapshotSizeBytes: bigint('max_snapshot_size_bytes', { mode: 'number' }).notNull().default(53687091200),
  maxSnapshotCount: integer('max_snapshot_count').notNull().default(10),
  maxSnapshotRetentionDays: integer('max_snapshot_retention_days').notNull().default(90),
  // Phase A.1 of backup UI consolidation: tenant-bundle cron iterates
  // tenants whose plan has this on (or who override it per-tenant).
  // Default TRUE so paid plans are included automatically; freemium /
  // trial plans can flip to FALSE if needed.
  includeInScheduledBundles: boolean('include_in_scheduled_bundles').notNull().default(true),
  // Plan-level toggle for the ADR-036 custom-container (bring-your-own image)
  // path. Default FALSE — no plan grants it unless an admin opts in. Per-tenant
  // override lives on tenants.allow_custom_containers_override (NULL = inherit).
  // Effective = system customDeploymentsEnabled AND (override ?? plan default).
  // Migration 0078.
  allowCustomContainers: boolean('allow_custom_containers').notNull().default(false),
  features: jsonb('features').$type<Record<string, unknown>>(),
  status: planStatusEnum().notNull().default('active'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('hosting_plans_code_unique').on(table.code),
]);

// ─── Tenant Tables ───

export const tenants = pgTable('tenants', {
  id: varchar('id', { length: 36 }).primaryKey(),
  regionId: varchar('region_id', { length: 36 }).notNull(),
  // Tenant organisation display name (was company_name).
  name: varchar('name', { length: 255 }).notNull(),
  // Primary billing / contact person name (separate from organisation).
  contactName: varchar('contact_name', { length: 255 }),
  primaryEmail: varchar('primary_email', { length: 255 }).notNull(),
  secondaryEmail: varchar('secondary_email', { length: 255 }),
  // ITU-T E.164 (e.g. +14155552671). Required.
  phoneE164: varchar('phone_e164', { length: 16 }),
  // Billing address. Physical (street) and postal (mailing) addresses
  // are tracked separately — many tenants have a P.O. Box for mail
  // and a physical site / registered office for visit / VAT.
  billingStreetAddress: varchar('billing_street_address', { length: 500 }),
  billingPostalAddress: varchar('billing_postal_address', { length: 500 }),
  billingCity: varchar('billing_city', { length: 200 }),
  billingCountry: varchar('billing_country', { length: 100 }),
  status: tenantStatusEnum().notNull().default('pending'),
  kubernetesNamespace: varchar('kubernetes_namespace', { length: 63 }).notNull(),
  // Migration 0077 — per-tenant shared auth secret for private-worker frps.
  // Generated on first worker mint, re-used across all workers in this
  // tenant (frps 0.62 = one auth.token per server). Per-worker revocation
  // happens via frps `allowPorts` rendered from active workers' ports.
  privateWorkerSharedSecret: varchar('private_worker_shared_secret', { length: 64 }),
  planId: varchar('plan_id', { length: 36 }).notNull(),
  // RETIRED with the plan's `cpu_limit` (see hostingPlans): read only for a
  // tenant still on the old model, not accepted by the API.
  cpuLimitOverride: numeric('cpu_limit_override', { precision: 5, scale: 2 }),
  // ADR-062. Same override shape as every other plan property.
  cpuTierOverride: cpuTierEnum('cpu_tier_override'),
  cpuBurstCoresOverride: numeric('cpu_burst_cores_override', { precision: 6, scale: 2 }),
  // NOT NULL DEFAULT 'legacy' — the safety property of the migration. An
  // existing tenant cannot come out of an upgrade in tiered mode.
  cpuSchedulingMode: cpuSchedulingModeEnum('cpu_scheduling_mode').notNull().default('legacy'),
  cpuMigratedAt: timestamp('cpu_migrated_at', { withTimezone: true }),
  memoryLimitOverride: numeric('memory_limit_override', { precision: 5, scale: 2 }),
  storageLimitOverride: numeric('storage_limit_override', { precision: 10, scale: 2 }),
  // Per-tenant MONTHLY bandwidth cap override (GB). null = inherit
  // hosting_plans.bandwidth_gb_limit. Effective = override ?? plan ?? 100.
  bandwidthLimitOverride: integer('bandwidth_limit_override'),
  // Month-to-date served bandwidth (GB), accumulated hourly by the
  // bandwidth-meter scheduler from Traefik router response bytes and reset at
  // the UTC calendar-month boundary (bandwidthCycleStart).
  bandwidthGbUsed: numeric('bandwidth_gb_used', { precision: 14, scale: 4 }).notNull().default('0'),
  bandwidthCycleStart: timestamp('bandwidth_cycle_start'),
  // Enforcement flag: TRUE once month-to-date crosses 100% of the effective
  // limit. Drives the durable Traefik 509 middleware in the ingress reconciler;
  // cleared at the month rollover or by an admin lift.
  bandwidthCapped: boolean('bandwidth_capped').notNull().default(false),
  bandwidthCappedAt: timestamp('bandwidth_capped_at'),
  maxSubUsersOverride: integer('max_sub_users_override'),
  monthlyPriceOverride: numeric('monthly_price_override', { precision: 10, scale: 2 }),
  // Phase A.1 of backup UI consolidation: per-tenant override.
  // NULL = inherit hosting_plans.include_in_scheduled_bundles.
  // TRUE/FALSE = explicit override regardless of plan default.
  includeInScheduledBundlesOverride: boolean('include_in_scheduled_bundles'),
  // Per-tenant override of the plan's allow_custom_containers.
  // NULL = inherit hosting_plans.allow_custom_containers.
  // TRUE/FALSE = explicit override regardless of plan default. Migration 0078.
  allowCustomContainersOverride: boolean('allow_custom_containers_override'),
  // Phase 1 (tenant-panel email parity round 2): per-customer
  // mailbox count override. null = inherit from the plan's
  // max_mailboxes. Used by the limit check in mailboxes/service.ts.
  maxMailboxesOverride: integer('max_mailboxes_override'),
  // Per-customer application count override. null = inherit the plan's
  // max_applications; 0 = no applications. Migration 0166.
  maxApplicationsOverride: integer('max_applications_override'),
  // Per-customer max mailbox SIZE override (MB). null = inherit from the
  // plan's max_mailbox_size_mb. Used by the size cap in
  // mailboxes/service.ts (limit.ts:getTenantMailboxSizeLimit). Migration 0064.
  maxMailboxSizeMbOverride: integer('max_mailbox_size_mb_override'),
  // Per-customer email send rate limit override (messages/hour).
  // null = inherit from the plan's email_hourly_send_limit (R6 PR 1;
  // the old platform_settings global default is retired). Suspended
  // tenants are forced to rate=0 at the Stalwart level regardless.
  emailSendRateLimit: integer('email_send_rate_limit'),
  // R6 PR 1 (mig 0057): daily override. null = inherit from the
  // plan's email_daily_send_limit.
  emailSendRateLimitDaily: integer('email_send_rate_limit_daily'),
  // R6 PR 1 (mig 0057): outbound-mail suspension — narrower than
  // tenant suspension (receiving/webmail keep working). The manual
  // admin lever for a bad sender; enforced as a Stalwart
  // queue quota of 0 messages for the tenant's sender domains.
  emailOutboundSuspended: boolean('email_outbound_suspended').notNull().default(false),
  timezone: varchar('timezone', { length: 50 }),
  // M5: per-tenant worker pinning. NULL = default scheduler picks a
  // node that matches the (implicit) worker constraints (anti-affinity
  // with system pods via the server-only taint). When set, the
  // k8s-deployer passes this through to deployK8sDeployment's
  // nodeName parameter (M3), producing a
  // kubernetes.io/hostname nodeSelector.
  nodeName: varchar('node_name', { length: 253 }),
  // M7: tenant storage tier. 'local' = longhorn-tenant-local (1 replica);
  // 'ha' = longhorn-tenant-ha (2 replicas). Default 'local' matches
  // migration 0048 and preserves pre-M7 scheduling.
  storageTier: tenantStorageTierEnum('storage_tier').notNull().default('local'),
  provisioningStatus: provisioningStatusEnum().notNull().default('unprovisioned'),
  // Active storage-lifecycle op (null when the tenant isn't being
  // resized/suspended/archived/restored). The storage_operations row
  // carrying full state is referenced by activeStorageOpId.
  storageLifecycleState: storageLifecycleStateEnum('storage_lifecycle_state').notNull().default('idle'),
  activeStorageOpId: varchar('active_storage_op_id', { length: 36 }),
  createdBy: varchar('created_by', { length: 36 }),
  subscriptionExpiresAt: timestamp('subscription_expires_at'),
  // Stamped ONLY by the lifecycle cascades (applySuspended / applyArchived)
  // — used by the auto-archive / auto-delete crons so unrelated admin
  // edits to the tenant row don't reset the clock. See migration 0044.
  suspendedAt: timestamp('suspended_at'),
  archivedAt: timestamp('archived_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
  // SYSTEM tenant flag — at most one row may have is_system=TRUE
  // (enforced by partial unique index in migration 0008). The SYSTEM
  // tenant owns the platform apex domain and the platform-reserved
  // mailbox space (noreply@, postmaster@, etc.) and is protected
  // against suspend/archive/delete by service-layer guards plus the
  // system-tenant-guard lifecycle hook (ADR-040).
  isSystem: boolean('is_system').notNull().default(false),
  // Kept out of automatic archive and delete (Platform → Tenant Lifecycle
  // Hooks): the sweep never touches this tenant, however long it has been
  // suspended or archived. Set by an admin. Migration 0157.
  lifecycleAutomationExempt: boolean('lifecycle_automation_exempt').notNull().default(false),
}, (table) => [
  uniqueIndex('tenants_namespace_unique').on(table.kubernetesNamespace),
  index('tenants_region_idx').on(table.regionId),
  index('tenants_plan_idx').on(table.planId),
  index('tenants_status_idx').on(table.status),
]);

/**
 * What the automatic archive/delete sweep has told a tenant (migration 0157).
 * One row per tenant and step: when it was told, and the date it was given —
 * the sweep does nothing to the tenant before that date. A row counts only
 * while `toldAt` is later than the tenant's suspendedAt (archive) or
 * archivedAt (delete): a tenant resumed and suspended again is told again.
 */
export const tenantAutomationNotices = pgTable('tenant_automation_notices', {
  tenantId: varchar('tenant_id', { length: 36 }).notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  step: text('step').notNull(),
  toldAt: timestamp('told_at', { withTimezone: true }).notNull().defaultNow(),
  announcedFor: timestamp('announced_for', { withTimezone: true }).notNull(),
  reached: integer('reached').notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.step] }),
]);

export const domains = pgTable('domains', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  domainName: varchar('domain_name', { length: 255 }).notNull(),
  deploymentId: varchar('deployment_id', { length: 36 }),
  dnsGroupId: varchar('dns_group_id', { length: 36 }),
  status: domainStatusEnum().notNull().default('pending'),
  dnsMode: dnsModeEnum().notNull().default('cname'),
  masterIp: varchar('master_ip', { length: 45 }),
  verifiedAt: timestamp('verified_at'),
  lastVerifiedAt: timestamp('last_verified_at'),
  // 0068: verification result cache — avoids hammering DNS on every page load.
  verificationCacheAt: timestamp('verification_cache_at', { withTimezone: true }),
  verificationCacheResult: jsonb('verification_cache_result').$type<{ verified: boolean; checks: Array<{ type: string; status: 'pass' | 'fail'; detail: string }> }>(),
  sslAutoRenew: integer('ssl_auto_renew').notNull().default(1),
  // Set by deployment-network-access reconciler when the underlying
  // deployment goes mesh-only (mode='tunneler'). annotation-sync.ts
  // checks this flag and short-circuits public Ingress creation.
  // Default false so existing domains are unaffected.
  suppressPublicIngress: boolean('suppress_public_ingress').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  // Case-sensitive. Migration 0177 adds domains_name_lower_unique on
  // lower(domain_name) where existing rows allow it; not declared here
  // because a cluster with case-only duplicates skips it.
  uniqueIndex('domains_name_unique').on(table.domainName),
  index('domains_tenant_idx').on(table.tenantId),
  index('domains_status_idx').on(table.status),
]);

// ─── DNS Provider Groups ───

export const dnsProviderGroups = pgTable('dns_provider_groups', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  isDefault: integer('is_default').notNull().default(0),
  nsHostnames: jsonb('ns_hostnames').$type<string[]>(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// ─── DNS Servers (External Providers) ───

export const dnsServers = pgTable('dns_servers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  providerType: dnsProviderTypeEnum().notNull(),
  connectionConfigEncrypted: varchar('connection_config_encrypted', { length: 2000 }).notNull(),
  zoneDefaultKind: zoneDefaultKindEnum().notNull().default('Native'),
  groupId: varchar('group_id', { length: 36 }),
  role: varchar('role', { length: 20 }).notNull().default('primary'),
  isDefault: integer('is_default').notNull().default(0),
  enabled: integer('enabled').notNull().default(1),
  lastHealthCheck: timestamp('last_health_check'),
  lastHealthStatus: varchar('last_health_status', { length: 50 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// ─── Catalog Repositories ───

export const catalogRepositories = pgTable('catalog_repositories', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  url: varchar('url', { length: 500 }).notNull(),
  branch: varchar('branch', { length: 100 }).notNull().default('main'),
  authToken: varchar('auth_token', { length: 500 }),
  // Synced once a day by modules/catalog/auto-sync.ts while on.
  autoSyncEnabled: boolean('auto_sync_enabled').notNull().default(true),
  lastSyncedAt: timestamp('last_synced_at'),
  status: catalogRepoStatusEnum().notNull().default('active'),
  lastError: text('last_error'),
  localCachePath: varchar('local_cache_path', { length: 500 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('catalog_repos_url_unique').on(table.url),
]);

// ─── Catalog Entries ───

export const catalogEntries = pgTable('catalog_entries', {
  id: varchar('id', { length: 36 }).primaryKey(),
  code: varchar('code', { length: 100 }).notNull(),
  name: varchar('name', { length: 255 }).notNull(),
  type: catalogEntryTypeEnum().notNull(),
  version: varchar('version', { length: 50 }),
  latestVersion: varchar('latest_version', { length: 50 }),
  defaultVersion: varchar('default_version', { length: 50 }),
  description: text('description'),
  url: varchar('url', { length: 500 }),
  documentation: varchar('documentation', { length: 500 }),
  category: varchar('category', { length: 50 }),
  minPlan: varchar('min_plan', { length: 50 }),
  tenancy: jsonb('tenancy').$type<string[] | null>(),
  components: jsonb('components').$type<Array<{ name: string; type: string; image: string; ports?: Array<{ port: number; protocol: string; ingress?: boolean }>; optional?: boolean; schedule?: string; volumes?: string[]; command?: string[]; args?: string[]; resources?: { cpu?: string; memory?: string } }> | null>(),
  networking: jsonb('networking').$type<{ ingress_ports: Array<{ port: number; protocol: string; tls: boolean; description?: string }>; host_ports?: Array<{ port: number; protocol: string; component: string; description: string }>; websocket?: boolean } | null>(),
  volumes: jsonb('volumes').$type<Array<{
    /** "." = PVC-root (no subPath), or a single lowercase segment e.g. "content" */
    local_path: string;
    container_path: string;
    description?: string;
    optional?: boolean;
  }> | null>(),
  // `cpu` optional in both, plus the ADR-062 `cpu: { tier, burstHint }`.
  // An old manifest stays valid and a new one may omit the core counts.
  resources: jsonb('resources').$type<{
    recommended: { cpu?: string; memory: string; storage?: string };
    minimum: { cpu?: string; memory: string; storage?: string };
    cpu?: { tier?: 'normal' | 'high' | 'highest'; burstHint?: string };
  } | null>(),
  healthCheck: jsonb('health_check').$type<{ path?: string | null; command?: string[] | null; port?: number | null; initial_delay_seconds: number; period_seconds: number } | null>(),
  parameters: jsonb('parameters').$type<Array<{ key: string; label: string; type: string; default?: unknown; required?: boolean; description?: string; advanced?: boolean }> | null>(),
  tags: jsonb('tags').$type<string[] | null>(),
  // Runtime/database/service-specific fields
  runtime: varchar('runtime', { length: 50 }),
  webServer: varchar('web_server', { length: 50 }),
  /**
   * Migration 0104 — multi-host capability, copied verbatim from the catalog
   * manifest's `multihost` block. NULL = the entry cannot serve several
   * ingress routes from one pod. Capability is DECLARED by the catalog, never
   * inferred from `web_server`: an nginx-based entry whose image ships no
   * include directory must not silently advertise multi-host. The platform
   * renders the vhost text itself; this block only says which flavour, where
   * the roots and include directory are, and how to validate/reload.
   */
  multihost: jsonb('multihost').$type<{
    server: string;
    web_root: string;
    sites_root: string;
    config_dir: string;
    validate: string[];
    reload: string[];
  } | null>(),
  image: varchar('image', { length: 500 }),
  hasDockerfile: integer('has_dockerfile').notNull().default(0),
  deploymentStrategy: varchar('deployment_strategy', { length: 20 }),
  services: jsonb('services').$type<Record<string, unknown> | null>(),
  provides: jsonb('provides').$type<Record<string, unknown> | null>(),
  envVars: jsonb('env_vars').$type<{ configurable?: string[]; generated?: string[]; fixed?: Record<string, string> } | null>(),
  /**
   * Per-app upgrade policy, synced from manifest's optional `versionLockMode`:
   *   - 'strict'   — block upgrades unless current version is in target's
   *                   upgradeFrom array (Nextcloud, Moodle, Wordpress majors).
   *                   Auto-upgrade cron NEVER touches strict apps.
   *   - 'advisory' — guard runs but admin can override with `force=true`.
   *                   Auto-upgrade cron enabled if deployment has autoUpgrade=true.
   *   - 'open'     — no guard (stateless services, runtimes). Default for
   *                   manifests that omit the field.
   * Default is 'advisory' — fail-safe for new manifests until catalog
   * authors classify them.
   */
  versionLockMode: varchar('version_lock_mode', { length: 20 }).$type<NonNullable<CatalogEntryResponse['versionLockMode']>>().notNull().default('advisory'),
  // Metadata
  status: catalogEntryStatusEnum().notNull().default('available'),
  featured: integer('featured').notNull().default(0),
  popular: integer('popular').notNull().default(0),
  // Admin visibility flag alongside featured/popular. When 1 the entry is
  // hidden from the tenant catalog listing (listCatalogEntries filters it out
  // for non-admin panels); existing deployments keep working. Migration 0078.
  disabled: integer('disabled').notNull().default(0),
  // Set by the catalog sync when the entry's repository stops listing it in
  // catalog.json; cleared when the repository lists it again. A removed entry
  // is hidden from tenants and refused for new deploys; deployments made from
  // it keep working. Separate from `disabled`, which is the admin's choice.
  // Migration 0173.
  removedFromSourceAt: timestamp('removed_from_source_at'),
  sourceRepoId: varchar('source_repo_id', { length: 36 }),
  manifestUrl: varchar('manifest_url', { length: 500 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('catalog_entries_code_repo_unique').on(table.code, table.sourceRepoId),
  index('catalog_entries_type_idx').on(table.type),
  index('catalog_entries_status_idx').on(table.status),
  index('catalog_entries_category_idx').on(table.category),
  index('catalog_entries_source_repo_idx').on(table.sourceRepoId),
]);

// ─── Deployments (replaces both workloads and application_instances) ───

export const deployments = pgTable('deployments', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  // ADR-036: nullable when `source = 'custom'`. The XOR is enforced
  // by the CHECK constraint in migration 0098_custom_deployments.sql.
  catalogEntryId: varchar('catalog_entry_id', { length: 36 }),
  /**
   * ADR-036 source discriminator. Defaults to 'catalog' for backward
   * compatibility — all pre-existing rows are catalog-sourced.
   */
  source: deploymentSourceEnum().notNull().default('catalog'),
  /**
   * ADR-036 normalized custom-deployment spec. Null when source='catalog'.
   * Shape is `customDeploymentSpecSchema` from
   * @insula/api-contracts/custom-deployments. The `specVersion`
   * field inside lets us migrate older shapes forward without a table
   * migration.
   */
  customSpec: jsonb('custom_spec').$type<CustomDeploymentSpec | null>(),
  name: varchar('name', { length: 63 }).notNull(),
  domainName: varchar('domain_name', { length: 255 }),
  replicaCount: integer('replica_count').notNull().default(1),
  cpuRequest: varchar('cpu_request', { length: 20 }).notNull().default('0.25'),
  // ADR-062: the exact value cpuRequest held before tier migration, so a
  // revert restores it rather than recomputing something similar. NULL =
  // never migrated; cleared again on revert.
  cpuRequestPreMigration: varchar('cpu_request_pre_migration', { length: 20 }),
  memoryRequest: varchar('memory_request', { length: 20 }).notNull().default('256Mi'),
  configuration: jsonb('configuration').$type<Record<string, unknown> | null>(),
  storagePath: varchar('storage_path', { length: 500 }),
  /** R48: set while a standalone database's data is detached — the folder it was moved to. */
  dataDetachedPath: varchar('data_detached_path', { length: 500 }),
  dataDetachedAt: timestamp('data_detached_at', { withTimezone: true }),
  /** R48: the storage path before the data moved into the protected folder (old bundles' pre-dumps). */
  storageRelocatedFrom: varchar('storage_relocated_from', { length: 500 }),
  /**
   * Tenant-defined extra volume mounts (migration 0093). Array of
   * `{ folder, mount_path, read_only }` validated by `extraMountsSchema`.
   * `folder` is relative to the tenant PVC ROOT so folders can be shared
   * between deployments — which is also why they are NOT removed when a
   * deployment is deleted with its data.
   */
  extraMounts: jsonb('extra_mounts').$type<Array<{ folder: string; mount_path: string; read_only: boolean }> | null>(),
  helmReleaseName: varchar('helm_release_name', { length: 255 }),
  installedVersion: varchar('installed_version', { length: 50 }),
  targetVersion: varchar('target_version', { length: 50 }),
  /**
   * Rollback data — populated by upgradeDeploymentVersion() right before
   * the version flip. Set back to NULL when the deployment is rolled back
   * (rollback uses these to restore the image refs). Older history isn't
   * kept; only the immediately preceding version is rollback-eligible.
   */
  previousVersion: varchar('previous_version', { length: 50 }),
  /**
   * Per-deployment auto-upgrade opt-in. When true, the daily upgrade-cron
   * picks the latest catalog version that lists the current installedVersion
   * in its upgradeFrom array and runs the upgrade automatically. Apps with
   * versionLockMode='strict' (Nextcloud, Moodle, etc.) ignore this flag and
   * always require a manual click.
   */
  autoUpgrade: boolean('auto_upgrade').notNull().default(false),
  /**
   * Migration 0104 — serve several ingress routes from this one pod, each
   * from its own folder. Only settable when the catalog entry declares a
   * `multihost` block.
   *
   * A column rather than an entry in `configuration` on purpose: config keys
   * flow through the pod template, so every change would restart the app.
   * This flag drives generated ConfigMap content delivered by a graceful
   * reload, so adding or removing a site never restarts anything. Flipping
   * the flag itself does add/remove the pod's mounts — that one transition
   * costs a restart, and the UI says so.
   */
  multihostEnabled: boolean('multihost_enabled').notNull().default(false),
  lastUpgradedAt: timestamp('last_upgraded_at'),
  lastError: text('last_error'),
  statusMessage: text('status_message'),
  /**
   * Migration 0053 — current node hosting the deployment's first
   * Running/Pending pod. Refreshed by the status-reconciler every
   * 60 s. Null when no pod exists. Multi-replica deployments report
   * the first found node only; UI labels it as "host node".
   */
  currentNodeName: varchar('current_node_name', { length: 253 }),
  deletedAt: timestamp('deleted_at'),
  status: deploymentStatusEnum().notNull().default('pending'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('deployments_tenant_name_unique').on(table.tenantId, table.name),
  index('deployments_tenant_idx').on(table.tenantId),
  index('deployments_catalog_entry_idx').on(table.catalogEntryId),
  index('deployments_status_idx').on(table.status),
  index('deployments_source_idx').on(table.source),
]);

// ─── Custom Deployments (ADR-036) ───
//
// Three sibling tables hang off a deployments row when source='custom':
//
//  custom_deployment_image_credentials — encrypted PAT per deployment.
//    Materialized as a kubernetes.io/dockerconfigjson Secret in the
//    tenant namespace named `image-pull-{deployment_id}` at deploy
//    time. Cleartext is NEVER returned by the API — only `token_last_four`.
//
//  custom_deployment_image_audit — forensic trail of every image+digest
//    a deployment has pulled. Populated by the status reconciler from
//    Pod.containerStatuses[].imageID once the kubelet has finished
//    pulling. Gated by system_settings.custom_deployments_image_pull_audit.
//
//  custom_deployment_image_check_cache — 60-minute cache of the
//    Docker Registry V2 update checker. Keyed on
//    (image_reference, registry_host, current_tag); the tenant panel's
//    lazy-load "Updates available?" pill reads this. Stale rows are
//    served immediately and a background refresh fires.

/**
 * How the platform reaches each tenant database instance's administrator
 * account, and the lockout incident (migration 0189, db-admin-access.ts).
 */
export const databaseAdminState = pgTable('database_admin_state', {
  deploymentId: varchar('deployment_id', { length: 36 })
    .primaryKey()
    .references(() => deployments.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  engine: varchar('engine', { length: 16 }).notNull(),
  /** socket | trust | restricted | password | locked | open | unreachable */
  mode: varchar('mode', { length: 16 }).notNull(),
  detail: text('detail'),
  lastChanges: text('last_changes'),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
  /** When the instance first reached its target login. */
  convertedAt: timestamp('converted_at', { withTimezone: true }),
  lockedSince: timestamp('locked_since', { withTimezone: true }),
  /** Set once the lockout alert reached someone; drives the recovery notice. */
  alertedAt: timestamp('alerted_at', { withTimezone: true }),
  /** The last pass over what a tenant could have left while it held root. */
  hardenedAt: timestamp('hardened_at', { withTimezone: true }),
  /** The pod that pass ran in: a new pod (a restore, a re-point) is hardened again at once. */
  hardenedPod: varchar('hardened_pod', { length: 253 }),
  /** The last full check; between two, a tick only proves the logins still work. */
  shapedAt: timestamp('shaped_at', { withTimezone: true }),
  /** Since when the instance has not answered (an incident once it lasts an hour). */
  unreachableSince: timestamp('unreachable_since', { withTimezone: true }),
  /** Since when its set-up (the hardening pass) keeps failing — the tenant administrator stays hidden meanwhile. */
  stuckSince: timestamp('stuck_since', { withTimezone: true }),
  /** The last try of a hardening pass that did not finish: tried again hourly. */
  hardenTriedAt: timestamp('harden_tried_at', { withTimezone: true }),
  /** MongoDB: the root password the platform set (encrypted), kept to put a configuration that lost it right. */
  rootSecretCipher: text('root_secret_cipher'),
  /** MongoDB: when root's password was replaced by one only the platform knows. */
  rootRotatedAt: timestamp('root_rotated_at', { withTimezone: true }),
}, (table) => [
  index('database_admin_state_tenant_idx').on(table.tenantId),
]);

/**
 * The tenant's administrator account on each database instance (migration
 * 0189, tenant-admin.ts). The password is AES-256-GCM-encrypted with
 * PLATFORM_ENCRYPTION_KEY; only the credentials view decrypts it.
 */
export const databaseAdminAccounts = pgTable('database_admin_accounts', {
  deploymentId: varchar('deployment_id', { length: 36 })
    .primaryKey()
    .references(() => deployments.id, { onDelete: 'cascade' }),
  username: varchar('username', { length: 64 }).notNull(),
  passwordCipher: text('password_cipher').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
  /** When the account was first set up in the database: the panel shows it from then on. */
  readyAt: timestamp('ready_at', { withTimezone: true }),
});

export const customDeploymentImageCredentials = pgTable('custom_deployment_image_credentials', {
  id: varchar('id', { length: 36 }).primaryKey(),
  deploymentId: varchar('deployment_id', { length: 36 })
    .notNull()
    .references(() => deployments.id, { onDelete: 'cascade' }),
  // Registry host without scheme or path. Validated by api-contracts
  // submitPullCredentialSchema. Examples: 'ghcr.io', 'docker.io',
  // 'registry.example.com:5000'.
  registryHost: varchar('registry_host', { length: 253 }).notNull(),
  username: varchar('username', { length: 255 }).notNull(),
  // Envelope-encrypted token (same PLATFORM_ENCRYPTION_KEY + 'kid:' prefix
  // shape as oidc_settings + mtls_providers). The cleartext PAT is
  // NEVER returned by the API; only the last 4 chars (token_last_four)
  // are surfaced for operator recognition.
  tokenCipher: text('token_cipher').notNull(),
  tokenLastFour: varchar('token_last_four', { length: 4 }).notNull(),
  // timestamptz — NOW() returns timezone-aware values; storing as
  // timestamp would silently truncate the offset across CNPG replicas
  // running in different zones. See migration 0098 header.
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  // Updated on token rotation (PUT /pull-credentials).
  rotatedAt: timestamp('rotated_at', { withTimezone: true }),
}, (table) => [
  // One credential per deployment in Phase 1. Phase 2 introduces a
  // tenant-scoped shared-credential table; this row is overridden by
  // a per-deployment one when present.
  uniqueIndex('custom_deployment_image_credentials_deployment_unique')
    .on(table.deploymentId),
]);

export const customDeploymentImageAudit = pgTable('custom_deployment_image_audit', {
  id: varchar('id', { length: 36 }).primaryKey(),
  deploymentId: varchar('deployment_id', { length: 36 })
    .notNull()
    .references(() => deployments.id, { onDelete: 'cascade' }),
  // Reference exactly as the tenant declared it (e.g. 'nginx:1.27',
  // 'ghcr.io/owner/app@sha256:...'). Kept verbatim for audit.
  image: varchar('image', { length: 500 }).notNull(),
  // Captured from containerStatuses[].imageID once the kubelet has
  // finished pulling. Format: <name>@sha256:<hex>. Null while still
  // pulling — the reconciler fills this on first observation.
  resolvedDigest: varchar('resolved_digest', { length: 256 }),
  // timestamptz so the forensic audit trail is unambiguous across
  // operator locales. See migration 0098 header.
  pulledAt: timestamp('pulled_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // Fast lookup for the audit list view + dedupe-by-digest in the
  // image-audit module.
  index('custom_deployment_image_audit_deployment_idx').on(table.deploymentId),
  index('custom_deployment_image_audit_pulled_idx').on(table.pulledAt),
  // Unique (deployment, digest). Migration 0098 declares this index
  // with `NULLS NOT DISTINCT` (PG15+), which guarantees AT MOST ONE
  // NULL-digest sentinel row per deployment. Drizzle does not expose
  // .nullsNotDistinct() on uniqueIndex() in the version pinned here,
  // so the migration's raw SQL wins at the DB layer; this declaration
  // is for ORM column-shape awareness only.
  uniqueIndex('custom_deployment_image_audit_deployment_digest_unique')
    .on(table.deploymentId, table.resolvedDigest),
]);

export const customDeploymentImageCheckCache = pgTable('custom_deployment_image_check_cache', {
  id: varchar('id', { length: 36 }).primaryKey(),
  // Image reference without the tag — e.g. 'docker.io/library/nginx',
  // 'ghcr.io/owner/app'. Normalised by the update-checker so bare
  // 'nginx' resolves to 'docker.io/library/nginx' first.
  imageReference: varchar('image_reference', { length: 500 }).notNull(),
  registryHost: varchar('registry_host', { length: 253 }).notNull(),
  currentTag: varchar('current_tag', { length: 128 }).notNull(),
  // Latest tag found that is `>= current_tag` by semver ordering, or
  // NULL when no newer tag exists / the registry doesn't ship semver
  // tags / detection failed.
  latestTag: varchar('latest_tag', { length: 128 }),
  // 'no-update' | 'patch' | 'minor' | 'major' | 'unknown'. Stored as
  // text so future severities don't need a migration.
  severity: varchar('severity', { length: 16 }).notNull(),
  // Why 'unknown' — for the UI tooltip.
  reason: text('reason'),
  // timestamptz so the 60-min TTL comparison
  // `checked_at > now() - interval '60 minutes'` does not break under
  // a non-UTC session TimeZone GUC. See migration 0098 header.
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('custom_deployment_image_check_cache_key_unique')
    .on(table.imageReference, table.registryHost, table.currentTag),
  index('custom_deployment_image_check_cache_checked_idx').on(table.checkedAt),
]);

// ─── Notifications ───

export const notifications = pgTable('notifications', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  type: notificationTypeEnum().notNull().default('info'),
  title: varchar('title', { length: 255 }).notNull(),
  message: text('message').notNull(),
  resourceType: varchar('resource_type', { length: 50 }),
  // 64 chars so non-UUID resource ids (e.g. `bkp-<uuid>` = 40 chars,
  // future `<kind>-<uuid>` patterns up to 64) fit. The previous 36-char
  // cap silently dropped notifyUser() calls from the tenant-bundles
  // orchestrator — createNotification's fire-and-forget try/catch
  // swallowed the "value too long for type character varying(36)"
  // error. against staging.
  resourceId: varchar('resource_id', { length: 64 }),
  isRead: integer('is_read').$type<0 | 1>().notNull().default(0),
  readAt: timestamp('read_at'),
  /**
   * Set once, when an unread Action notification has been escalated. NULL is
   * the normal state. Exists so escalation happens exactly once — re-escalating
   * every tick is how an escalation becomes the noise it was meant to cut
   * through.
   */
  escalatedAt: timestamp('escalated_at', { withTimezone: true }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  // Migration 0037 — notification-system Phase 1 extension. Nullable
  // until every legacy caller threads a category through events.ts.
  categoryId: varchar('category_id', { length: 64 }),
  severity: notificationSeverityEnum('severity').notNull().default('info'),
  eventId: varchar('event_id', { length: 36 }),
  dedupeKey: varchar('dedupe_key', { length: 128 }),
  locale: varchar('locale', { length: 8 }).notNull().default('en'),
  tenantId: varchar('tenant_id', { length: 36 }),
}, (table) => [
  index('notifications_user_idx').on(table.userId),
  index('notifications_read_idx').on(table.isRead),
  index('notifications_created_idx').on(table.createdAt),
  index('notifications_category_idx').on(table.categoryId),
  index('notifications_event_idx').on(table.eventId),
]);

// ─── Backup Configurations ───

export const backupConfigurations = pgTable('backup_configurations', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  storageType: storageTypeEnum().notNull(),
  sshHost: varchar('ssh_host', { length: 255 }),
  sshPort: integer('ssh_port').default(22),
  sshUser: varchar('ssh_user', { length: 100 }),
  sshKeyEncrypted: text('ssh_key_encrypted'),
  // Phase 12.5 follow-up: SSH targets can authenticate via password
  // instead of (or in addition to) a PEM key. CHECK constraint at the
  // DB layer enforces that at least one is set when storage_type='ssh'.
  sshPasswordEncrypted: text('ssh_password_encrypted'),
  sshPath: varchar('ssh_path', { length: 500 }),
  s3Endpoint: varchar('s3_endpoint', { length: 500 }),
  s3Bucket: varchar('s3_bucket', { length: 255 }),
  s3Region: varchar('s3_region', { length: 50 }),
  s3AccessKeyEncrypted: varchar('s3_access_key_encrypted', { length: 500 }),
  s3SecretKeyEncrypted: varchar('s3_secret_key_encrypted', { length: 500 }),
  s3Prefix: varchar('s3_prefix', { length: 255 }),
  // R-X17 follow-up (migration 0021): per-target path-style toggle.
  // True for Hetzner/MinIO/B2/R2/Wasabi/Garage (the default). Flip to
  // false for AWS S3 in regions that no longer accept path-style URLs.
  s3UsePathStyle: boolean('s3_use_path_style').notNull().default(true),
  // Phase 9: CIFS/SMB target fields. rclone smb backend handles
  // SMB1/2/3 — works against Hetzner Storage Box, Samba, Windows,
  // TrueNAS, NetApp. Password is stored encrypted with PLATFORM_ENCRYPTION_KEY
  // and re-obscured server-side via rcloneObscure() at Job creation time
  // (rclone's RCLONE_CONFIG_REMOTE_PASS env var requires the obscured form,
  // not plaintext).
  cifsHost: varchar('cifs_host', { length: 255 }),
  cifsPort: integer('cifs_port').default(445),
  cifsShare: varchar('cifs_share', { length: 255 }),
  cifsUser: varchar('cifs_user', { length: 255 }),
  cifsPasswordEncrypted: varchar('cifs_password_encrypted', { length: 500 }),
  cifsDomain: varchar('cifs_domain', { length: 255 }),
  cifsPath: varchar('cifs_path', { length: 500 }),
  // NFS columns (nfs_server / _export / _version / _options) were
  // dropped (migration 0027) — the unprivileged rclone-shim
  // DaemonSet cannot consume an NFS export. See ADR-043 postscript.
  //
  // (this commit): force buildkit cache invalidation. The
  // image 0.1.0-d81c413 was tagged on a commit whose source removed
  // the nfsServer field, but the build picked up a cached
  // dist/db/schema.js that still SELECT'd nfs_server. Result: every
  // GET /admin/backup-configs 500'd with "column nfs_server does not
  // exist", emptying the Remote Storage Targets page even though the
  // DB rows were intact.
  retentionDays: integer('retention_days').notNull().default(30),
  scheduleExpression: varchar('schedule_expression', { length: 100 }).default('0 2 * * *'),
  // `enabled` (0/1) — operator on/off switch per target. `enabled=0`
  // hides the target from binding pickers and from the shim
  // reconciler. The de-facto live flag — set this when adding /
  // removing a target.
  enabled: integer('enabled').notNull().default(1),
  // `active` (boolean) — **Longhorn-BackupTarget-only** designator.
  // Exactly one row per cluster may have active=true (partial unique
  // index `WHERE active=true` in migration 0045). The Longhorn
  // reconciler syncs the active row to Longhorn's single BackupTarget
  // CR, which is what powers native PV-level snapshots offsite.
  //
  // **Not consulted by the shim path** (postgres barman / etcd-snap /
  // tenant-bundles / mail-snapshot) — those use backup_target_assignments
  // per class. A target can be enabled+bound-to-a-shim-class but
  // active=false; backups still flow via the shim. Activating a target
  // is a separate operator choice if they want Longhorn PV snapshots
  // mirrored offsite in addition to the per-class restic flows.
  //
  // Default false is intentional: fresh clusters get no Longhorn
  // BackupTarget until the operator picks one. Mail/system/tenant
  // DR works through the shim regardless.
  active: boolean('active').notNull().default(false),
  lastTestedAt: timestamp('last_tested_at'),
  lastTestStatus: varchar('last_test_status', { length: 50 }),
  // Phase 10: speedtest results. Populated by /admin/backup-configs/:id/speedtest.
  // Operator-readable comparison across all targets in BackupSettings.
  lastSpeedtestAt: timestamp('last_speedtest_at'),
  lastSpeedtestUploadMbps: numeric('last_speedtest_upload_mbps', { precision: 10, scale: 2 }),
  lastSpeedtestDownloadMbps: numeric('last_speedtest_download_mbps', { precision: 10, scale: 2 }),
  lastSpeedtestLatencyMs: integer('last_speedtest_latency_ms'),
  lastSpeedtestPayloadBytes: bigint('last_speedtest_payload_bytes', { mode: 'number' }),
  lastSpeedtestError: text('last_speedtest_error'),
  // R-X5 (migration 0017): per-target drain timeout for the universal
  // backup-rclone-shim. Bounded 30..1800 s by a CHECK constraint at
  // the DB layer; default 300 s (5 min) per RFC §13a.
  drainTimeoutSeconds: integer('drain_timeout_seconds').notNull().default(300),
  // DR safety flag (migration 0029): when true, every platform-driven
  // write or delete against this target is refused with TARGET_FROZEN.
  // Set by the DR restore path so a freshly restored cluster cannot
  // overwrite or prune existing repo contents until the operator
  // confirms integrity via POST /admin/backup-configs/:id/mark-writable.
  // Enforced through requireWritableTarget() at every backup
  // write/delete callsite (see scripts/ci-backup-target-ro-check.sh).
  readOnly: boolean('read_only').notNull().default(false),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// ─── Backup & Metrics Tables ───


export const usageMetrics = pgTable('usage_metrics', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  metricType: metricTypeEnum().notNull(),
  deploymentId: varchar('deployment_id', { length: 36 }),
  value: numeric('value', { precision: 14, scale: 4 }).notNull(),
  // Phase 2: bucketed rollups. Rows are tenant-aggregate (deploymentId null);
  // one per (tenant, metricType, resolution, bucket-start).
  resolution: usageResolutionEnum().notNull().default('hourly'),
  measurementTimestamp: timestamp('measurement_timestamp').notNull().defaultNow(),
}, (table) => [
  index('usage_metrics_tenant_idx').on(table.tenantId),
  index('usage_metrics_type_idx').on(table.metricType),
  index('usage_metrics_ts_idx').on(table.measurementTimestamp),
  // Upsert target for the hourly writer + daily fold. Aggregate rows only
  // (deploymentId null), so it need not include deploymentId.
  uniqueIndex('usage_metrics_bucket_uniq').on(
    table.tenantId, table.metricType, table.resolution, table.measurementTimestamp,
  ),
]);

// ─── Traffic rollup (migration 0176) ───
//
// Every traffic graph's series, kept in the platform database: hourly for 30
// days, then one row per UTC day for a year, then one per UTC month for five.
// The metrics store keeps 30 days and is not backed up, so this is what a
// chart reaching further back reads — and what survives losing it.

/** One series a traffic graph draws: a measurement, in one direction, for one subject. */
export const trafficRollupSeries = pgTable('traffic_rollup_series', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  scope: varchar('scope', { length: 16 }).notNull(),
  metric: varchar('metric', { length: 16 }).notNull(),
  /** Unique within (scope, metric): `<direction>:<subject>`, a pod's `<direction>:<namespace>/<app>`, or the cluster row's own key. */
  seriesKey: varchar('series_key', { length: 512 }).notNull(),
  direction: varchar('direction', { length: 3 }).notNull(),
  /** The bare subject: a node, a tenant namespace, a Traefik service, a pod's application. Null on cluster rows. */
  subject: varchar('subject', { length: 512 }),
  /** The tenant namespace a pod series belongs to. */
  namespace: varchar('namespace', { length: 63 }),
  /** What the panel sends back to select this series again (a pod's name, otherwise the subject). */
  ref: varchar('ref', { length: 512 }),
  name: varchar('name', { length: 512 }).notNull(),
  kind: varchar('kind', { length: 16 }).notNull(),
  grp: varchar('grp', { length: 16 }),
  lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('traffic_rollup_series_uniq').on(table.scope, table.metric, table.seriesKey),
]);

/**
 * A series' value over one bucket: bytes or requests moved in it, or for
 * latency the mean in milliseconds with `weight` = the requests it averages.
 * No row in a measured bucket means nothing moved.
 */
export const trafficRollup = pgTable('traffic_rollup', {
  seriesId: bigint('series_id', { mode: 'number' }).notNull()
    .references(() => trafficRollupSeries.id, { onDelete: 'cascade' }),
  resolution: usageResolutionEnum().notNull(),
  bucket: timestamp('bucket').notNull(),
  value: doublePrecision('value').notNull(),
  weight: doublePrecision('weight'),
}, (table) => [
  primaryKey({ columns: [table.seriesId, table.resolution, table.bucket] }),
  // A chart reads a series' buckets in a time range across every resolution.
  index('traffic_rollup_series_bucket_idx').on(table.seriesId, table.bucket),
  index('traffic_rollup_bucket_idx').on(table.resolution, table.bucket),
]);

/**
 * Buckets the collector measured, per view and direction (and per tenant, for
 * pod views). A bucket missing here was never measured — a gap, not a zero —
 * even when other views were measured in it.
 */
export const trafficRollupCoverage = pgTable('traffic_rollup_coverage', {
  scope: varchar('scope', { length: 16 }).notNull(),
  metric: varchar('metric', { length: 16 }).notNull(),
  direction: varchar('direction', { length: 3 }).notNull(),
  /** A pod view's tenant namespace; '' for every other view. */
  namespace: varchar('namespace', { length: 63 }).notNull().default(''),
  resolution: usageResolutionEnum().notNull(),
  bucket: timestamp('bucket').notNull(),
}, (table) => [
  primaryKey({ columns: [table.scope, table.metric, table.direction, table.namespace, table.resolution, table.bucket] }),
]);


// ─── Cron Jobs & Audit Tables ───

export const cronJobs = pgTable('cron_jobs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  type: cronJobTypeEnum().notNull().default('webcron'),
  schedule: varchar('schedule', { length: 100 }).notNull(),
  command: text('command'),
  url: varchar('url', { length: 2000 }),
  httpMethod: httpMethodEnum().default('GET'),
  deploymentId: varchar('deployment_id', { length: 36 }),
  /** Per-job run ceiling in seconds; NULL keeps the per-type default. */
  timeoutSeconds: integer('timeout_seconds'),
  /** IANA zone the schedule is read in; NULL follows the platform timezone. */
  timezone: varchar('timezone', { length: 64 }),
  enabled: integer('enabled').notNull().default(1),
  lastRunAt: timestamp('last_run_at'),
  lastRunStatus: lastRunStatusEnum(),
  lastRunDurationMs: integer('last_run_duration_ms'),
  lastRunResponseCode: integer('last_run_response_code'),
  lastRunOutput: text('last_run_output'),
  /** The tenant's own failed runs in a row (migration 0164); see cron-jobs/failure-streak.ts. */
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  // Failure email, opt-in per job (migration 0146). notifyTenantEmail is a
  // flag, not a copy: the tenant's primary email is resolved at send time.
  notifyOnFailure: boolean('notify_on_failure').notNull().default(false),
  notifyTenantEmail: boolean('notify_tenant_email').notNull().default(true),
  notifyEmail: varchar('notify_email', { length: 255 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('cron_jobs_tenant_idx').on(table.tenantId),
]);

export const auditLogs = pgTable('audit_logs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }),
  actionType: varchar('action_type', { length: 50 }).notNull(),
  resourceType: varchar('resource_type', { length: 50 }).notNull(),
  resourceId: varchar('resource_id', { length: 36 }),
  actorId: varchar('actor_id', { length: 36 }).notNull(),
  actorType: actorTypeEnum().notNull().default('user'),
  httpMethod: varchar('http_method', { length: 10 }),
  httpPath: varchar('http_path', { length: 500 }),
  httpStatus: integer('http_status'),
  changes: jsonb('changes').$type<Record<string, unknown>>(),
  ipAddress: varchar('ip_address', { length: 45 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  index('audit_logs_tenant_idx').on(table.tenantId),
  index('audit_logs_actor_idx').on(table.actorId),
  index('audit_logs_action_idx').on(table.actionType),
  index('audit_logs_created_idx').on(table.createdAt),
]);

// ─── Refresh Tokens (Phase 3 split-token auth) ───
//
// Replaces the in-memory tokenDenylist Map with a DB-backed table.
// The access JWT is short-lived (30 min) and verified statelessly.
// Refresh tokens are 256-bit opaque random strings, hashed (sha256)
// at rest, and validated via DB lookup on `/auth/refresh`.
//
// Rotation chain: each `family_id` groups successive refresh tokens
// for one login session. On rotation, the previous token is marked
// `revoked_at = now() / revoked_reason='rotated'` and a fresh one is
// inserted with the same family_id. If a previously-rotated token is
// re-presented, the entire family is revoked (`reuse_detected`) on
// the assumption the token leaked.

// Reason values: 'logout' | 'rotated' | 'reuse_detected' | 'password_change' | 'admin_revoke'
// Stored as varchar (not enum) so we can add new reasons without a migration.

// Step-ups, per session (migration 0179). `sessionId` is the access token's
// `sid` (its refresh-token family) or, without one, its `jti`; `userId` is
// whose credential was checked — the staff member under "Login as tenant".
export const authStepUps = pgTable('auth_step_ups', {
  sessionId: varchar('session_id', { length: 64 }).primaryKey(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  method: varchar('method', { length: 16 }).notNull(),
  steppedUpAt: timestamp('stepped_up_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('auth_step_ups_at_idx').on(table.steppedUpAt),
]);

export const refreshTokens = pgTable('refresh_tokens', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  familyId: varchar('family_id', { length: 36 }).notNull(),
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  panel: panelEnum().notNull(),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'cascade' }),
  userAgent: varchar('user_agent', { length: 500 }),
  ipAddress: varchar('ip_address', { length: 64 }),
  issuedAt: timestamp('issued_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  revokedReason: varchar('revoked_reason', { length: 50 }),
}, (table) => [
  uniqueIndex('refresh_tokens_hash_unique').on(table.tokenHash),
  index('refresh_tokens_user_idx').on(table.userId),
  index('refresh_tokens_family_idx').on(table.familyId),
  index('refresh_tokens_expires_idx').on(table.expiresAt),
]);

// ─── Provisioning Tasks ───

export const provisioningTasks = pgTable('provisioning_tasks', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  type: provTaskTypeEnum().notNull(),
  status: provTaskStatusEnum().notNull().default('pending'),
  currentStep: varchar('current_step', { length: 100 }),
  totalSteps: integer('total_steps').notNull().default(0),
  completedSteps: integer('completed_steps').notNull().default(0),
  stepsLog: jsonb('steps_log').$type<Array<{ name: string; status: string; startedAt: string | null; completedAt: string | null; error?: string | null }>>(),
  errorMessage: text('error_message'),
  startedBy: varchar('started_by', { length: 36 }),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('provisioning_tasks_tenant_idx').on(table.tenantId),
  index('provisioning_tasks_status_idx').on(table.status),
]);

// ─── Protected Directories ───

export const protectedDirectories = pgTable('protected_directories', {
  id: varchar('id', { length: 36 }).primaryKey(),
  domainId: varchar('domain_id', { length: 36 }).notNull()
    // ON DELETE CASCADE since migration 0174: the row describes the domain, and
    // nothing else ever deleted it, so a deleted domain left it behind.
    .references(() => domains.id, { onDelete: 'cascade' }),
  path: varchar('path', { length: 500 }).notNull(),
  realm: varchar('realm', { length: 255 }).notNull().default('Restricted Area'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('protected_dirs_domain_idx').on(table.domainId),
]);

export const protectedDirectoryUsers = pgTable('protected_directory_users', {
  id: varchar('id', { length: 36 }).primaryKey(),
  directoryId: varchar('directory_id', { length: 36 }).notNull(),
  username: varchar('username', { length: 255 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  enabled: integer('enabled').notNull().default(1),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('protected_dir_users_unique').on(table.directoryId, table.username),
  index('protected_dir_users_dir_idx').on(table.directoryId),
]);

// ─── Hosting Settings ───

export const hostingSettings = pgTable('hosting_settings', {
  id: varchar('id', { length: 36 }).primaryKey(),
  domainId: varchar('domain_id', { length: 36 }).notNull()
    // ON DELETE CASCADE since migration 0174: the row describes the domain, and
    // nothing else ever deleted it, so a deleted domain left it behind.
    .references(() => domains.id, { onDelete: 'cascade' }),
  redirectWww: integer('redirect_www').notNull().default(0),
  redirectHttps: integer('redirect_https').notNull().default(1),
  forwardExternal: varchar('forward_external', { length: 500 }),
  webrootPath: varchar('webroot_path', { length: 500 }).notNull().default('/var/www/html'),
  hostingEnabled: integer('hosting_enabled').notNull().default(1),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('hosting_settings_domain_unique').on(table.domainId),
]);

// ─── User Roles (RBAC Association) ───

export const userRoles = pgTable('user_roles', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  roleId: varchar('role_id', { length: 36 }).notNull(),
  scopeType: scopeTypeEnum().notNull().default('global'),
  scopeId: varchar('scope_id', { length: 36 }),
  assignedBy: varchar('assigned_by', { length: 36 }),
  assignedAt: timestamp('assigned_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('uk_user_role_scope').on(table.userId, table.roleId, table.scopeType, table.scopeId),
  index('user_roles_user_idx').on(table.userId),
  index('user_roles_role_idx').on(table.roleId),
]);

// ─── DNS Records ───

export const dnsRecords = pgTable('dns_records', {
  id: varchar('id', { length: 36 }).primaryKey(),
  // Migration 0020 added the FK + ON DELETE CASCADE. Mirror it here
  // so Drizzle's type inference stays in sync and future db:generate
  // runs do not regenerate a schema without the constraint.
  domainId: varchar('domain_id', { length: 36 })
    .notNull()
    .references(() => domains.id, { onDelete: 'cascade' }),
  // Migration 0050 renamed the DB column "recordType" → record_type
  // (the enum column was originally declared without an explicit name,
  // so Drizzle used the camelCase TS property as the column name).
  recordType: dnsRecordTypeEnum('record_type').notNull(),
  recordName: varchar('record_name', { length: 253 }),
  recordValue: varchar('record_value', { length: 1000 }),
  ttl: integer('ttl').notNull().default(3600),
  priority: integer('priority'),
  weight: integer('weight'),
  port: integer('port'),
  // Migration 0084. Which subsystem provisioned this row: 'ingress-route',
  // 'mail', 'dkim', 'jmap', 'apex-drift'. NULL = user-created.
  //
  // Auto-provisioning used to write to the DNS server and never insert here,
  // so platform-created records were invisible in the panel and the cleanup
  // that removes them by name had nothing to find. Owning the row means a
  // reconciler can replace exactly what it created — and must never touch a
  // NULL row, which belongs to the user.
  managedBy: varchar('managed_by', { length: 32 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('dns_records_domain_idx').on(table.domainId),
  index('dns_records_type_idx').on(table.recordType),
]);

// ─── Ingress Routes ───

export const ingressRoutes = pgTable('ingress_routes', {
  id: varchar('id', { length: 36 }).primaryKey(),
  // Migration 0020 — CASCADE deletes when the domain is removed.
  domainId: varchar('domain_id', { length: 36 })
    .notNull()
    .references(() => domains.id, { onDelete: 'cascade' }),
  hostname: varchar('hostname', { length: 255 }).notNull(),
  path: varchar('path', { length: 255 }).notNull().default('/'),
  // Migration 0076 — polymorphic target. Exactly one of deploymentId or
  // privateWorkerId is set (CHECK constraint at the SQL layer).
  targetType: ingressTargetTypeEnum('target_type').notNull().default('deployment'),
  deploymentId: varchar('deployment_id', { length: 36 }),
  privateWorkerId: varchar('private_worker_id', { length: 36 }),
  ingressCname: varchar('ingress_cname', { length: 255 }).notNull(),
  nodeHostname: varchar('node_hostname', { length: 255 }),
  isApex: integer('is_apex').notNull().default(0),
  tlsMode: tlsModeEnum().notNull().default('auto'),
  status: ingressStatusEnum().notNull().default('pending'),
  // Migration 0170 — false switches the route off: no router is built for it,
  // while every setting below (and its DNS records and certificate) is kept.
  enabled: boolean('enabled').notNull().default(true),
  // ── Redirect settings ──
  forceHttps: integer('force_https').notNull().default(1),
  wwwRedirect: wwwRedirectEnum('www_redirect').notNull().default('none'),
  redirectUrl: varchar('redirect_url', { length: 2048 }),
  // 301 (permanent) or 302 (temporary). New routes default to 302; rows that
  // already had a redirect when 0106 ran were pinned to the 301 they were
  // serving, so shipping the picker changed no live redirect.
  redirectStatusCode: integer('redirect_status_code').$type<301 | 302>().notNull().default(302),
  // ── Security settings ──
  ipAllowlist: text('ip_allowlist'),
  rateLimitRps: integer('rate_limit_rps'),
  rateLimitConnections: integer('rate_limit_connections'),
  rateLimitBurstMultiplier: numeric('rate_limit_burst_multiplier', { precision: 4, scale: 1 }),
  // ── WAF settings ──
  wafEnabled: integer('waf_enabled').notNull().default(0),
  // 1 = detection only: checked and logged, never blocked (only while wafEnabled=1).
  wafDetectionOnly: integer('waf_detection_only').notNull().default(0),
  wafOwaspCrs: integer('waf_owasp_crs').notNull().default(0),
  wafAnomalyThreshold: integer('waf_anomaly_threshold').notNull().default(10),
  wafExcludedRules: text('waf_excluded_rules'),
  // ── HSTS settings (migration 0077) ──
  // Emitted as a Traefik `headers` Middleware. Default OFF because HSTS is
  // sticky — a browser that has seen the header refuses plain HTTP for
  // hstsMaxAge seconds and the server cannot recall it. Traefik only sends the
  // header on TLS connections (we never set `forceSTSHeader`), so a plain-HTTP
  // request never receives it.
  hstsEnabled: integer('hsts_enabled').notNull().default(0),
  hstsMaxAge: integer('hsts_max_age').notNull().default(31536000),
  hstsIncludeSubdomains: integer('hsts_include_subdomains').notNull().default(0),
  hstsPreload: integer('hsts_preload').notNull().default(0),
  // ── Advanced settings ──
  customErrorCodes: varchar('custom_error_codes', { length: 255 }),
  additionalHeaders: jsonb('additional_headers').$type<Record<string, string>>(),
  // ── Custom-deployment routing ──
  servicePort: integer('service_port'),
  /**
   * Migration 0104 — which folder this hostname serves, relative to the
   * tenant PVC ROOT (the same convention as `deployments.extra_mounts.folder`,
   * and the reason a route can serve ANY folder the tenant sees in the file
   * manager rather than only a child of the deployment's own storage_path).
   *
   * NULL keeps today's behaviour: the hostname is answered by the stock
   * single-site vhost from the deployment's document root, which also stays
   * the catch-all for hostnames matching no generated site.
   */
  siteFolder: varchar('site_folder', { length: 500 }),
  // Migration 0105 — the PHP sandbox root (open_basedir). Equals
  // siteFolder unless the app serves from a public/ subfolder.
  appRoot: varchar('app_root', { length: 500 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('ingress_routes_hostname_path_domain_unique').on(table.hostname, table.path, table.domainId),
  index('ingress_routes_domain_idx').on(table.domainId),
  index('ingress_routes_deployment_idx').on(table.deploymentId),
  index('ingress_routes_private_worker_idx').on(table.privateWorkerId),
]);

export type IngressRoute = typeof ingressRoutes.$inferSelect;

// ─── Route Protected Directories ───

export const routeProtectedDirs = pgTable('route_protected_dirs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  routeId: varchar('route_id', { length: 36 }).notNull()
    .references(() => ingressRoutes.id, { onDelete: 'cascade' }),
  path: varchar('path', { length: 255 }).notNull(),
  realm: varchar('realm', { length: 255 }).notNull().default('Restricted'),
  enabled: integer('enabled').notNull().default(1),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('route_protected_dirs_route_idx').on(table.routeId),
  uniqueIndex('route_protected_dirs_route_path').on(table.routeId, table.path),
]);

// ─── Route Auth Users ───

export const routeAuthUsers = pgTable('route_auth_users', {
  id: varchar('id', { length: 36 }).primaryKey(),
  dirId: varchar('dir_id', { length: 36 })
    .notNull()
    .references(() => routeProtectedDirs.id, { onDelete: 'cascade' }),
  username: varchar('username', { length: 255 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }).notNull(),
  enabled: integer('enabled').notNull().default(1),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('route_auth_users_dir_username').on(table.dirId, table.username),
  index('route_auth_users_dir_idx').on(table.dirId),
]);

// ─── WAF Logs ───

// route_id + tenant_id are NULLABLE since 0013_waf_logs_admin_hosts. Admin-host
// events (admin.<apex>, api.<apex>, etc.) don't have an ingress_routes row, so
// the scraper writes them with route_id=NULL and hostname populated. The
// per-route endpoint /tenants/.../waf-logs still filters by route_id which only
// matches rows that DO have one. Cluster-wide listing uses /admin/security/waf-events.
export const wafLogs = pgTable('waf_logs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  routeId: varchar('route_id', { length: 36 })
    .references(() => ingressRoutes.id, { onDelete: 'set null' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'set null' }),
  hostname: varchar('hostname', { length: 255 }).notNull().default(''),
  ruleId: varchar('rule_id', { length: 50 }).notNull(),
  severity: varchar('severity', { length: 20 }).notNull(),
  message: text('message').notNull(),
  requestUri: text('request_uri'),
  requestMethod: varchar('request_method', { length: 10 }),
  sourceIp: varchar('source_ip', { length: 45 }),
  matchedData: text('matched_data'),
  // ModSecurity's own `<unique_id>:<ruleId>`, the identity of ONE rule match on
  // ONE transaction. The scraper reads a 35s log window every 30s, so a 5s band
  // is deliberately re-read to avoid gaps — without a stable key those re-reads
  // were inserted a second time. NULL when ModSecurity emitted no unique_id:
  // the scraper's fallback is derived from Date.now() and differs on every
  // re-read, so it is not an identity, and Postgres lets NULLs coexist under a
  // unique index (those rare rows simply keep the old duplicate-prone
  // behaviour rather than colliding with each other).
  eventKey: varchar('event_key', { length: 128 }),
  // Logged on a route in detection-only mode: the request was NOT blocked.
  detectionOnly: boolean('detection_only').notNull().default(false),
  // 0184: why ModSecurity did NOT refuse the request (its audit record's
  // is_interrupted was false) — allowlisted_ip | trusted_ip | below_threshold |
  // not_enforced. NULL = blocked, or logged before 0184. "Blocked" is
  // NOT detection_only AND pass_reason IS NULL.
  passReason: varchar('pass_reason', { length: 20 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('waf_logs_event_key_uniq').on(table.eventKey),
  index('waf_logs_route_idx').on(table.routeId),
  // 0169: a route's rows newest-first — the retention ceiling and the tenant summary.
  index('waf_logs_route_created_idx').on(table.routeId, table.createdAt),
  index('waf_logs_tenant_idx').on(table.tenantId),
  index('waf_logs_created_idx').on(table.createdAt),
  // Keyset cursor for the auto-ban scheduler: (created_at, id) ordering with
  // the id only as a tiebreaker. Never order this table by id alone — it is a
  // random UUID v4, and doing so silently starved the scheduler (migration 0100).
  index('waf_logs_created_id_idx').on(table.createdAt, table.id),
  index('waf_logs_hostname_created_idx').on(table.hostname, table.createdAt),
  index('waf_logs_rule_id_created_idx').on(table.ruleId, table.createdAt),
  // 0184: a route's rows by source address — the tenant's "by source IP" view and IP filter.
  index('waf_logs_route_source_created_idx').on(table.routeId, table.sourceIp, table.createdAt),
]);

// F4 — DB-backed WAF rule exclusions. Companion to the static
// k8s/base/modsecurity-crs/exclusion-rules-configmap.yaml; backend
// reconciler renders enabled rows into modsec-crs-exclusions-dynamic
// ConfigMap + bumps Deployment annotation to roll modsec-crs.
export const wafRuleExclusions = pgTable('waf_rule_exclusions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  ruleId: varchar('rule_id', { length: 16 }).notNull(),
  hostnameRegex: varchar('hostname_regex', { length: 255 }).notNull(),
  // 0168: narrows the exclusion to matching request paths; NULL = every path.
  pathRegex: varchar('path_regex', { length: 255 }),
  scope: varchar('scope', { length: 32 }).notNull(),
  reason: text('reason').notNull(),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  disabled: boolean('disabled').notNull().default(false),
  // B2: nullable tenant + route ownership.
  // Both NULL = admin-scoped (current behaviour). Both set = tenant-
  // scoped, hostnameRegex must exactly match the route's hostname (the
  // service layer forces this server-side — clients can't pick the
  // regex). DB CHECK constraint enforces "both or neither". FK ON
  // DELETE CASCADE drops the row when its tenant or route is removed.
  tenantId: varchar('tenant_id', { length: 36 }).references(() => tenants.id, { onDelete: 'cascade' }),
  routeId: varchar('route_id', { length: 36 }).references(() => ingressRoutes.id, { onDelete: 'cascade' }),
}, (table) => [
  index('waf_rule_exclusions_disabled_idx').on(table.disabled),
  index('waf_rule_exclusions_rule_id_idx').on(table.ruleId),
  // Partial index — mirrors the `WHERE tenant_id IS NOT NULL` clause
  // in migration 0031 so a `db:generate` regeneration doesn't widen
  // it to include the (NULL, NULL) admin-scoped rows that dominate
  // this table.
  index('waf_rule_exclusions_tenant_route_idx').on(table.tenantId, table.routeId).where(isNotNull(table.tenantId)),
]);

// 0184: addresses a tenant trusts on ONE route — the WAF still inspects and
// logs their requests on that route's hostname but never blocks them
// (rendered as ctl:ruleEngine=DetectionOnly behind the hostname). The value is
// canonical (modules/waf-trusted-ips/ip-value.ts); the DB CHECK keeps
// non-address characters out of the rendered SecRule.
export const wafTrustedIps = pgTable('waf_trusted_ips', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }).notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  routeId: varchar('route_id', { length: 36 }).notNull().references(() => ingressRoutes.id, { onDelete: 'cascade' }),
  value: varchar('value', { length: 49 }).notNull(),
  note: varchar('note', { length: 200 }),
  createdBy: varchar('created_by', { length: 255 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('waf_trusted_ips_route_value_uniq').on(table.routeId, table.value),
  index('waf_trusted_ips_tenant_idx').on(table.tenantId),
]);

// F3 — CrowdSec auto-ban audit table. One row per evaluator decision
// (banned OR skipped-with-reason). UI surfaces the most-recent 50 in
// the "Auto-Ban runs" panel of the Banned-IPs tab.
export const crowdsecAutobanRuns = pgTable('crowdsec_autoban_runs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  triggeredAt: timestamp('triggered_at', { withTimezone: true }).notNull().defaultNow(),
  sourceIp: varchar('source_ip', { length: 45 }).notNull(),
  hostname: varchar('hostname', { length: 255 }),
  ruleIds: jsonb('rule_ids').$type<string[]>().notNull(),
  eventCount: integer('event_count').notNull(),
  windowSeconds: integer('window_seconds').notNull(),
  banDuration: varchar('ban_duration', { length: 16 }).notNull(),
  banId: bigint('ban_id', { mode: 'number' }),
  outcome: varchar('outcome', { length: 32 }).notNull(),
  outcomeDetail: text('outcome_detail'),
}, (table) => [
  index('crowdsec_autoban_runs_triggered_at_idx').on(table.triggeredAt),
  index('crowdsec_autoban_runs_source_ip_idx').on(table.sourceIp),
]);

// ─── SSH Keys ───

export const sshKeys = pgTable('ssh_keys', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  publicKey: text('public_key').notNull(),
  keyFingerprint: varchar('key_fingerprint', { length: 255 }).notNull(),
  keyAlgorithm: varchar('key_algorithm', { length: 50 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('ssh_keys_fingerprint_unique').on(table.keyFingerprint),
  uniqueIndex('ssh_keys_tenant_name_unique').on(table.tenantId, table.name),
  index('ssh_keys_tenant_idx').on(table.tenantId),
]);

// ─── SFTP Users ───

export const sftpUsers = pgTable('sftp_users', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  username: varchar('username', { length: 100 }).notNull(),
  passwordHash: varchar('password_hash', { length: 255 }),
  description: varchar('description', { length: 255 }),
  enabled: integer('enabled').notNull().default(1),
  homePath: varchar('home_path', { length: 512 }).notNull().default('/'),
  allowWrite: integer('allow_write').notNull().default(1),
  allowDelete: integer('allow_delete').notNull().default(0),
  ipWhitelist: text('ip_whitelist'),
  maxConcurrentSessions: integer('max_concurrent_sessions').notNull().default(3),
  lastLoginAt: timestamp('last_login_at'),
  lastLoginIp: varchar('last_login_ip', { length: 45 }),
  expiresAt: timestamp('expires_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('sftp_users_username_unique').on(table.username),
  index('sftp_users_tenant_idx').on(table.tenantId),
  index('sftp_users_expires_idx').on(table.expiresAt),
]);

// ─── SFTP User SSH Keys (scoped to individual SFTP users) ───

export const sftpUserSshKeys = pgTable('sftp_user_ssh_keys', {
  id: varchar('id', { length: 36 }).primaryKey(),
  sftpUserId: varchar('sftp_user_id', { length: 36 }).notNull().references(() => sftpUsers.id, { onDelete: 'cascade' }),
  sshKeyId: varchar('ssh_key_id', { length: 36 }).notNull().references(() => sshKeys.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('sftp_user_ssh_keys_unique').on(table.sftpUserId, table.sshKeyId),
  index('sftp_user_ssh_keys_user_idx').on(table.sftpUserId),
  index('sftp_user_ssh_keys_key_idx').on(table.sshKeyId),
]);

// ─── SFTP Audit Log ───

export const sftpAuditLog = pgTable('sftp_audit_log', {
  id: varchar('id', { length: 36 }).primaryKey(),
  sftpUserId: varchar('sftp_user_id', { length: 36 })
    .references(() => sftpUsers.id, { onDelete: 'set null' }),
  // Nullable: FAILED_AUTH events fire before a user/tenant resolves, so
  // there is no tenant to attribute them to. Session + transfer events
  // always carry one.
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'cascade' }),
  event: varchar('event', { length: 50 }).notNull(), // CONNECT, DISCONNECT, FAILED_AUTH
  sourceIp: varchar('source_ip', { length: 45 }).notNull(),
  protocol: varchar('protocol', { length: 10 }).notNull().default('sftp'), // sftp, scp, rsync, ftps
  sessionId: varchar('session_id', { length: 128 }),
  durationSeconds: integer('duration_seconds'),
  bytesTransferred: numeric('bytes_transferred', { precision: 18, scale: 0 }),
  errorMessage: varchar('error_message', { length: 512 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  index('sftp_audit_tenant_idx').on(table.tenantId, table.createdAt),
  index('sftp_audit_user_idx').on(table.sftpUserId, table.createdAt),
  index('sftp_audit_created_idx').on(table.createdAt),
]);

// ─── Subscription Billing Cycles ───

export const subscriptionBillingCycles = pgTable('subscription_billing_cycles', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  billingCycleStart: timestamp('billing_cycle_start').notNull(),
  billingCycleEnd: timestamp('billing_cycle_end').notNull(),
  planId: varchar('plan_id', { length: 36 }).notNull(),
  basePriceUsd: numeric('base_price_usd', { precision: 10, scale: 2 }),
  overagesPriceUsd: numeric('overages_price_usd', { precision: 10, scale: 2 }).default('0'),
  totalPriceUsd: numeric('total_price_usd', { precision: 10, scale: 2 }).notNull(),
  status: billingStatusEnum().notNull().default('draft'),
  externalBillingId: varchar('external_billing_id', { length: 255 }),
  invoiceNumber: varchar('invoice_number', { length: 50 }),
  paidAt: timestamp('paid_at'),
  invoicedAt: timestamp('invoiced_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('uk_tenant_cycle').on(table.tenantId, table.billingCycleStart),
  index('billing_cycles_tenant_idx').on(table.tenantId),
  index('billing_cycles_status_idx').on(table.status),
]);

// ─── Resource Quotas ───

export const resourceQuotas = pgTable('resource_quotas', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  cpuCoresLimit: numeric('cpu_cores_limit', { precision: 5, scale: 2 }),
  memoryGbLimit: integer('memory_gb_limit'),
  storageGbLimit: integer('storage_gb_limit'),
  bandwidthGbLimit: integer('bandwidth_gb_limit'),
  cpuCoresCurrent: numeric('cpu_cores_current', { precision: 5, scale: 2 }).default('0'),
  memoryGbCurrent: integer('memory_gb_current').default(0),
  storageGbCurrent: integer('storage_gb_current').default(0),
  cpuWarningThreshold: numeric('cpu_warning_threshold', { precision: 5, scale: 2 }).default('80'),
  memoryWarningThreshold: integer('memory_warning_threshold').default(80),
  storageWarningThreshold: integer('storage_warning_threshold').default(80),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('resource_quotas_tenant_unique').on(table.tenantId),
]);

// ─── Email System ───

// ── R1 PR 1: Plesk migration (mig 0061) ──────────────────────────────────
export const pleskSources = pgTable('plesk_sources', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  hostname: varchar('hostname', { length: 255 }).notNull(),
  sshPort: integer('ssh_port').notNull().default(22),
  sshUser: varchar('ssh_user', { length: 64 }).notNull().default('root'),
  // 'key' | 'password' — which credential below is populated.
  authMethod: varchar('auth_method', { length: 16 }).notNull().default('key'),
  // AES-256-GCM (oidc/crypto.ts) of the SSH private key (auth_method='key').
  sshKeyEncrypted: text('ssh_key_encrypted'),
  // AES-256-GCM of the SSH password (auth_method='password').
  sshPasswordEncrypted: text('ssh_password_encrypted'),
  pleskVersion: varchar('plesk_version', { length: 64 }),
  // 'sym' (reversible) | 'crypt' (hashed) | 'mixed' | null.
  passwordStorage: varchar('password_storage', { length: 16 }),
  lastDiscoveredAt: timestamp('last_discovered_at', { withTimezone: true }),
  status: varchar('status', { length: 24 }).notNull().default('registered'),
  createdBy: varchar('created_by', { length: 36 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const pleskDiscoveries = pgTable('plesk_discoveries', {
  id: varchar('id', { length: 36 }).primaryKey(),
  sourceId: varchar('source_id', { length: 36 })
    .notNull()
    .references(() => pleskSources.id, { onDelete: 'cascade' }),
  status: varchar('status', { length: 16 }).$type<PleskDiscoveryResponse['status']>().notNull().default('pending'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  inventory: jsonb('inventory').$type<NonNullable<PleskDiscoveryResponse['inventory']>>(),
  error: text('error'),
  logTail: text('log_tail'),
}, (table) => [
  index('plesk_discoveries_source_idx').on(table.sourceId, table.startedAt),
]);

// R1 PR 2 — provisioning one discovered subscription onto the platform.
export const pleskMigrations = pgTable('plesk_migrations', {
  id: varchar('id', { length: 36 }).primaryKey(),
  sourceId: varchar('source_id', { length: 36 })
    .notNull()
    .references(() => pleskSources.id, { onDelete: 'cascade' }),
  discoveryId: varchar('discovery_id', { length: 36 })
    .references(() => pleskDiscoveries.id, { onDelete: 'set null' }),
  subscriptionName: varchar('subscription_name', { length: 255 }).notNull(),
  // Frozen PleskSubscription inventory at create-time (authoritative).
  subscriptionSnapshot: jsonb('subscription_snapshot').$type<Record<string, unknown>>().notNull(),
  // Derived from the mapped tenant (operator maps onto an existing tenant,
  // not a plan). Nullable; kept for audit of the tenant's plan at migrate time.
  targetPlanId: varchar('target_plan_id', { length: 36 })
    .references(() => hostingPlans.id),
  // Legacy create-a-tenant field; unused under tenant-first mapping.
  contactEmail: varchar('contact_email', { length: 320 }),
  // The pre-created, operator-sized tenant this subscription maps onto. Set
  // at create now; SET NULL if the tenant is later deleted (audit survives).
  targetTenantId: varchar('target_tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'set null' }),
  // pending | running | completed | failed | partial
  status: varchar('status', { length: 16 }).notNull().default('pending'),
  // Per-leg state map: { preflight: {...}, domains: {...}, email: {...} }.
  legs: jsonb('legs').$type<Record<string, unknown>>().notNull().default({}),
  error: text('error'),
  createdBy: varchar('created_by', { length: 36 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('plesk_migrations_source_idx').on(table.sourceId, table.createdAt),
]);

// ROADMAP R5 (mig 0110): DMARC aggregate reports.
//
// Stalwart parses the RFC 7489 XML and hands us a typed object; these tables
// hold the summary and the per-source breakdown. Counts are denormalised at
// ingest — they never change once written, and recomputing them on read would
// re-walk every source row for every page view.
export const emailDmarcReports = pgTable('email_dmarc_reports', {
  id: varchar('id', { length: 36 }).primaryKey(),
  stalwartReportId: varchar('stalwart_report_id', { length: 64 }).notNull(),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'set null' }),
  emailDomainId: varchar('email_domain_id', { length: 36 })
    .references(() => emailDomains.id, { onDelete: 'set null' }),
  policyDomain: varchar('policy_domain', { length: 255 }),
  orgName: varchar('org_name', { length: 255 }),
  reporterEmail: varchar('reporter_email', { length: 320 }),
  reportId: varchar('report_id', { length: 255 }),
  dateRangeBegin: timestamp('date_range_begin', { withTimezone: true }),
  dateRangeEnd: timestamp('date_range_end', { withTimezone: true }),
  policyDisposition: varchar('policy_disposition', { length: 32 }),
  policyAdkim: varchar('policy_adkim', { length: 16 }),
  policyAspf: varchar('policy_aspf', { length: 16 }),
  totalMessages: integer('total_messages').notNull().default(0),
  passMessages: integer('pass_messages').notNull().default(0),
  failMessages: integer('fail_messages').notNull().default(0),
  dkimPassMessages: integer('dkim_pass_messages').notNull().default(0),
  spfPassMessages: integer('spf_pass_messages').notNull().default(0),
  quarantinedMessages: integer('quarantined_messages').notNull().default(0),
  rejectedMessages: integer('rejected_messages').notNull().default(0),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  raw: jsonb('raw').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('email_dmarc_reports_report_unique').on(table.stalwartReportId),
  index('email_dmarc_reports_tenant_idx').on(table.tenantId, table.receivedAt),
  index('email_dmarc_reports_domain_idx').on(table.policyDomain, table.receivedAt),
  index('email_dmarc_reports_received_idx').on(table.receivedAt),
]);

/**
 * ARF (RFC 5965) abuse reports about mail from a tenant domain.
 *
 * One row per report Stalwart parsed and the poller consumed. Distinct from
 * the retired `email_fbl_complaints`: that one existed to compute a complaint
 * RATE from provider feedback loops and needed per-provider enrolment to
 * produce any rows; this is the incident itself, which arrives unsolicited and
 * is worth reading one at a time.
 */
export const emailAbuseReports = pgTable('email_abuse_reports', {
  id: varchar('id', { length: 36 }).primaryKey(),
  stalwartReportId: varchar('stalwart_report_id', { length: 64 }).notNull(),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'set null' }),
  domain: varchar('domain', { length: 255 }),
  feedbackType: varchar('feedback_type', { length: 32 }).notNull(),
  originalMailFrom: varchar('original_mail_from', { length: 320 }),
  originalRcptTo: varchar('original_rcpt_to', { length: 320 }),
  sourceIp: varchar('source_ip', { length: 64 }),
  reportingMta: varchar('reporting_mta', { length: 255 }),
  reporter: varchar('reporter', { length: 320 }),
  subject: text('subject'),
  incidents: integer('incidents').notNull().default(1),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  /** Set once the admin roster has been told, so a restart cannot re-announce. */
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
  raw: jsonb('raw').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('email_abuse_reports_report_unique').on(table.stalwartReportId),
  index('email_abuse_reports_tenant_idx').on(table.tenantId, table.receivedAt),
  index('email_abuse_reports_domain_idx').on(table.domain, table.receivedAt),
  index('email_abuse_reports_received_idx').on(table.receivedAt),
]);

/**
 * TLS-RPT (RFC 8460) reports about inbound delivery to this platform's MX.
 *
 * One row per report. The per-policy / per-failure breakdown lives in
 * `failures` rather than a child table — see the migration for why.
 */
export const emailTlsReports = pgTable('email_tls_reports', {
  id: varchar('id', { length: 36 }).primaryKey(),
  stalwartReportId: varchar('stalwart_report_id', { length: 64 }).notNull(),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'set null' }),
  policyDomain: varchar('policy_domain', { length: 255 }),
  orgName: varchar('org_name', { length: 255 }),
  contactInfo: varchar('contact_info', { length: 320 }),
  reportId: varchar('report_id', { length: 255 }),
  dateRangeStart: timestamp('date_range_start', { withTimezone: true }),
  dateRangeEnd: timestamp('date_range_end', { withTimezone: true }),
  successfulSessions: integer('successful_sessions').notNull().default(0),
  failedSessions: integer('failed_sessions').notNull().default(0),
  failures: jsonb('failures').$type<Array<Record<string, unknown>>>(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  raw: jsonb('raw').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('email_tls_reports_report_unique').on(table.stalwartReportId),
  index('email_tls_reports_tenant_idx').on(table.tenantId, table.receivedAt),
  index('email_tls_reports_domain_idx').on(table.policyDomain, table.receivedAt),
  index('email_tls_reports_received_idx').on(table.receivedAt),
]);

export const emailDmarcSources = pgTable('email_dmarc_sources', {
  id: varchar('id', { length: 36 }).primaryKey(),
  reportId: varchar('report_id', { length: 36 })
    .notNull()
    .references(() => emailDmarcReports.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .references(() => tenants.id, { onDelete: 'set null' }),
  policyDomain: varchar('policy_domain', { length: 255 }),
  sourceIp: varchar('source_ip', { length: 64 }),
  messageCount: integer('message_count').notNull().default(0),
  evaluatedDkim: varchar('evaluated_dkim', { length: 16 }),
  evaluatedSpf: varchar('evaluated_spf', { length: 16 }),
  disposition: varchar('disposition', { length: 32 }),
  headerFrom: varchar('header_from', { length: 255 }),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('email_dmarc_sources_report_idx').on(table.reportId),
  index('email_dmarc_sources_domain_idx').on(table.policyDomain, table.receivedAt),
  index('email_dmarc_sources_tenant_idx').on(table.tenantId, table.receivedAt),
]);

// R4/R6 PR 4 (mig 0060): threshold-evaluator dedupe state.
export const emailQuotaEvents = pgTable('email_quota_events', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  // The sending domain that crossed (mig 0183): the limits are per domain, so
  // the dedupe is too. '' on rows from before the split.
  domain: varchar('domain', { length: 255 }).notNull().default(''),
  windowKind: varchar('window_kind', { length: 8 }).notNull(),
  threshold: integer('threshold').notNull(),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  firedAt: timestamp('fired_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.domain, table.windowKind, table.threshold, table.windowStart] }),
]);

// R6 PR 2 (mig 0058): outbound send accounting — hourly buckets per
// (tenant, sender-domain) fed by the Stalwart webhook ingest
// (modules/mail-events). Counters, not per-message rows (descoped).
// Pruned at 35 days by data-retention.
export const emailSendCounters = pgTable('email_send_counters', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  domain: varchar('domain', { length: 255 }).notNull(),
  bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
  sentCount: integer('sent_count').notNull().default(0),
  recipientCount: integer('recipient_count').notNull().default(0),
  bytesTotal: bigint('bytes_total', { mode: 'number' }).notNull().default(0),
  rateLimitedCount: integer('rate_limited_count').notNull().default(0),
  // Of rateLimitedCount, the holds by the DAILY limit — retried at 00:00 UTC.
  // The rest were held by the hourly limit, retried at the next full hour
  // (mig 0183).
  rateLimitedDailyCount: integer('rate_limited_daily_count').notNull().default(0),
  quotaRejectedCount: integer('quota_rejected_count').notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.domain, table.bucketStart] }),
  index('email_send_counters_bucket_idx').on(table.bucketStart),
]);

/**
 * Migration 0125 — per-sender outbound counters.
 *
 * `emailSendCounters` keeps (tenant, domain); the webhook knows the full
 * envelope sender and `senderDomainOf()` discarded the mailbox. Without this,
 * a sending-limit alert can name the tenant but not the account that sent —
 * which is exactly the difference between an actionable alert and noise when a
 * single mailbox is compromised.
 */
export const emailSenderCounters = pgTable('email_sender_counters', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  sender: varchar('sender', { length: 320 }).notNull(),
  bucketStart: timestamp('bucket_start', { withTimezone: true }).notNull(),
  sentCount: integer('sent_count').notNull().default(0),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.sender, table.bucketStart] }),
  index('email_sender_counters_bucket_idx').on(table.bucketStart),
]);

export const emailDomains = pgTable('email_domains', {
  id: varchar('id', { length: 36 }).primaryKey(),
  // Migration 0020 — FK + CASCADE from domains so email config is
  // removed atomically when its parent domain is deleted.
  domainId: varchar('domain_id', { length: 36 })
    .notNull()
    .references(() => domains.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  enabled: integer('enabled').notNull().default(1),
  // Phase 2c: when true, the backend creates an Ingress for
  // webmail.<domain> in the tenant namespace pointing at the shared
  // Roundcube Service via an ExternalName service (roundcube.mail).
  // Default true — every email domain gets webmail access out of the
  // box; operators or tenant_admins can toggle it off per domain.
  webmailEnabled: integer('webmail_enabled').notNull().default(1),
  // Round-4 Phase 2 — webmail provisioning lifecycle status.
  // Values: 'pending' | 'ready' | 'ready_no_tls' | 'failed'.
  // See migration 0021 for the rationale.
  webmailStatus: varchar('webmail_status', { length: 16 }).$type<WebmailStatus>().notNull().default('pending'),
  webmailStatusMessage: text('webmail_status_message'),
  webmailStatusUpdatedAt: timestamp('webmail_status_updated_at'),
  // M13: dkimSelector, dkimPrivateKeyEncrypted, dkimPublicKey removed.
  // Platform-side DKIM is retired (M12). Stalwart 0.16 manages DKIM natively.
  // Columns dropped by migration 0075.
  // NOTE: max_mailboxes + max_quota_mb were removed in migration
  // 0019. Mailbox count is now capped at the plan level via
  // hosting_plans.max_mailboxes + tenants.max_mailboxes_override.
  catchAllAddress: varchar('catch_all_address', { length: 255 }),
  mxProvisioned: integer('mx_provisioned').notNull().default(0),
  spfProvisioned: integer('spf_provisioned').notNull().default(0),
  dkimProvisioned: integer('dkim_provisioned').notNull().default(0),
  dmarcProvisioned: integer('dmarc_provisioned').notNull().default(0),
  // spam_threshold_junk / spam_threshold_reject were dropped by migration 0165:
  // the mail server never applied them (its threshold is server-wide —
  // mail-admin/spam-policy.ts). Older bundles still carry them; restores skip
  // them (RETIRED_BUNDLE_COLUMNS).
  // Stalwart 0.16: domain principal ID from Stalwart's JMAP store.
  // Null until provisioned via JMAP or backfilled by principals-sync.
  stalwartDomainId: text('stalwart_domain_id'),
  // A/B DKIM scheme (migration 0051): which of the two fixed selectors
  // ('dkim-1' / 'dkim-2') currently signs new mail. Rotation flips it;
  // enable-time normalization sets 'dkim-1'. Null = legacy domain still
  // on a Stalwart auto-created selector — the first rotation converges
  // it. See backend/src/modules/email-dkim/selectors.ts.
  dkimActiveSelector: varchar('dkim_active_selector', { length: 63 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('email_domains_domain_unique').on(table.domainId),
  index('email_domains_tenant_idx').on(table.tenantId),
  index('email_domains_stalwart_domain_idx').on(table.stalwartDomainId).where(isNotNull(table.stalwartDomainId)),
]);

// Migration 0178: the platform's encrypted copy of each DKIM key it creates
// (Stalwart masks secrets on read). Read by the tenant's "Show private key",
// after a fresh step-up, and by restore.ts to put a key Stalwart lost back.
// 0180: `id`, derived from (email_domain_id, selector) — key-store.ts
// dkimKeyRowId — so a tenant bundle restores it by id. See email-dkim/key-store.ts.
export const emailDkimPrivateKeys = pgTable('email_dkim_private_keys', {
  id: varchar('id', { length: 36 }).primaryKey(),
  emailDomainId: varchar('email_domain_id', { length: 36 })
    .notNull()
    .references(() => emailDomains.id, { onDelete: 'cascade' }),
  selector: varchar('selector', { length: 63 }).notNull(),
  privateKeyEncrypted: text('private_key_encrypted').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('email_dkim_private_keys_domain_selector_key').on(table.emailDomainId, table.selector),
]);

export const mailboxes = pgTable('mailboxes', {
  id: varchar('id', { length: 36 }).primaryKey(),
  // Migration 0020 — CASCADE from email_domains and tenant so
  // mailboxes disappear atomically with their parent.
  emailDomainId: varchar('email_domain_id', { length: 36 })
    .notNull()
    .references(() => emailDomains.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  localPart: varchar('local_part', { length: 64 }).notNull(),
  fullAddress: varchar('full_address', { length: 255 }).notNull(),
  // Nullable since migration 0052 (Login Passwords / ADR-049): new
  // mailboxes mint a hidden random primary in Stalwart and store nothing
  // here. Existing rows keep their legacy hash.
  passwordHash: varchar('password_hash', { length: 255 }),
  displayName: varchar('display_name', { length: 255 }),
  quotaMb: integer('quota_mb').notNull().default(1024),
  usedMb: integer('used_mb').notNull().default(0),
  status: mailboxStatusEnum().notNull().default('active'),
  mailboxType: mailboxTypeEnum().notNull().default('mailbox'),
  // Migration 0123 — platform plumbing (`dmarc@`, `postmaster@` created by
  // the report-intake reconciler), not tenant mail. Excluded from the plan
  // mailbox-count cap: these are created BY the platform, so counting them
  // both charged the tenant for capacity they never asked for and made the
  // reconciler collide with the cap on every 5-minute tick.
  platformManaged: boolean('platform_managed').notNull().default(false),
  // Migration 0127 — when this platform intake mailbox was last emptied.
  // Drives the 30-day age-based reap; the 40 MB size trigger is the safety
  // net, and never fires in practice because report-analysis intercepts
  // before storage.
  lastReapedAt: timestamp('last_reaped_at', { withTimezone: true }),
  // Forwarding targets (Sieve `redirect` in Stalwart). NULL/[] = off.
  // `mailbox` type keeps a local copy (`redirect :copy`); `send_only`
  // forwards without storing. The platform DB is authoritative; the
  // boot-time mail-rules reconcile re-pushes the script to Stalwart.
  forwardingAddresses: jsonb('forwarding_addresses').$type<string[]>(),
  autoReply: integer('auto_reply').notNull().default(0),
  autoReplySubject: varchar('auto_reply_subject', { length: 255 }),
  autoReplyBody: text('auto_reply_body'),
  // Stalwart 0.16: principal ID from Stalwart's JMAP store.
  // Null until the principals-sync reconciler backfills it (or until the
  // mailbox is first provisioned via JMAP). Used for in-place password
  // changes and deletes without a full principal list scan.
  stalwartPrincipalId: text('stalwart_principal_id'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('mailboxes_address_unique').on(table.fullAddress),
  index('mailboxes_tenant_idx').on(table.tenantId),
  index('mailboxes_domain_idx').on(table.emailDomainId),
  index('mailboxes_stalwart_principal_idx').on(table.stalwartPrincipalId).where(isNotNull(table.stalwartPrincipalId)),
]);

export const mailboxAccess = pgTable('mailbox_access', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull(),
  // Migration 0020 review round-3: cascade from mailboxes so access
  // rows disappear when a mailbox is removed via the domain delete
  // cascade chain.
  mailboxId: varchar('mailbox_id', { length: 36 })
    .notNull()
    .references(() => mailboxes.id, { onDelete: 'cascade' }),
  accessLevel: accessLevelEnum().notNull().default('full'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  uniqueIndex('mailbox_access_unique').on(table.userId, table.mailboxId),
  index('mailbox_access_user_idx').on(table.userId),
  index('mailbox_access_mailbox_idx').on(table.mailboxId),
]);

export const emailAliases = pgTable('email_aliases', {
  id: varchar('id', { length: 36 }).primaryKey(),
  // Migration 0020 — CASCADE from email_domains and tenants.
  emailDomainId: varchar('email_domain_id', { length: 36 })
    .notNull()
    .references(() => emailDomains.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  sourceAddress: varchar('source_address', { length: 255 }).notNull(),
  destinationAddresses: jsonb('destination_addresses').$type<string[]>().notNull(),
  enabled: integer('enabled').notNull().default(1),
  // Stalwart MailingList id backing this alias (0086). NULL until
  // provisioned; disabled aliases have their list destroyed (id kept
  // null). Platform DB authoritative; boot reconcile converges.
  stalwartListId: text('stalwart_list_id'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('email_aliases_source_unique').on(table.sourceAddress),
  index('email_aliases_tenant_idx').on(table.tenantId),
  index('email_aliases_domain_idx').on(table.emailDomainId),
]);

// Per-mailbox aliases (migration 0088) — alternate receive+send-as
// addresses attached to an existing mailbox, distinct from
// `email_aliases` (mailbox-less forwarding via Stalwart MailingLists).
// The rows for a mailbox are pushed to Stalwart as the account's WHOLE
// `aliases` map, and the send-as JMAP Identity is resolved by address —
// no per-row Stalwart id to go stale. Platform DB is authoritative; the
// boot reconcile converges.
export const mailboxAliases = pgTable('mailbox_aliases', {
  id: varchar('id', { length: 36 }).primaryKey(),
  mailboxId: varchar('mailbox_id', { length: 36 })
    .notNull()
    .references(() => mailboxes.id, { onDelete: 'cascade' }),
  emailDomainId: varchar('email_domain_id', { length: 36 })
    .notNull()
    .references(() => emailDomains.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  localPart: varchar('local_part', { length: 64 }).notNull(),
  fullAddress: varchar('full_address', { length: 255 }).notNull(),
  enabled: integer('enabled').notNull().default(1),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('mailbox_aliases_full_address_uniq').on(table.fullAddress),
  index('mailbox_aliases_mailbox_id_idx').on(table.mailboxId),
  index('mailbox_aliases_tenant_id_idx').on(table.tenantId),
]);

// Phase 2b shipped a per-tenant custom webmail_domains table + CRUD. Phase
// 2c reverted it in favour of a derived convention: every enabled email
// domain gets webmail.<domain> automatically. See migration 0006.

// Phase 3 T1.1 (B.2): DKIM key rotation with grace period.
// Status lifecycle: pending → active → retired → (deleted)
// Phase 3 T5.3 — per-mailbox quota threshold tracking. One row
// per (mailbox, threshold) so notifications fire exactly once per
// crossing rather than every reconciler cycle.
export const mailboxQuotaEvents = pgTable('mailbox_quota_events', {
  mailboxId: varchar('mailbox_id', { length: 36 })
    .notNull()
    .references(() => mailboxes.id, { onDelete: 'cascade' }),
  threshold: integer('threshold').notNull(),
  firstSeenAt: timestamp('first_seen_at').notNull().defaultNow(),
  clearedAt: timestamp('cleared_at'),
  notificationId: varchar('notification_id', { length: 36 }),
}, (table) => [
  uniqueIndex('mailbox_quota_events_unique').on(table.mailboxId, table.threshold),
  index('mailbox_quota_events_open_idx').on(table.mailboxId),
]);

// Phase 3 T2.1 — IMAPSync job runner. Tracks one-shot Kubernetes
// Jobs that migrate mail from an external IMAP server into a
// platform mailbox. Source password encrypted at rest with the
// OIDC encryption key; destination uses Stalwart `master` SSO so
// no mailbox cleartext password is required.
export const imapSyncJobs = pgTable('imap_sync_jobs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  mailboxId: varchar('mailbox_id', { length: 36 })
    .notNull()
    .references(() => mailboxes.id, { onDelete: 'cascade' }),
  sourceHost: varchar('source_host', { length: 255 }).notNull(),
  sourcePort: integer('source_port').notNull().default(993),
  sourceUsername: varchar('source_username', { length: 255 }).notNull(),
  sourcePasswordEncrypted: text('source_password_encrypted').notNull(),
  sourceSsl: integer('source_ssl').notNull().default(1),
  options: jsonb('options').notNull().default({}),
  status: varchar('status', { length: 16 }).$type<ImapSyncJobStatus>().notNull().default('pending'),
  k8sJobName: varchar('k8s_job_name', { length: 253 }),
  k8sNamespace: varchar('k8s_namespace', { length: 63 }).notNull().default('mail'),
  logTail: text('log_tail'),
  errorMessage: text('error_message'),
  // Round-4 Phase 3: progress tracking columns. Updated by the
  // reconciler on every tick while the job is running. See
  // migration 0022 + parseImapsyncProgress.
  messagesTotal: integer('messages_total'),
  messagesTransferred: integer('messages_transferred'),
  currentFolder: varchar('current_folder', { length: 255 }),
  lastProgressAt: timestamp('last_progress_at'),
  // One-line outcome rendered in the tenant panel when the job finishes,
  // parsed from imapsync's final `++++ Statistics` block. The progress
  // fields above come from `+ Copying msg N/M` lines and are meaningless
  // once the run ends — a run that transferred nothing never emits one at
  // all, which is why a finished job used to show no outcome whatsoever.
  summary: text('summary'),
  // IMAP Phase 3: pod-level observability. The reconciler polls
  // the pod (not just the Job) and writes its phase + a short
  // human-readable reason so the UI can distinguish a truly
  // running sync from one whose pod is stuck Pending (e.g.
  // FailedScheduling, ImagePullBackOff). These are NULL until
  // the reconciler has seen the pod at least once.
  podPhase: varchar('pod_phase', { length: 32 }),
  podMessage: text('pod_message'),
  startedAt: timestamp('started_at'),
  finishedAt: timestamp('finished_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('imap_sync_jobs_tenant_idx').on(table.tenantId),
  index('imap_sync_jobs_mailbox_idx').on(table.mailboxId),
]);

// DEPRECATED — the mail-submit (PHP sendmail-compat) feature was
// removed (obsolete + never production-tested). No code writes this table any
// more; tenant apps configure an external SMTP relay (or mail.<apex> with
// manual credentials) directly. The table + its tenant-bundles backup component
// are kept (non-destructive) so restoring an older bundle does not error; a
// follow-up migration can drop it.
//
// Phase 3 T5.1 — per-tenant SMTP submission credentials used by
// sendmail-compatible wrappers in workload pods. Stored twice:
// encrypted (for writing to the customer PVC) + bcrypt hash (for
// Stalwart to verify via the directory view).
export const mailSubmitCredentials = pgTable('mail_submit_credentials', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  username: varchar('username', { length: 128 }).notNull(),
  passwordEncrypted: text('password_encrypted').notNull(),
  passwordHash: text('password_hash').notNull(),
  note: varchar('note', { length: 255 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  revokedAt: timestamp('revoked_at'),
  lastUsedAt: timestamp('last_used_at'),
}, (table) => [
  index('mail_submit_credentials_tenant_idx').on(table.tenantId),
]);

// emailDkimKeys table removed in M13 (migration 0075).
// Platform-side DKIM was retired in M12; Stalwart 0.16 manages DKIM natively.
// The physical table was renamed to email_dkim_keys_legacy (migration 0074)
// and dropped (migration 0075).

export const smtpRelayConfigs = pgTable('smtp_relay_configs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  name: varchar('name', { length: 255 }).notNull(),
  providerType: smtpProviderTypeEnum().notNull(),
  isDefault: integer('is_default').notNull().default(0),
  enabled: integer('enabled').notNull().default(1),
  smtpHost: varchar('smtp_host', { length: 255 }),
  smtpPort: integer('smtp_port').default(587),
  authUsername: varchar('auth_username', { length: 255 }),
  authPasswordEncrypted: varchar('auth_password_encrypted', { length: 500 }),
  apiKeyEncrypted: varchar('api_key_encrypted', { length: 500 }),
  region: varchar('region', { length: 50 }),
  lastTestedAt: timestamp('last_tested_at'),
  lastTestStatus: varchar('last_test_status', { length: 50 }),
  // Migration 0040 — explicit From: (notification-system Phase 1).
  // For 'stalwart-internal' this is the virtual sender, e.g.
  // notifications@<apex>. Falls back to authUsername when NULL.
  fromAddress: varchar('from_address', { length: 255 }),
  // Lets future installs add a separate tenant-mail relay without
  // notifications using it. Default 'transactional'.
  purpose: varchar('purpose', { length: 32 }).notNull().default('transactional'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// ─── Notification system (Phase 1) ───
// See migrations 0035-0041. Tables seeded by categories/seed.ts and
// templates/seed-loader.ts at boot.

export const notificationCategories = pgTable('notification_categories', {
  id: varchar('id', { length: 64 }).primaryKey(),
  displayName: varchar('display_name', { length: 255 }).notNull(),
  description: text('description'),
  audience: varchar('audience', { length: 16 }).notNull(),
  defaultSeverity: notificationSeverityEnum('default_severity').notNull().default('info'),
  // Every channel, not a subset — see migration 0099. `ntfy` shipped fully
  // built and stayed off everywhere because this default was hand-written and
  // never revisited. A unit test asserts this list equals
  // NOTIFICATION_CHANNEL_ID, so a new channel cannot be forgotten here.
  defaultChannels: text('default_channels').array().notNull().default(sql`ARRAY['in_app', 'email', 'ntfy']::text[]`),
  isMandatory: boolean('is_mandatory').notNull().default(false),
  gdprBasis: notificationGdprBasisEnum('gdpr_basis').notNull().default('legitimate_interest'),
  rateLimitWindowS: integer('rate_limit_window_s'),
  rateLimitMax: integer('rate_limit_max'),
  isActive: boolean('is_active').notNull().default(true),
  // Phase 5 (migration 0044): optional per-source provider routing.
  // NULL → dispatcher uses the default email provider; when SET, the
  // dispatcher uses ONLY that provider — disabled / missing override
  // produces a failed delivery rather than falling through to default
  // (operator intent: routing decisions are deliberate).
  emailProviderId: varchar('email_provider_id', { length: 36 })
    .references(() => notificationProviders.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  // Mirrors `WHERE is_active = TRUE` predicate in migration 0035.
  index('notification_categories_audience_idx').on(table.audience).where(sql`is_active = TRUE`),
  index('notification_categories_email_provider_idx').on(table.emailProviderId).where(sql`email_provider_id IS NOT NULL`),
]);

export const notificationTemplates = pgTable('notification_templates', {
  id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => crypto.randomUUID()),
  categoryId: varchar('category_id', { length: 64 }).notNull().references(() => notificationCategories.id, { onDelete: 'cascade' }),
  channel: channelIdEnum('channel').notNull(),
  locale: varchar('locale', { length: 8 }).notNull().default('en'),
  subjectTemplate: text('subject_template'),
  bodyTemplate: text('body_template').notNull(),
  bodyFormat: varchar('body_format', { length: 16 }).notNull(),
  variablesSchema: jsonb('variables_schema').$type<readonly { name: string; type: string; required?: boolean }[] | null>(),
  isActive: boolean('is_active').notNull().default(true),
  isSeed: boolean('is_seed').notNull().default(false),
  version: integer('version').notNull().default(1),
  editedByUserId: varchar('edited_by_user_id', { length: 36 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('notification_templates_category_idx').on(table.categoryId),
  // Mirrors UNIQUE partial index in migration 0036 — at most one
  // active template per (category, channel, locale). Critical for
  // `getActiveTemplate` correctness; without it db:generate would
  // drop the SQL-defined constraint.
  uniqueIndex('notification_templates_unique_active_idx')
    .on(table.categoryId, table.channel, table.locale)
    .where(sql`is_active = TRUE`),
]);

export const notificationTemplateVersions = pgTable('notification_template_versions', {
  id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => crypto.randomUUID()),
  templateId: varchar('template_id', { length: 36 }).notNull().references(() => notificationTemplates.id, { onDelete: 'cascade' }),
  categoryId: varchar('category_id', { length: 64 }).notNull(),
  channel: channelIdEnum('channel').notNull(),
  locale: varchar('locale', { length: 8 }).notNull(),
  subjectTemplate: text('subject_template'),
  bodyTemplate: text('body_template').notNull(),
  bodyFormat: varchar('body_format', { length: 16 }).notNull(),
  variablesSchema: jsonb('variables_schema').$type<readonly { name: string; type: string; required?: boolean }[] | null>(),
  version: integer('version').notNull(),
  editedByUserId: varchar('edited_by_user_id', { length: 36 }),
  archivedAt: timestamp('archived_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('notification_template_versions_template_idx').on(table.templateId, table.version),
]);

export const notificationDeliveries = pgTable('notification_deliveries', {
  id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => crypto.randomUUID()),
  notificationId: varchar('notification_id', { length: 36 }),
  eventId: varchar('event_id', { length: 36 }).notNull(),
  // ON DELETE SET NULL keeps the audit row (for billing + aggregate
  // reporting) but removes the link to the deleted user/tenant —
  // satisfies GDPR right-to-erasure when the higher-level erasure
  // path (eraseUserNotifications) hasn't fired yet.
  userId: varchar('user_id', { length: 36 }).references(() => users.id, { onDelete: 'set null' }),
  /**
   * Recipient for an audience with NO platform account — today, a mailbox
   * owner.
   *
   * At WRITE time exactly one of userId / recipientAddress identifies the
   * recipient (ntfy excepted — it is a topic broadcast). That is NOT a table
   * CHECK: `userId` is ON DELETE SET NULL so the audit row survives a GDPR
   * erasure, so a historical row legitimately has neither. A constraint here
   * aborts on those rows and half-applies the migration (proved on DEV:
   * 164 of 458 rows).
   */
  recipientAddress: varchar('recipient_address', { length: 320 }),
  tenantId: varchar('tenant_id', { length: 36 }).references(() => tenants.id, { onDelete: 'set null' }),
  categoryId: varchar('category_id', { length: 64 }).notNull().references(() => notificationCategories.id, { onDelete: 'restrict' }),
  channel: channelIdEnum('channel').notNull(),
  providerId: varchar('provider_id', { length: 64 }),
  recipientHash: varchar('recipient_hash', { length: 64 }),
  contentHash: varchar('content_hash', { length: 64 }).notNull(),
  templateId: varchar('template_id', { length: 36 }),
  templateVersion: integer('template_version').notNull(),
  locale: varchar('locale', { length: 8 }).notNull().default('en'),
  status: varchar('status', { length: 16 }).$type<NotificationDeliveryStatus>().notNull().default('queued'),
  attempt: integer('attempt').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(6),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
  lastError: text('last_error'),
  /**
   * Template variables that were referenced but never supplied, filled with a
   * visible placeholder so the delivery could still go out. NULL = healthy.
   * A non-empty array is a payload<->template contract defect that reached
   * production; the admin delivery log filters on it.
   */
  degradedVars: jsonb('degraded_vars').$type<string[] | null>(),
  providerMessageId: varchar('provider_message_id', { length: 255 }),
  queuedAt: timestamp('queued_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }),
  failedAt: timestamp('failed_at', { withTimezone: true }),
  // Phase 2 (migration 0042): Handlebars variables for re-render at
  // worker dequeue. Domain data only (e.g. tenantName, subscriptionPlan)
  // — no recipient PII. NULLed by a 7-day cleanup pass.
  eventVariables: jsonb('event_variables').$type<Record<string, unknown> | null>(),
  // Phase 4 follow-up (migration 0045): per-delivery idempotency key.
  // The dispatcher's dedupe check queries this column so email-only
  // categories (which never write a notifications row) participate
  // in the dedupe window.
  dedupeKey: varchar('dedupe_key', { length: 128 }),
}, (table) => [
  index('notification_deliveries_event_idx').on(table.eventId),
  // Per-user/tenant list views are newest-first; DESC matches the SQL
  // index definition in migration 0038 so the planner doesn't have to
  // reverse-scan an ASC index page.
  index('notification_deliveries_user_idx').on(table.userId, table.queuedAt.desc()),
  index('notification_deliveries_tenant_idx').on(table.tenantId, table.queuedAt.desc()),
  index('notification_deliveries_category_idx').on(table.categoryId, table.queuedAt.desc()),
  index('notification_deliveries_purge_idx').on(table.queuedAt),
  // Hot path for the Phase 2 queue worker: find the next batch of
  // queued/failed deliveries by next_attempt_at. Partial predicate
  // keeps the index small even when the table grows to millions of
  // sent rows.
  index('notification_deliveries_queue_idx')
    .on(table.status, table.nextAttemptAt)
    .where(sql`status IN ('queued', 'failed')`),
]);

export const userNotificationPreferences = pgTable('user_notification_preferences', {
  userId: varchar('user_id', { length: 36 }).notNull(),
  categoryId: varchar('category_id', { length: 64 }).notNull(),
  channel: channelIdEnum('channel').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  primaryKey({ columns: [table.userId, table.categoryId, table.channel] }),
]);

export const userNotificationSettings = pgTable('user_notification_settings', {
  userId: varchar('user_id', { length: 36 }).primaryKey(),
  quietHoursStart: varchar('quiet_hours_start', { length: 8 }),
  quietHoursEnd: varchar('quiet_hours_end', { length: 8 }),
  timezone: varchar('timezone', { length: 50 }),
  digestMode: varchar('digest_mode', { length: 16 }).notNull().default('immediate'),
  locale: varchar('locale', { length: 8 }).notNull().default('en'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

/**
 * Per-object notification mutes — "quiet about THIS one thing until Friday".
 *
 * Without this the only tool during a known incident was muting the whole
 * category, which silences every other object it covers and is almost never
 * turned back on. `mutedUntil` is NOT NULL on purpose: an indefinite mute is
 * how a category gets silenced permanently by accident.
 */
/**
 * Items waiting to go out in a periodic digest.
 *
 * `user_notification_settings.digest_mode` was a stored, displayed, API-exposed
 * preference that NOTHING read — a user could choose "daily" and keep getting
 * every email immediately. This is the queue that makes it real.
 */
export const notificationDigestItems = pgTable('notification_digest_items', {
  id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => crypto.randomUUID()),
  userId: varchar('user_id', { length: 36 }).notNull(),
  categoryId: varchar('category_id', { length: 64 }).notNull(),
  subject: varchar('subject', { length: 500 }).notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  sentAt: timestamp('sent_at', { withTimezone: true }),
}, (table) => [
  index('notification_digest_items_pending_idx').on(table.userId, table.createdAt),
]);

export const notificationObjectMutes = pgTable('notification_object_mutes', {
  id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => crypto.randomUUID()),
  /** NULL = muted across every category that names this object. */
  categoryId: varchar('category_id', { length: 64 }),
  objectKey: varchar('object_key', { length: 255 }).notNull(),
  mutedUntil: timestamp('muted_until', { withTimezone: true }).notNull(),
  reason: text('reason'),
  createdBy: varchar('created_by', { length: 36 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('notification_object_mutes_lookup_idx').on(table.objectKey, table.categoryId, table.mutedUntil),
]);

export const notificationProviders = pgTable('notification_providers', {
  id: varchar('id', { length: 36 }).primaryKey().$defaultFn(() => crypto.randomUUID()),
  name: varchar('name', { length: 255 }).notNull(),
  providerType: notificationProviderTypeEnum('provider_type').notNull(),
  scope: varchar('scope', { length: 16 }).notNull().default('platform'),
  tenantId: varchar('tenant_id', { length: 36 }).references(() => tenants.id, { onDelete: 'cascade' }),
  channel: channelIdEnum('channel').notNull().default('email'),
  isDefault: boolean('is_default').notNull().default(false),
  enabled: boolean('enabled').notNull().default(true),
  smtpHost: varchar('smtp_host', { length: 255 }),
  smtpPort: integer('smtp_port').notNull().default(587),
  smtpSecure: boolean('smtp_secure').notNull().default(false),
  authUsername: varchar('auth_username', { length: 255 }),
  authPasswordEncrypted: varchar('auth_password_encrypted', { length: 500 }),
  fromAddress: varchar('from_address', { length: 255 }).notNull(),
  fromName: varchar('from_name', { length: 255 }),
  region: varchar('region', { length: 50 }),
  // ─── ntfy channel fields (NULL for email providers) ───
  ntfyServerUrl: varchar('ntfy_server_url', { length: 500 }),
  ntfyTopic: varchar('ntfy_topic', { length: 64 }),
  ntfyAuthMethod: varchar('ntfy_auth_method', { length: 16 }),
  ntfyTokenEncrypted: varchar('ntfy_token_encrypted', { length: 500 }),
  // ─── email header / footer HTML ('' = none; migration 0145) ───
  emailHeaderHtml: text('email_header_html').notNull().default(''),
  emailFooterHtml: text('email_footer_html').notNull().default(''),
  lastTestedAt: timestamp('last_tested_at', { withTimezone: true }),
  lastTestStatus: varchar('last_test_status', { length: 32 }),
  lastTestError: text('last_test_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
  createdByUserId: varchar('created_by_user_id', { length: 36 }),
}, (table) => [
  uniqueIndex('notification_providers_default_platform_channel_idx')
    .on(table.channel)
    .where(sql`is_default = TRUE AND scope = 'platform'`),
  uniqueIndex('notification_providers_default_tenant_channel_idx')
    .on(table.tenantId, table.channel)
    .where(sql`is_default = TRUE AND scope = 'tenant'`),
  index('notification_providers_channel_idx').on(table.channel).where(sql`enabled = TRUE`),
  index('notification_providers_tenant_idx').on(table.tenantId),
]);

export const notificationRateLimitBuckets = pgTable('notification_rate_limit_buckets', {
  bucketKey: varchar('bucket_key', { length: 255 }).primaryKey(),
  count: integer('count').notNull().default(0),
  windowStart: timestamp('window_start', { withTimezone: true }).notNull(),
  windowEnd: timestamp('window_end', { withTimezone: true }).notNull(),
}, (table) => [
  index('notification_rate_limit_buckets_purge_idx').on(table.windowEnd),
]);

// ─── Deployment Upgrades ───

export const deploymentUpgrades = pgTable('deployment_upgrades', {
  id: varchar('id', { length: 36 }).primaryKey(),
  deploymentId: varchar('deployment_id', { length: 36 }).notNull(),
  fromVersion: varchar('from_version', { length: 50 }).notNull(),
  toVersion: varchar('to_version', { length: 50 }).notNull(),
  status: upgradeStatusEnum().notNull().default('pending'),
  triggeredBy: varchar('triggered_by', { length: 36 }).notNull(),
  triggerType: triggerTypeEnum().notNull().default('manual'),
  backupId: varchar('backup_id', { length: 36 }),
  progressPct: integer('progress_pct').notNull().default(0),
  statusMessage: text('status_message'),
  errorMessage: text('error_message'),
  helmValues: jsonb('helm_values').$type<Record<string, unknown> | null>(),
  rollbackHelmValues: jsonb('rollback_helm_values').$type<Record<string, unknown> | null>(),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => [
  index('idx_deploy_upgrades_deployment').on(table.deploymentId, table.status),
  index('idx_deploy_upgrades_status').on(table.status, table.createdAt),
]);

// ─── Catalog Entry Versions ───

export const catalogEntryVersions = pgTable('catalog_entry_versions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  catalogEntryId: varchar('catalog_entry_id', { length: 36 }).notNull(),
  version: varchar('version', { length: 50 }).notNull(),
  isDefault: integer('is_default').notNull().default(0),
  eolDate: varchar('eol_date', { length: 10 }),
  components: jsonb('components').$type<readonly { name: string; image: string }[] | null>(),
  upgradeFrom: jsonb('upgrade_from').$type<string[] | null>(),
  breakingChanges: text('breaking_changes'),
  envChanges: jsonb('env_changes').$type<readonly { key: string; action: string; oldKey?: string; default?: unknown }[] | null>(),
  migrationNotes: text('migration_notes'),
  minResources: jsonb('min_resources').$type<{ cpu?: string; memory?: string; storage?: string } | null>(),
  // Version-specific volume overrides (replaces entry-level volumes when present)
  volumes: jsonb('volumes').$type<readonly { local_path: string; container_path: string; description?: string }[] | null>(),
  // Version-specific env var overrides (merged on top of entry-level env_vars, version-level wins on fixed conflicts)
  envVars: jsonb('env_vars').$type<{ fixed?: Record<string, string>; configurable?: string[] } | null>(),
  status: catalogVersionStatusEnum().notNull().default('available'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('uk_catalog_entry_version').on(table.catalogEntryId, table.version),
  index('idx_catalog_versions_entry').on(table.catalogEntryId),
  index('idx_catalog_versions_status').on(table.catalogEntryId, table.status),
]);

// ─── SSL Certificates ───

export const sslCertificates = pgTable('ssl_certificates', {
  id: varchar('id', { length: 36 }).primaryKey(),
  domainId: varchar('domain_id', { length: 36 }).notNull()
    // ON DELETE CASCADE since migration 0174: the row describes the domain, and
    // nothing else ever deleted it, so a deleted domain left it behind.
    .references(() => domains.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  certificate: text('certificate').notNull(),
  privateKeyEncrypted: text('private_key_encrypted').notNull(),
  caBundle: text('ca_bundle'),
  issuer: varchar('issuer', { length: 500 }),
  subject: varchar('subject', { length: 500 }),
  // Migration 0171 — the current certificate's notBefore. With expiresAt it
  // gives the lifetime that certificates/renewal-policy.ts measures against.
  notBefore: timestamp('not_before'),
  expiresAt: timestamp('expires_at'),
  // ── Issuance state (0082) ──
  // Presence of a TLS Secret used to be the ONLY signal, so a
  // permanently failed order was indistinguishable from one still in
  // flight and nothing ever reported it. These carry what cert-manager
  // actually says.
  /** issued | issuing | failed | unknown */
  status: varchar('status', { length: 20 }).notNull().default('unknown'),
  /** dns01 | http01 | ca — how the last order was validated. */
  challengeType: varchar('challenge_type', { length: 10 }),
  /** ClusterIssuer that signed (or is trying to sign) it. */
  issuerName: varchar('issuer_name', { length: 255 }),
  isWildcard: integer('is_wildcard').notNull().default(0),
  /** 1 while per-hostname HTTP-01 certs stand in for a failing wildcard. */
  fallbackActive: integer('fallback_active').notNull().default(0),
  lastError: text('last_error'),
  lastErrorAt: timestamp('last_error_at'),
  lastIssuedAt: timestamp('last_issued_at'),
  /** Anchors the reissue cooldown that protects the ACME rate limit. */
  lastReissueAt: timestamp('last_reissue_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('ssl_certs_domain_unique').on(table.domainId),
  index('ssl_certs_tenant_idx').on(table.tenantId),
  index('ssl_certs_status_idx').on(table.status),
]);

// ─── Certificate download tokens (migration 0098) ───────────────────────────
//
// Scoped credentials for `GET /api/v1/certs/:domain/download`, so an external
// web server or deploy pipeline can pick up a renewed certificate on its own.
// Let's Encrypt renews every 90 days; without this the customer has to notice
// and re-copy the files by hand.
//
// Deliberately NOT a JWT and deliberately not tied to a user session:
//
//   * It must keep working when the platform is configured for OIDC. A token
//     is an opaque random string checked against this table, so the download
//     route never touches the JWT/OIDC path at all — an SSO-only deployment
//     can still automate certificate pickup.
//   * It must be revocable instantly. A stateless JWT cannot be; a row can.
//   * It is bound to ONE domain. A leaked token exposes that domain's
//     certificate and nothing else — no panel access, no other domain.
//
// Only the sha256 of the token is stored, like refresh_tokens: a database
// leak does not yield usable credentials. The plaintext is shown once at
// creation and is unrecoverable afterwards.
export const certDownloadTokens = pgTable('cert_download_tokens', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  /** Bound to exactly one domain — the token cannot be used for any other. */
  domainId: varchar('domain_id', { length: 36 }).notNull()
    // ON DELETE CASCADE since migration 0174: the row describes the domain, and
    // nothing else ever deleted it, so a deleted domain left it behind.
    .references(() => domains.id, { onDelete: 'cascade' }),
  /** Operator-chosen label, e.g. "staging-server" or "deploy-pipeline". */
  name: varchar('name', { length: 100 }).notNull(),
  /** sha256 of the plaintext token. The plaintext is never stored. */
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  /**
   * Links are temporary (15 minutes to 24 hours, migration 0179). NULL only on
   * a row minted by old code mid-rollout: refused, and reaped.
   */
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  /** Bumped on every successful download so a stale token is identifiable. */
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  // No revoked_at: revocation hard-deletes the row. The durable record that a
  // token existed and was revoked is the `cert_download_token` audit entry.
  createdBy: varchar('created_by', { length: 36 }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  // The download route's only lookup is by hash — unique so a collision is a
  // constraint error rather than an ambiguous multi-row match.
  uniqueIndex('cert_download_tokens_hash_unique').on(table.tokenHash),
  index('cert_download_tokens_domain_idx').on(table.domainId),
  index('cert_download_tokens_tenant_idx').on(table.tenantId),
  // The reaper's lookup (migration 0179).
  index('cert_download_tokens_expires_idx').on(table.expiresAt),
]);

export type CertDownloadToken = typeof certDownloadTokens.$inferSelect;
export type NewCertDownloadToken = typeof certDownloadTokens.$inferInsert;

// ─── Platform Settings ───

export const platformSettings = pgTable('platform_settings', {
  key: varchar('setting_key', { length: 100 }).primaryKey(),
  value: text('setting_value').notNull(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// M13: platform-level storage replication policy. Controls the Longhorn
// replica count for the platform's own StatefulSets (postgres,
// stalwart-mail) — distinct from tenant_storage_tier (M7) which only
// touches tenant PVCs. Single-row table (id='singleton'). Reconciler
// patches longhorn.io Volume CRs' .spec.numberOfReplicas to match.
export const platformStorageTierEnum = pgEnum('platform_storage_tier', ['local', 'ha']);
export const platformStoragePolicy = pgTable('platform_storage_policy', {
  id: varchar('id', { length: 16 }).primaryKey().default('singleton'),
  systemTier: platformStorageTierEnum('system_tier').notNull().default('local'),
  pinnedByAdmin: boolean('pinned_by_admin').notNull().default(false),
  lastAppliedAt: timestamp('last_applied_at', { withTimezone: true }),
  lastAppliedBy: varchar('last_applied_by', { length: 36 }),
  haRecommendationNotifiedAt: timestamp('ha_recommendation_notified_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});

// Persistent run tracking for Apply HA / Apply Local. Each row tracks
// one PATCH /admin/platform-storage-policy invocation. See migration
// 0078 + ApplyHaProgressModal in the admin panel for the full design.
export const platformStorageApplyRuns = pgTable('platform_storage_apply_runs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  tier: varchar('tier', { length: 8 }).$type<ApplyRunContract['tier']>().notNull(),
  actorUserId: varchar('actor_user_id', { length: 36 }),
  status: varchar('status', { length: 32 }).$type<ApplyRunContract['status']>().notNull().default('running'),
  patchOutcomeJson: jsonb('patch_outcome_json'),
  convergenceJson: jsonb('convergence_json').$type<ApplyRunContract['convergence']>(),
});
export type PlatformStorageApplyRun = typeof platformStorageApplyRuns.$inferSelect;

// ─── System Backup runs (Phase 1: secrets bundle export) ────────────────────
//
// One row per "Export bundle" click. The age-encrypted payload is
// stored inline (small — typically <100 KiB) and scrubbed after a
// successful download or once the signed-URL TTL elapses. Audit
// metadata (operator id, ip, ua, sha256, manifest) survives.
//
// See migration 0081_system_backup_runs.sql + modules/system-backup/.
export const systemBackupRuns = pgTable('system_backup_runs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  kind: varchar('kind', { length: 32 }).notNull(),
  status: varchar('status', { length: 32 }).notNull().default('pending'),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  sizeBytes: bigint('size_bytes', { mode: 'number' }),
  sha256: varchar('sha256', { length: 64 }),
  errorEnvelope: jsonb('error_envelope'),
  operatorUserId: varchar('operator_user_id', { length: 36 }),
  operatorIp: varchar('operator_ip', { length: 45 }),
  operatorUserAgent: varchar('operator_user_agent', { length: 500 }),
  manifest: jsonb('manifest'),
  payload: bytea('payload'),
  // Phase 2 — pg_dump support (migration 0083). NULL for kind='secrets'.
  sourceNamespace: varchar('source_namespace', { length: 63 }),
  sourceCluster: varchar('source_cluster', { length: 63 }),
  sourceDatabase: varchar('source_database', { length: 63 }),
  targetConfigId: varchar('target_config_id', { length: 36 }),
  bundleId: varchar('bundle_id', { length: 64 }),
  artifactName: varchar('artifact_name', { length: 255 }),
  jobName: varchar('job_name', { length: 63 }),
  downloadTokenHash: varchar('download_token_hash', { length: 64 }),
  // The unhashed token is persisted alongside the payload (and wiped
  // in the same atomic UPDATE on first download) so any of the 3
  // platform-api replicas can hand it to the UI on GET /runs/:id. An
  // in-process Map would route 2 of 3 polls to the wrong replica and
  // surface downloadUrl=null. See migration 0082.
  downloadTokenRaw: varchar('download_token_raw', { length: 256 }),
  downloadUrlExpiresAt: timestamp('download_url_expires_at', { withTimezone: true }),
  downloadedAt: timestamp('downloaded_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
});
export type SystemBackupRun = typeof systemBackupRuns.$inferSelect;

// ─── System Backup Phase 4 — WAL archive runtime state ──────────────────────
// One row per (cluster_namespace, cluster_name) when WAL streaming is ON.
// Removed by the disable route. See migration 0085.
export const systemWalArchiveState = pgTable('system_wal_archive_state', {
  clusterNamespace: varchar('cluster_namespace', { length: 63 }).notNull(),
  clusterName:      varchar('cluster_name',      { length: 63 }).notNull(),
  targetConfigId:   varchar('target_config_id',  { length: 36 }).notNull(),
  retentionDays:    integer('retention_days').notNull().default(30),
  destinationPath:  varchar('destination_path',  { length: 1024 }).notNull(),
  enabledAt:        timestamp('enabled_at', { withTimezone: true }).notNull().defaultNow(),
  operatorUserId:   varchar('operator_user_id', { length: 36 }),
  // Phase 4b: operator-chosen overrides. Null = use defaults.
  archiveTimeout:   varchar('archive_timeout', { length: 16 }),
  baseBackupSchedule:       varchar('base_backup_schedule', { length: 64 }),
  baseBackupRetentionDays:  integer('base_backup_retention_days'),
}, (table) => [
  primaryKey({ columns: [table.clusterNamespace, table.clusterName] }),
  index('system_wal_archive_state_target_idx').on(table.targetConfigId),
]);
export type SystemWalArchiveState = typeof systemWalArchiveState.$inferSelect;

// system_pg_dump_schedules table removed (migration 0026).
// pg_dump scheduling was a duplicate pathway alongside barman-cloud's
// ScheduledBackup CRs. pg_dump is now super_admin-only on-demand via
// POST /api/v1/system-backup/pg-dump for cross-PG-major-version
// migrations only.

// ─── DR-bundle Phase 1 — drill execution history (migration 0012) ───────────
// One row per DR drill execution. CI posts via the webhook route in
// system-backup/dr-drill-runs.ts; the admin UI reads the most recent 12.
export const drDrillRuns = pgTable('dr_drill_runs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  status: varchar('status', { length: 16 }).notNull(),
  trigger: varchar('trigger', { length: 32 }).notNull(),
  sourceBundleSha256: varchar('source_bundle_sha256', { length: 64 }),
  secretsRestoredCount: integer('secrets_restored_count'),
  bundleSizeBytes: bigint('bundle_size_bytes', { mode: 'number' }),
  durationSeconds: integer('duration_seconds'),
  failureReason: varchar('failure_reason', { length: 500 }),
  report: jsonb('report'),
  runner: varchar('runner', { length: 200 }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('dr_drill_runs_started_at_idx').on(table.startedAt),
  index('dr_drill_runs_status_idx').on(table.status),
]);
export type DrDrillRunRow = typeof drDrillRuns.$inferSelect;

// ─── Ingress access control (OIDC + claim rules) ────────────────────────────

export interface IngressClaimRule {
  readonly claim: string;
  readonly operator:
    | 'equals'
    | 'not_equals'
    | 'contains'
    | 'not_contains'
    | 'in'
    | 'not_in'
    | 'exists'
    | 'regex';
  readonly value?: string | string[];
}

/**
 * Per-tenant reusable OIDC provider configuration. One row per
 * (tenantId, IdP-OAuth-app); referenced by zero or more
 * ingress_auth_configs via provider_id. ON DELETE RESTRICT ensures
 * a provider in active use cannot be removed silently — the routes
 * layer translates the FK violation into a 409 with the consumer
 * count so the operator can decide.
 */
export const tenantOidcProviders = pgTable('tenant_oidc_providers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 120 }).notNull(),
  issuerUrl: varchar('issuer_url', { length: 500 }).notNull(),
  oauthClientId: varchar('oauth_client_id', { length: 255 }).notNull(),
  oauthClientSecretEncrypted: text('oauth_client_secret_encrypted').notNull(),
  usePkce: boolean('use_pkce').notNull().default(true),
  defaultScopes: varchar('default_scopes', { length: 500 }).notNull().default('openid profile email'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

export type TenantOidcProvider = typeof tenantOidcProviders.$inferSelect;
export type NewTenantOidcProvider = typeof tenantOidcProviders.$inferInsert;

export const ingressAuthConfigs = pgTable('ingress_auth_configs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  ingressRouteId: varchar('ingress_route_id', { length: 36 })
    .notNull()
    .unique()
    .references(() => ingressRoutes.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(false),
  // FK to the reusable provider config. NOT NULL — every config must
  // resolve to a provider before it can be enabled. Set to NOT NULL
  // by migration 0057 after backfill.
  //
  // CASCADE (was RESTRICT until migration 0049): the RESTRICT made
  // tenants with an attached auth config undeletable — the tenant
  // cascade (tenants → tenant_oidc_providers) aborted on this FK.
  // Direct provider deletion is still guarded at the API layer
  // (providers-service.ts deleteProvider → PROVIDER_IN_USE 409).
  providerId: varchar('provider_id', { length: 36 })
    .notNull()
    .references(() => tenantOidcProviders.id, { onDelete: 'cascade' }),
  // Optional fixed redirect destination after a successful login.
  // When NULL the user lands back at the URL they originally
  // requested (oauth2-proxy default behaviour). When set, every
  // login lands here — used for forwarding into an app's own
  // OIDC callback or a static post-login landing page.
  postLoginRedirectUrl: varchar('post_login_redirect_url', { length: 2048 }),
  allowedEmails: text('allowed_emails'),
  allowedEmailDomains: text('allowed_email_domains'),
  allowedGroups: text('allowed_groups'),
  claimRules: jsonb('claim_rules').$type<ReadonlyArray<IngressClaimRule>>(),
  passAuthorizationHeader: boolean('pass_authorization_header').notNull().default(false),
  passAccessToken: boolean('pass_access_token').notNull().default(false),
  passIdToken: boolean('pass_id_token').notNull().default(false),
  passUserHeaders: boolean('pass_user_headers').notNull().default(true),
  setXauthrequest: boolean('set_xauthrequest').notNull().default(true),
  cookieDomain: varchar('cookie_domain', { length: 255 }),
  cookieRefreshSeconds: integer('cookie_refresh_seconds').notNull().default(0),
  cookieExpireSeconds: integer('cookie_expire_seconds').notNull().default(86400),
  lastError: text('last_error'),
  lastReconciledAt: timestamp('last_reconciled_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

export type IngressAuthConfig = typeof ingressAuthConfigs.$inferSelect;
export type NewIngressAuthConfig = typeof ingressAuthConfigs.$inferInsert;

export const tenantOauth2ProxyState = pgTable('tenant_oauth2_proxy_state', {
  tenantId: varchar('tenant_id', { length: 36 })
    .primaryKey()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  cookieSecretEncrypted: text('cookie_secret_encrypted').notNull(),
  provisioned: boolean('provisioned').notNull().default(false),
  lastProvisionedAt: timestamp('last_provisioned_at'),
  lastError: text('last_error'),
});

export type TenantOauth2ProxyState = typeof tenantOauth2ProxyState.$inferSelect;
export type NewTenantOauth2ProxyState = typeof tenantOauth2ProxyState.$inferInsert;

// ─── Multi-mode network access foundation (Phase 1 of OpenZiti integration) ───
// See packages/api-contracts/src/{ingress-mtls,ziti-providers,zrok-providers,
// deployment-network-access}.ts for the contract docs. Migration 0058.

export const tenantZitiProviders = pgTable('tenant_ziti_providers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 120 }).notNull(),
  controllerUrl: varchar('controller_url', { length: 500 }).notNull(),
  enrollmentJwtEncrypted: text('enrollment_jwt_encrypted'),
  certExpiresAt: timestamp('cert_expires_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => ({
  tenantIdx: index('tenant_ziti_providers_tenant_idx').on(table.tenantId),
}));

export type TenantZitiProvider = typeof tenantZitiProviders.$inferSelect;
export type NewTenantZitiProvider = typeof tenantZitiProviders.$inferInsert;

export const tenantZrokAccounts = pgTable('tenant_zrok_accounts', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 120 }).notNull(),
  controllerUrl: varchar('controller_url', { length: 500 }).notNull(),
  accountEmail: varchar('account_email', { length: 255 }).notNull(),
  accountTokenEncrypted: text('account_token_encrypted').notNull(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => ({
  tenantIdx: index('tenant_zrok_accounts_tenant_idx').on(table.tenantId),
}));

export type TenantZrokAccount = typeof tenantZrokAccounts.$inferSelect;
export type NewTenantZrokAccount = typeof tenantZrokAccounts.$inferInsert;

export const tenantMtlsProviders = pgTable('tenant_mtls_providers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 120 }).notNull(),
  caCertPemEncrypted: text('ca_cert_pem_encrypted').notNull(),
  caKeyPemEncrypted: text('ca_key_pem_encrypted'),
  caCertFingerprint: varchar('ca_cert_fingerprint', { length: 64 }).notNull(),
  caCertSubject: varchar('ca_cert_subject', { length: 500 }).notNull(),
  caCertExpiresAt: timestamp('ca_cert_expires_at').notNull(),
  canIssue: boolean('can_issue').notNull().default(false),
  // CRL state (added in 0097). crlNumber is the X.509 CRL Number
  // extension — monotonically increasing per CRL generation. crlPem
  // is the cached CRL body, regenerated lazily on first read after a
  // revocation. crlLastGeneratedAt is the wall-clock for the cache.
  crlNumber: bigint('crl_number', { mode: 'number' }).notNull().default(0),
  crlPem: text('crl_pem'),
  crlLastGeneratedAt: timestamp('crl_last_generated_at'),
  nextSerialSeq: bigint('next_serial_seq', { mode: 'number' }).notNull().default(1),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => ({
  tenantIdx: index('tenant_mtls_providers_tenant_idx').on(table.tenantId),
}));

export type TenantMtlsProvider = typeof tenantMtlsProviders.$inferSelect;
export type NewTenantMtlsProvider = typeof tenantMtlsProviders.$inferInsert;

export const tenantCertificates = pgTable('tenant_certificates', {
  id: varchar('id', { length: 36 }).primaryKey(),
  providerId: varchar('provider_id', { length: 36 })
    .notNull()
    .references(() => tenantMtlsProviders.id, { onDelete: 'cascade' }),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  serialHex: varchar('serial_hex', { length: 64 }).notNull(),
  certPemEncrypted: text('cert_pem_encrypted').notNull(),
  certFingerprintSha256: varchar('cert_fingerprint_sha256', { length: 64 }).notNull(),
  subjectCn: varchar('subject_cn', { length: 255 }).notNull(),
  subjectFull: varchar('subject_full', { length: 500 }).notNull(),
  issuedAt: timestamp('issued_at').notNull().defaultNow(),
  expiresAt: timestamp('expires_at').notNull(),
  revokedAt: timestamp('revoked_at'),
  revocationReason: varchar('revocation_reason', { length: 64 }),
  revokedByUserId: varchar('revoked_by_user_id', { length: 36 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
}, (table) => ({
  providerSerialUnique: uniqueIndex('tenant_certificates_provider_serial_unique')
    .on(table.providerId, table.serialHex),
  providerIdx: index('tenant_certificates_provider_idx').on(table.providerId),
  tenantIdx: index('tenant_certificates_tenant_idx').on(table.tenantId),
  expiresIdx: index('tenant_certificates_expires_idx').on(table.expiresAt),
}));

export type TenantCertificate = typeof tenantCertificates.$inferSelect;
export type NewTenantCertificate = typeof tenantCertificates.$inferInsert;

export const ingressMtlsConfigs = pgTable('ingress_mtls_configs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  ingressRouteId: varchar('ingress_route_id', { length: 36 })
    .notNull()
    .unique()
    .references(() => ingressRoutes.id, { onDelete: 'cascade' }),
  enabled: boolean('enabled').notNull().default(false),
  providerId: varchar('provider_id', { length: 36 })
    .references(() => tenantMtlsProviders.id, { onDelete: 'restrict' }),
  caCertPemEncrypted: text('ca_cert_pem_encrypted'),
  caCertFingerprint: varchar('ca_cert_fingerprint', { length: 64 }),
  caCertSubject: varchar('ca_cert_subject', { length: 500 }),
  caCertExpiresAt: timestamp('ca_cert_expires_at'),
  verifyMode: varchar('verify_mode', { length: 32 }).notNull().default('on'),
  subjectRegex: varchar('subject_regex', { length: 500 }),
  passCertToUpstream: boolean('pass_cert_to_upstream').notNull().default(false),
  passDnToUpstream: boolean('pass_dn_to_upstream').notNull().default(true),
  lastError: text('last_error'),
  lastReconciledAt: timestamp('last_reconciled_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

export type IngressMtlsConfig = typeof ingressMtlsConfigs.$inferSelect;
export type NewIngressMtlsConfig = typeof ingressMtlsConfigs.$inferInsert;

export const deploymentNetworkAccessConfigs = pgTable('deployment_network_access_configs', {
  deploymentId: varchar('deployment_id', { length: 36 })
    .primaryKey()
    .references(() => deployments.id, { onDelete: 'cascade' }),
  mode: varchar('mode', { length: 32 }).notNull().default('public'),
  zitiProviderId: varchar('ziti_provider_id', { length: 36 })
    .references(() => tenantZitiProviders.id, { onDelete: 'restrict' }),
  zitiServiceName: varchar('ziti_service_name', { length: 255 }),
  zrokProviderId: varchar('zrok_provider_id', { length: 36 })
    .references(() => tenantZrokAccounts.id, { onDelete: 'restrict' }),
  zrokShareToken: varchar('zrok_share_token', { length: 255 }),
  passIdentityHeaders: boolean('pass_identity_headers').notNull().default(true),
  provisioned: boolean('provisioned').notNull().default(false),
  publicIngressSuppressed: boolean('public_ingress_suppressed').notNull().default(false),
  lastError: text('last_error'),
  lastReconciledAt: timestamp('last_reconciled_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => ({
  zitiIdx: index('deployment_network_access_ziti_idx').on(table.zitiProviderId),
  zrokIdx: index('deployment_network_access_zrok_idx').on(table.zrokProviderId),
}));

export type DeploymentNetworkAccessConfig = typeof deploymentNetworkAccessConfigs.$inferSelect;
export type NewDeploymentNetworkAccessConfig = typeof deploymentNetworkAccessConfigs.$inferInsert;

export const tenantMeshProxyState = pgTable('tenant_mesh_proxy_state', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  kind: varchar('kind', { length: 32 }).notNull(),
  provisioned: boolean('provisioned').notNull().default(false),
  lastProvisionedAt: timestamp('last_provisioned_at'),
  lastError: text('last_error'),
}, (table) => ({
  pk: uniqueIndex('tenant_mesh_proxy_state_pk').on(table.tenantId, table.kind),
}));

export type TenantMeshProxyState = typeof tenantMeshProxyState.$inferSelect;
export type NewTenantMeshProxyState = typeof tenantMeshProxyState.$inferInsert;

// Type exports
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Tenant = typeof tenants.$inferSelect;
export type NewTenant = typeof tenants.$inferInsert;
export type Domain = typeof domains.$inferSelect;
export type NewDomain = typeof domains.$inferInsert;
export type HostingPlan = typeof hostingPlans.$inferSelect;
export type Region = typeof regions.$inferSelect;
export type UsageMetric = typeof usageMetrics.$inferSelect;
export type CronJob = typeof cronJobs.$inferSelect;
export type NewCronJob = typeof cronJobs.$inferInsert;
export type AuditLog = typeof auditLogs.$inferSelect;
export type CatalogRepository = typeof catalogRepositories.$inferSelect;
export type NewCatalogRepository = typeof catalogRepositories.$inferInsert;
export type CatalogEntry = typeof catalogEntries.$inferSelect;
export type NewCatalogEntry = typeof catalogEntries.$inferInsert;
export type Deployment = typeof deployments.$inferSelect;
export type NewDeployment = typeof deployments.$inferInsert;
export type UserRole = typeof userRoles.$inferSelect;
export type DnsRecord = typeof dnsRecords.$inferSelect;
export type NewDnsRecord = typeof dnsRecords.$inferInsert;
export type SshKey = typeof sshKeys.$inferSelect;
export type NewSshKey = typeof sshKeys.$inferInsert;
export type BillingCycle = typeof subscriptionBillingCycles.$inferSelect;
export type ResourceQuota = typeof resourceQuotas.$inferSelect;
export type Notification = typeof notifications.$inferSelect;
export type NewNotification = typeof notifications.$inferInsert;
export type BackupConfiguration = typeof backupConfigurations.$inferSelect;
export type NewBackupConfiguration = typeof backupConfigurations.$inferInsert;
export type EmailDomain = typeof emailDomains.$inferSelect;
export type NewEmailDomain = typeof emailDomains.$inferInsert;
export type Mailbox = typeof mailboxes.$inferSelect;
export type NewMailbox = typeof mailboxes.$inferInsert;
export type MailboxAccessRow = typeof mailboxAccess.$inferSelect;
export type EmailAlias = typeof emailAliases.$inferSelect;
export type NewEmailAlias = typeof emailAliases.$inferInsert;
export type SmtpRelayConfig = typeof smtpRelayConfigs.$inferSelect;
// EmailDkimKey types removed in M13 — emailDkimKeys table dropped.
export type MailSubmitCredential = typeof mailSubmitCredentials.$inferSelect;
export type NewMailSubmitCredential = typeof mailSubmitCredentials.$inferInsert;
export type ImapSyncJob = typeof imapSyncJobs.$inferSelect;
export type NewImapSyncJob = typeof imapSyncJobs.$inferInsert;
export type MailboxQuotaEvent = typeof mailboxQuotaEvents.$inferSelect;
export type NewMailboxQuotaEvent = typeof mailboxQuotaEvents.$inferInsert;
export type CatalogEntryVersion = typeof catalogEntryVersions.$inferSelect;
export type NewCatalogEntryVersion = typeof catalogEntryVersions.$inferInsert;
export type DeploymentUpgrade = typeof deploymentUpgrades.$inferSelect;
export type NewDeploymentUpgrade = typeof deploymentUpgrades.$inferInsert;
export type PlatformSetting = typeof platformSettings.$inferSelect;
export type NewPlatformSetting = typeof platformSettings.$inferInsert;
export type SslCertificate = typeof sslCertificates.$inferSelect;
export type NewSslCertificate = typeof sslCertificates.$inferInsert;
export type ProvisioningTask = typeof provisioningTasks.$inferSelect;
export type NewProvisioningTask = typeof provisioningTasks.$inferInsert;
export type DnsProviderGroup = typeof dnsProviderGroups.$inferSelect;
export type NewDnsProviderGroup = typeof dnsProviderGroups.$inferInsert;

// ─── System Settings (single-row structured config) ───

export const systemSettings = pgTable('system_settings', {
  id: varchar('id', { length: 36 }).primaryKey(),
  platformName: varchar('platform_name', { length: 255 }).notNull().default('Hosting Platform'),
  adminPanelUrl: varchar('admin_panel_url', { length: 500 }),
  tenantPanelUrl: varchar('tenant_panel_url', { length: 500 }),
  supportEmail: varchar('support_email', { length: 255 }),
  supportUrl: varchar('support_url', { length: 500 }),
  ingressBaseDomain: varchar('ingress_base_domain', { length: 255 }),
  // R16 (migration 0066): the platform APEX / brand domain, distinct from the
  // ingress/CNAME-target role of ingress_base_domain. Platform-owned hostnames
  // (admin|tenant|webmail|mail|stalwart.<platform_domain>) + their TLS certs
  // follow this; tenant CNAME targets stay on ingress_base_domain. Seeds equal
  // to ingress_base_domain (zero behaviour change) and is mirrored to
  // platform_settings.platform_domain for KV consumers, like ingress_base_domain.
  // PR-1 = plumbing only; apex consumers repoint in PR-2.
  platformDomain: varchar('platform_domain', { length: 255 }),
  // NOTE: the canonical mail hostname is platform_settings.mail_server_hostname
  // (Admin → Email → Server). The former system_settings.mail_hostname column
  // was vestigial (backend ignored writes, nothing read it) and is retired
  // here (removed from the schema). The physical column drop is deferred to a
  // follow-up migration (expand/contract — see migration 0046's note).
  webmailUrl: varchar('webmail_url', { length: 500 }),
  apiRateLimit: integer('api_rate_limit').notNull().default(100),
  // Migration 0124 — master notification kill switch, checked by the
  // dispatcher on every event. The per-category `is_active` flag was the only
  // stop available during the storm, and reaching it meant editing
  // production rows by hand. Read UNCACHED at dispatch time so flipping it
  // takes effect on the next event rather than after a cache TTL.
  notificationsEnabled: boolean('notifications_enabled').notNull().default(true),
  // On-server tenant volume snapshots (Longhorn VolumeSnapshot, type=snap)
  // are short-term PVC recovery points — NOT off-site backups. They expire
  // after this many hours so they don't accumulate Longhorn space. Admin-
  // adjustable; the tenant panel surfaces the limit. Default 30 days for new
  // installs (migration 0196; it was 48h, which existing installs keep).
  snapshotExpiryHours: integer('snapshot_expiry_hours').notNull().default(720),
  // Off-site backup-bundle retention for a DELETED tenant (migration 0071).
  // When a tenant is deleted its bundles are RETAINED (not purged) so they
  // remain the tenant's only DR / cross-cluster-migration recovery path; the
  // retention.ts reaper then deletes them once expires_at passes. This admin-
  // adjustable value is the deletion grace window: on delete, the
  // tenant-bundles-cleanup hook floors every reap-eligible bundle's expires_at
  // to now + this many days (extend-never-shorten — a bundle already scheduled
  // to live longer keeps its later expiry; a retain-forever bundle finally
  // gets one). Default 30 days.
  deletedTenantBundleRetentionDays: integer('deleted_tenant_bundle_retention_days').notNull().default(30),
  // File-manager recycle bin (migration 0096). Deleted files move to
  // /data/.trash on the tenant's own PVC and are purged after this many days.
  // The bin has NO size cap on purpose — a size-driven auto-purge would delete
  // one person's files because someone else filled it — so this window and the
  // trash-usage readout in the panel are the whole control. Default 14 days.
  //
  // Deliberately NOT injected into the file-manager pod: ensureFileManagerRunning
  // does not drift-check env, so a pod-baked value would freeze at creation and
  // never see a change here. The backend reads it and passes it per purge call.
  fileTrashRetentionDays: integer('file_trash_retention_days').notNull().default(14),
  // R37: node-disk ceiling per tenant container (writable layer + /tmp + logs), MiB.
  tenantAppDiskLimitMb: integer('tenant_app_disk_limit_mb').notNull().default(2048),
  tenantDatabaseDiskLimitMb: integer('tenant_database_disk_limit_mb').notNull().default(8192),
  currencySymbol: varchar('currency_symbol', { length: 5 }).notNull().default('$'),
  // ISO 4217 currency code (USD, EUR, GBP, …). Drives Intl.NumberFormat
  // across both panels for any monetary amount display. The older
  // currency_symbol column above is unused at the API/UI layer; new
  // code should only read/write `currency`. Default 'USD'.
  currency: varchar('currency', { length: 3 }).notNull().default('USD'),
  timezone: varchar('timezone', { length: 50 }).notNull().default('UTC'),
  // Host-port gating (migration 0062). When OFF, the catalog deploy
  // path rejects workloads that request hostPort or carry the
  // platform.io/firewall-{tcp,udp}-ports annotations on the
  // corresponding node role. Server is OFF by default — most
  // operators won't ever want host ports on the control plane.
  // Worker is OFF by default too — opt-in keeps the attack surface
  // explicit. Toggling either flips a flag read by the catalog
  // deploy gate; existing pods are not retroactively closed.
  allowHostPortsServer: boolean('allow_host_ports_server').notNull().default(false),
  allowHostPortsWorker: boolean('allow_host_ports_worker').notNull().default(false),
  // Node-defaults (migration 0063). Applied by the cluster-side node
  // reconciler (nodes/k8s-sync.ts) when a fresh SERVER node joins
  // without an explicit `insula.host/host-tenant-workloads`
  // label. Default TRUE preserves the historical behaviour where every
  // server hosts tenant workloads. Operator-set bootstrap labels always
  // win — this only fills in the gap when bootstrap.sh ran with the
  // default flag and no explicit operator decision.
  newServerHostsTenantWorkloads: boolean('new_server_hosts_tenant_workloads').notNull().default(true),
  // ADR-036 custom-deployments toggles (migration 0099). All default
  // to permissive (enabled / on) so the feature ships usable out of
  // the box; operators tighten by flipping.
  //
  //   customDeploymentsEnabled — master kill switch. When false, the
  //     API rejects new custom deployments with 403 (existing ones
  //     keep running). Tenant UI hides the Custom Containers tab.
  //
  //   customDeploymentsAllowCompose — disable the compose editor
  //     specifically (simple-form still works). Use during a
  //     compose-parser incident.
  //
  //   customDeploymentsAllowPrivateRegistries — disable PAT submission
  //     (existing PATs keep working). Use when private-registry pulls
  //     are causing trouble.
  //
  //   customDeploymentsImagePullAudit — populate the
  //     custom_deployment_image_audit table. Default ON for forensic
  //     value; cheap to keep.
  //
  //   customDeploymentsScanOnPull — reserved for Phase 2 Trivy.
  //     Column exists in Phase 1 as a no-op so flipping it on later
  //     is a code-only change.
  //
  //   customDeploymentsWarnUnpinnedTags — UI advisory badge on
  //     `:latest` / missing tag. Default ON; operator can suppress
  //     the noise.
  customDeploymentsEnabled: boolean('custom_deployments_enabled').notNull().default(true),
  customDeploymentsAllowCompose: boolean('custom_deployments_allow_compose').notNull().default(true),
  customDeploymentsAllowPrivateRegistries: boolean('custom_deployments_allow_private_registries').notNull().default(true),
  customDeploymentsImagePullAudit: boolean('custom_deployments_image_pull_audit').notNull().default(true),
  customDeploymentsScanOnPull: boolean('custom_deployments_scan_on_pull').notNull().default(false),
  customDeploymentsWarnUnpinnedTags: boolean('custom_deployments_warn_unpinned_tags').notNull().default(true),
  // Kubelet image-GC thresholds (migration 0065). Shipped as k3s
  // --kubelet-arg flags by bootstrap.sh; surfaced in the admin panel.
  // Reconciliation to running kubelets is handled by the kubelet-gc
  // reconciler (deferred — see cluster-settings/kubelet-gc-reconciler.ts).
  imageGcHighThreshold: integer('image_gc_high_threshold').notNull().default(70),
  imageGcLowThreshold: integer('image_gc_low_threshold').notNull().default(60),
  imageGcMinTtlMinutes: integer('image_gc_min_ttl_minutes').notNull().default(60),
  // 0069: last-known cluster IP set for domain-verification cron. Stored as
  // { v4: string[], v6: string[] }. Used to suppress false regression
  // notifications when the platform's own IPs change.
  lastKnownPlatformIps: jsonb('last_known_platform_ips').$type<{ v4: string[]; v6: string[] } | null>(),
  // 0069: when true, domain verification failure notifications are also
  // dispatched via email (in addition to in-app). Default false.
  notifyDnsFailuresViaEmail: boolean('notify_dns_failures_via_email').notNull().default(false),
  // 0100: mail snapshot settings.
  // mailSnapshotSchedule: cron override for the stalwart-snapshot CronJob
  //   (null = use CronJob's own spec.schedule).
  // mailSnapshotBackupStoreId: FK to backup_configurations.id (no CASCADE).
  // mailSnapshotLastRunStats: JSON written by the upload sidecar after each
  //   successful restic run: { totalSnapshotSizeBytes, snapshotCount, runAt }.
  mailSnapshotSchedule: varchar('mail_snapshot_schedule', { length: 100 }),
  mailSnapshotBackupStoreId: varchar('mail_snapshot_backup_store_id', { length: 36 }),
  mailSnapshotLastRunStats: jsonb('mail_snapshot_last_run_stats').$type<{
    totalSnapshotSizeBytes: number;
    snapshotCount: number;
    runAt: string;
  } | null>(),
  // 0030 (A5 follow-up): per-node mail-stack-standby-replicate freshness
  // reports. Posted by the DaemonSet on every successful iteration via
  // POST /internal/mail/standby-replicate-report. Keyed by node hostname
  // (Pod's spec.nodeName via downwardAPI). UI: MailDrCard → Standby
  // section, traffic-light by age (<10m green, <30m amber, else red).
  mailStandbyReports: jsonb('mail_standby_reports').$type<
    Record<string, {
      sizeBytes: number;
      fileCount: number;
      durationSeconds: number;
      reportedAt: string;
    }>
  >(),
  // 0205: why a node's copy is not being refreshed — the copier's passes that
  // failed since its last successful report (POST
  // /internal/mail/standby-replicate-failure); that report clears the entry.
  mailStandbyFailures: jsonb('mail_standby_failures').$type<
    Record<string, {
      reason: string;
      at: string;
      since: string;
      passes: number;
    }>
  >(),
  // 0101: RocksDB DataStore tracking (Phase 1 migration).
  // mailDatastoreType: which DataStore engine is live on this cluster.
  //   'postgres' = CNPG-backed (legacy default until manually migrated).
  //   'rocksdb'  = embedded RocksDB on local-path PVC (Phase 1+).
  //   Once Phase 1 is applied on a cluster, update this to 'rocksdb'
  //   so the admin panel can reflect the correct storage type.
  // mailRocksdbNodeName: the Kubernetes node name where the
  //   mail-stack-data PVC is bound (A2.5; legacy stalwart-rocksdb-data). Set by the placement
  //   reconciler (Phase 2) when it pins the Stalwart pod to a node.
  //   Nullable — unset until placement reconciler runs.
  mailDatastoreType: varchar('mail_datastore_type', { length: 20 }).notNull().default('postgres'),
  mailRocksdbNodeName: varchar('mail_rocksdb_node_name', { length: 253 }),
  // 0103: mail placement policy (Phase 2 — primary/secondary/tertiary + DR state).
  // mailPrimaryNode/mailSecondaryNode/mailTertiaryNode: operator-configured preferred
  //   node hostnames for placement policy (Phase 2 failover scheduler uses them).
  // mailActiveNode: the node currently serving mail (may differ from primary during DR).
  // mailDrState: current DR state machine state ('healthy' | 'degraded' |
  //   'failing-over' | 'failed-over' | 'failing-back').
  // mailAutoFailoverEnabled: when true the Phase 5 scheduler can trigger failover
  //   automatically once mailFailoverThresholdSeconds have elapsed without a healthy pod.
  // mailFailoverThresholdSeconds: seconds of pod unavailability before auto-failover.
  // mailLastFailoverAt: timestamp of last failover action (manual or automatic).
  // mailPortExposureMode: default 'activeNodeOnly'. The haproxy
  //   DaemonSet (PROXY-v2) remains the production-ready HA path and is what an
  //   operator moves to once the cluster has >=2 server nodes — but it CANNOT
  //   be the bootstrap default, because it is not a legal mode on the cluster
  //   every install starts as. `allServerNodes` requires >=2 server nodes and
  //   the API refuses it below that ("Mail HA-Proxy requires 2 or more server
  //   nodes"), so a single-node install stored a mode it could never realise:
  //   no haproxy DaemonSet was ever created, and once anything moved the value
  //   to a legal one it could never be set back. Defaulting to the mode that is
  //   valid on every topology makes the stored value describe reality from the
  //   first boot; scaling to multi-node is an explicit operator action.
  // mailDatastorePvcSizeGi: requested size (Gi) for the mail-stack-data PVC (A2.5; legacy stalwart-rocksdb-data).
  mailPrimaryNode: varchar('mail_primary_node', { length: 253 }),
  mailSecondaryNode: varchar('mail_secondary_node', { length: 253 }),
  mailTertiaryNode: varchar('mail_tertiary_node', { length: 253 }),
  mailActiveNode: varchar('mail_active_node', { length: 253 }),
  mailDrState: varchar('mail_dr_state', { length: 32 }).notNull().default('healthy'),
  mailAutoFailoverEnabled: boolean('mail_auto_failover_enabled').notNull().default(false),
  mailFailoverThresholdSeconds: integer('mail_failover_threshold_seconds').notNull().default(300),
  mailLastFailoverAt: timestamp('mail_last_failover_at', { withTimezone: true }),
  mailPortExposureMode: varchar('mail_port_exposure_mode', { length: 32 }).notNull().default('activeNodeOnly'),
  mailDatastorePvcSizeGi: integer('mail_datastore_pvc_size_gi').notNull().default(20),
  // 0107: mail archive scheduler (minimum-viable fixed-interval cron).
  // mailArchiveScheduleInterval: 'off' | 'hourly' | 'daily' | 'weekly' — fires
  //   startMailArchive({ mode: 'no_downtime' }) on the in-process timer.
  // mailArchiveScheduleHourUtc: 0..23, used for daily + weekly.
  // mailArchiveScheduleWeekdayUtc: 0..6 (Sun..Sat), weekly only.
  // mailArchiveLastScheduledRunAt: when the scheduler last fired. Manual
  //   triggers do NOT update this (keeps cadence honest).
  mailArchiveScheduleInterval: varchar('mail_archive_schedule_interval', { length: 16 })
    .notNull().default('off'),
  mailArchiveScheduleHourUtc: integer('mail_archive_schedule_hour_utc').notNull().default(2),
  mailArchiveScheduleWeekdayUtc: integer('mail_archive_schedule_weekday_utc').notNull().default(0),
  mailArchiveLastScheduledRunAt: timestamp('mail_archive_last_scheduled_run_at', { withTimezone: true }),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

export type SystemSettings = typeof systemSettings.$inferSelect;

// ─── Image Reap Log (migration 0064) ────────────────────────────────────────

export const imageReapLog = pgTable('image_reap_log', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  imageName: text('image_name').notNull(),
  imageId: text('image_id'),
  nodesReclaimed: text('nodes_reclaimed').array().notNull().default([]),
  bytesReclaimed: bigint('bytes_reclaimed', { mode: 'number' }).notNull().default(0),
  triggeredBy: text('triggered_by').notNull(), // 'deployment_delete' | 'manual_purge' | 'pressure_watcher'
  triggerRef: text('trigger_ref'),
  succeeded: boolean('succeeded').notNull().default(false),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type ImageReapLog = typeof imageReapLog.$inferSelect;

/**
 * Durable queue for eager image reaps (migration 0079).
 *
 * The grace period used to live in an in-process setTimeout, so a platform-api
 * restart inside the window dropped the reap with no log row and no retry.
 * Rows here survive restarts; the scheduler claims them with
 * DELETE ... RETURNING so exactly one replica runs each reap.
 */
export const pendingImageReaps = pgTable('pending_image_reaps', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  imageName: text('image_name').notNull(),
  triggeredBy: text('triggered_by').notNull(),
  triggerRef: text('trigger_ref'),
  /** When the grace period expires and the reap may run. */
  dueAt: timestamp('due_at', { withTimezone: true }).notNull(),
  attempts: integer('attempts').notNull().default(0),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type PendingImageReap = typeof pendingImageReaps.$inferSelect;

// ─── Storage Lifecycle ──────────────────────────────────────────────────────

/**
 * A snapshot is a point-in-time compressed tarball of a tenant's PVC,
 * stored by the configured SnapshotStore (hostPath in dev, S3 in prod).
 *
 * Kinds:
 *   - manual:      admin-triggered ad-hoc snapshot (kept until admin deletes)
 *   - pre-resize:  taken automatically before a resize; 7-day retention so
 *                  operators can roll back if something bad emerges post-fact
 *   - pre-suspend: defensive snapshot before a suspend (short retention)
 *   - pre-archive: the snapshot created when a tenant is archived — retained
 *                  for the plan's archive_retention_days so restore is possible
 *   - scheduled:   periodic full backups (future work)
 */
export const storageSnapshots = pgTable('storage_snapshots', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }).notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  kind: storageSnapshotKindEnum('kind').notNull(),
  status: storageSnapshotStatusEnum('status').notNull().default('creating'),
  // Opaque identifier in the SnapshotStore (dev: hostPath, prod: s3 key)
  archivePath: varchar('archive_path', { length: 500 }).notNull(),
  // Size of the archive on disk (compressed). 0 while status='creating'.
  sizeBytes: numeric('size_bytes', { precision: 20, scale: 0 }).notNull().default('0'),
  // sha256 of the tarball contents. Filled in once the snapshot completes.
  sha256: varchar('sha256', { length: 64 }),
  // When the snapshot is eligible for cleanup. null = retain forever
  // (admin-level decision; scheduled housekeeping won't touch).
  expiresAt: timestamp('expires_at'),
  // Free-form label the admin can set (e.g. "pre-stripe-migration 2026-Q2")
  label: text('label'),
  // Last error — null on success, populated if status='failed'.
  lastError: text('last_error'),
  // Migration 0003 (snapshot-storage overhaul Phase 1):
  //  - subsystem  : which producer wrote this row. 'tenant-pvc' today;
  //                 'mail-rocksdb', 'longhorn-volume', 'system-etcd'
  //                 etc. will land as the other subsystems get unified.
  //  - backupClass : logical class for target routing. CHECK
  //                 constraint added in migration 0004 locks the value
  //                 set; kept varchar to avoid coupling to a Postgres
  //                 enum that's harder to extend. Migration 0022
  //                 renamed the SQL column from `backup_class` to
  //                 `backup_class` to match the domain language used in
  //                 RFCs / operator UI.
  subsystem: varchar('subsystem', { length: 64 }).notNull().default('tenant-pvc'),
  backupClass: varchar('backup_class', { length: 32 }).notNull().default('tenant_snapshot'),
  // Migration 0004: which backup target this snapshot lives on. NULL
  // for hostpath snapshots predating the migration; gets filled in by
  // the snapshot orchestrator (Phase 3 onwards) at row-create time
  // from the per-class resolver. Migration 0025 (B4 fix) dropped the
  // backup_configurations FK — the shim path stores a synthetic
  // sentinel `shim:<backup_class>` here for forensics, and that's not
  // a valid UUID. Drizzle's `.references()` is kept as documentation
  // intent (most rows ARE valid UUIDs), but the actual DB constraint
  // is dropped at migration time so synthetic sentinels can land.
  targetId: varchar('target_id', { length: 36 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('storage_snapshots_tenant_idx').on(table.tenantId),
  index('storage_snapshots_status_idx').on(table.status),
  index('storage_snapshots_expires_idx').on(table.expiresAt),
  index('storage_snapshots_class_idx').on(table.backupClass),
  index('storage_snapshots_subsystem_idx').on(table.subsystem),
  index('storage_snapshots_target_idx').on(table.targetId),
]);

/**
 * On-server tenant volume snapshots (ADR: Longhorn CSI VolumeSnapshot,
 * `type=snap` → in-cluster, NO off-site upload). Short-term PVC recovery
 * points the tenant creates/restores from the tenant panel — distinct from
 * the off-site tenant *bundles* (restic) which are the real backups. Each
 * snapshot expires after `system_settings.snapshot_expiry_hours` and the
 * storage-lifecycle reaper deletes both the VolumeSnapshot CR (Longhorn
 * snapshot cascades via deletionPolicy=Delete) and this row.
 */
export const tenantVolumeSnapshots = pgTable('tenant_volume_snapshots', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }).notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  // Tenant namespace + the PVC the snapshot was taken of (`<ns>-storage`).
  namespace: varchar('namespace', { length: 255 }).notNull(),
  pvcName: varchar('pvc_name', { length: 253 }).notNull(),
  // The Kubernetes VolumeSnapshot CR name (in the tenant namespace).
  volumeSnapshotName: varchar('volume_snapshot_name', { length: 253 }).notNull(),
  // Free-text label the tenant sets ("before plugin update", …).
  label: text('label'),
  // creating → ready (readyToUse) | error | deleting. Reconciled from the
  // live VolumeSnapshot's status on list.
  status: varchar('status', { length: 16 }).notNull().default('creating'),
  // restoreSize from the VolumeSnapshot status once ready; 0 while creating.
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
  lastError: text('last_error'),
  // The Longhorn volume + snapshot (`snapshots.longhorn.io`) behind the CSI
  // VolumeSnapshot, resolved once from the VolumeSnapshotContent's
  // snapshotHandle when the snapshot turns ready. With them on the row the list
  // reads every snapshot's data size with ONE Longhorn list. NULL = unresolved.
  longhornVolumeName: varchar('longhorn_volume_name', { length: 253 }),
  longhornSnapshotName: varchar('longhorn_snapshot_name', { length: 253 }),
  // Who created it (tenant user or operator). null for system.
  triggeredByUserId: varchar('triggered_by_user_id', { length: 36 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  readyAt: timestamp('ready_at'),
  // When the reaper may delete it (createdAt + snapshot_expiry_hours).
  expiresAt: timestamp('expires_at').notNull(),
}, (table) => [
  index('tenant_volume_snapshots_tenant_idx').on(table.tenantId),
  index('tenant_volume_snapshots_expires_idx').on(table.expiresAt),
  uniqueIndex('tenant_volume_snapshots_vs_name_unique').on(table.namespace, table.volumeSnapshotName),
]);

export type TenantVolumeSnapshot = typeof tenantVolumeSnapshots.$inferSelect;
export type NewTenantVolumeSnapshot = typeof tenantVolumeSnapshots.$inferInsert;

/**
 * An in-flight or completed lifecycle operation. The state machine is:
 *   pending → (op-specific states) → done | failed
 * All concurrent callers must check `tenants.activeStorageOpId IS NULL`
 * before starting a new op (enforced by the orchestrator, not the DB).
 */
export const storageOperations = pgTable('storage_operations', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }).notNull().references(() => tenants.id, { onDelete: 'cascade' }),
  opType: storageOperationTypeEnum('op_type').notNull(),
  state: storageLifecycleStateEnum('state').notNull().default('idle'),
  // Progress percentage (0-100) for long-running ops — UI shows in a progress bar.
  progressPct: integer('progress_pct').notNull().default(0),
  // Current human-readable status line ("Compressing 1.2 GiB…", etc.)
  progressMessage: text('progress_message'),
  // Op-specific parameters (new_gi for resize, retention_days for archive, etc.)
  params: jsonb('params').$type<Record<string, unknown> | null>(),
  // Step timeline `{ steps, inFlight }` for ops that run discrete steps (the
  // in-place snapshot restore) — what the progress modals render per step.
  // NULL for ops that record no steps. Shape: storage-lifecycle/restore-timeline.ts.
  progressSteps: jsonb('progress_steps').$type<Record<string, unknown> | null>(),
  // Snapshot created as part of this op (pre-resize/pre-archive). null if none.
  snapshotId: varchar('snapshot_id', { length: 36 }).references(() => storageSnapshots.id, { onDelete: 'set null' }),
  // Rollback state: when true, a failure in the "replacing" step triggered
  // auto-restore. Distinguishes "we cleaned up" from "we left tenant broken".
  rolledBack: integer('rolled_back').notNull().default(0),
  lastError: text('last_error'),
  // Who triggered this. null for scheduler-driven ops.
  triggeredByUserId: varchar('triggered_by_user_id', { length: 36 }),
  // Migration 0003 (snapshot-storage overhaul Phase 1):
  // Live byte counter for streaming snapshot/restore Jobs. Populated by
  // job-log-tail.ts parsing rclone --use-json-log emissions in Phase 4
  // (stays 0 in this phase — UI tolerates zero gracefully).
  bytesTransferred: numeric('bytes_transferred', { precision: 20, scale: 0 }).notNull().default('0'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  completedAt: timestamp('completed_at'),
}, (table) => [
  index('storage_operations_tenant_idx').on(table.tenantId),
  index('storage_operations_state_idx').on(table.state),
  index('storage_operations_created_idx').on(table.createdAt),
]);

// ─── Backup per-class target routing (migration 0004 → 0022 rename) ───
//
// Replaces the single-active-backup-target model. One row per
// (backup_class, target_id) lets the operator route each class to a
// different target. Strict-primary resolver picks
// ORDER BY priority ASC LIMIT 1.
//
// ON DELETE RESTRICT on target_id: deleting a target that is still
// routed-to is refused. Operator must reassign first. This protects
// against accidentally orphaning a class.

export const backupTargetAssignments = pgTable('backup_target_assignments', {
  backupClass: varchar('backup_class', { length: 32 }).notNull(),
  targetId: varchar('target_id', { length: 36 }).notNull().references(() => backupConfigurations.id, { onDelete: 'restrict' }),
  priority: integer('priority').notNull().default(100),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.backupClass, table.targetId] }),
  index('backup_target_assignments_class_priority_idx').on(table.backupClass, table.priority),
  index('backup_target_assignments_target_idx').on(table.targetId),
]);

export type BackupTargetAssignment = typeof backupTargetAssignments.$inferSelect;
export type NewBackupTargetAssignment = typeof backupTargetAssignments.$inferInsert;

// ─── backup_freshness_state (migration 0121) ──────────────────────────
//
// One row per watched backup schedule. Two jobs:
//
//   1. `verdict` feeds back into evaluateFreshness() as `previous`, which is
//      how the hysteresis band works — between one missed fire and the
//      three-miss threshold the verdict HOLDS instead of flapping. Without
//      persistence every tick starts from 'fresh' and the band does nothing.
//   2. `notifiedVerdict` records what the operator was actually told, so a
//      condition that is still true is not re-sent every five minutes.
//
// Bounded by construction: one row per watched CronJob, and the sweep deletes
// rows whose UID it did not see this tick, so a deleted schedule does not leave
// a row behind for the life of the cluster.
export const backupFreshnessState = pgTable('backup_freshness_state', {
  /** CronJob UID — stable across renames, unlike namespace/name. */
  resourceUid: varchar('resource_uid', { length: 64 }).primaryKey(),
  namespace: varchar('namespace', { length: 253 }).notNull(),
  name: varchar('name', { length: 253 }).notNull(),
  verdict: varchar('verdict', { length: 16 }).notNull(),
  missedFires: integer('missed_fires').notNull().default(0),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  /** What the operator was last told. NULL = nothing sent yet. */
  notifiedVerdict: varchar('notified_verdict', { length: 16 }),
  evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type BackupFreshnessState = typeof backupFreshnessState.$inferSelect;
export type NewBackupFreshnessState = typeof backupFreshnessState.$inferInsert;

// ─── backup_schedules (Phase A.1 of UI consolidation, migration 0011) ──
//
// One row per subsystem. Tracks {enabled, cron, retention} so every
// backup schedule has the same shape. The /admin/backups/schedules
// CRUD enforces strict-gate: `enabled=true` is refused until the
// relevant backup_class has at least one target assignment.
//
// Subsystems seeded by 0011: mail, tenant_bundle, system_pitr,
// longhorn_recurring. New subsystems can be added without schema
// migration since `subsystem` is free-form varchar.

export const backupSchedules = pgTable('backup_schedules', {
  subsystem: varchar('subsystem', { length: 64 }).primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  cronExpression: varchar('cron_expression', { length: 128 }),
  retentionDays: integer('retention_days'),
  retentionCount: integer('retention_count'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: varchar('updated_by', { length: 36 }),
  // Migration 0024 (B5): real "last fired" marker for the global
  // scheduler, separate from updated_at (which tracks operator edits).
  // NULL until the first scheduler-driven fire.
  lastFiredAt: timestamp('last_fired_at', { withTimezone: true }),
});

export type BackupSchedule = typeof backupSchedules.$inferSelect;
export type NewBackupSchedule = typeof backupSchedules.$inferInsert;

// ─── Tenant lifecycle hook registry (migration 0069) ───
//
// One row per state transition the dispatcher kicks off + one row per
// (transition, hook) it tries to run. Mirrors the storage_operations
// shape so the existing progress-trail UI can render hook_runs once
// Phase 5 wires it up.
//
// Intentionally NOT cascade-on-tenant-delete: keeps history available
// for audit. Storage cron may prune rows older than N days.

export const tenantLifecycleTransitionKindEnum = pgEnum('tenant_lifecycle_transition_kind', [
  'active',
  'suspended',
  'archived',
  'restored',
  'deleted',
]);

export const tenantLifecycleTransitionStateEnum = pgEnum('tenant_lifecycle_transition_state', [
  'running',
  'completed',
  'failed_partial',
  'failed_blocking',
]);

export const tenantLifecycleHookRunStateEnum = pgEnum('tenant_lifecycle_hook_run_state', [
  'pending',
  'running',
  'ok',
  'noop',
  'failed',
]);

export const tenantLifecycleTransitions = pgTable('tenant_lifecycle_transitions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }).notNull(),
  transitionKind: tenantLifecycleTransitionKindEnum('transition_kind').notNull(),
  fromStatus: varchar('from_status', { length: 32 }),
  toStatus: varchar('to_status', { length: 32 }).notNull(),
  triggeredByUserId: varchar('triggered_by_user_id', { length: 36 }),
  state: tenantLifecycleTransitionStateEnum('state').notNull().default('running'),
  startedAt: timestamp('started_at').notNull().defaultNow(),
  completedAt: timestamp('completed_at'),
  // Captured at dispatch time so the Phase 5 retry scheduler can
  // re-run hooks even after the tenant row is gone (deleted transitions).
  namespace: varchar('namespace', { length: 63 }),
  detail: jsonb('detail').$type<Record<string, unknown> | null>(),
}, (table) => [
  index('tenant_lifecycle_transitions_tenant_idx').on(table.tenantId, table.startedAt),
  // Partial index — Phase 5 scheduler scans for stuck transitions.
  // Drizzle's index().where() emits this as `WHERE …` in the
  // generated migration; we keep the migration SQL hand-written for
  // 0069 so this entry exists purely to keep `drizzle-kit` from
  // flagging schema drift.
  index('tenant_lifecycle_transitions_state_idx')
    .on(table.state)
    .where(sql`state IN ('running', 'failed_blocking')`),
]);

/**
 * Migration 0141 — where a tenant actually runs and keeps its data, against its
 * primary node (`tenants.node_name`). Rewritten every minute by
 * tenant-placement/reconciler.ts; see the migration header for each status.
 */
export const tenantPlacementState = pgTable('tenant_placement_state', {
  tenantId: varchar('tenant_id', { length: 36 }).primaryKey()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  status: varchar('status', { length: 16 }).notNull(),
  primaryNode: varchar('primary_node', { length: 253 }),
  storageTier: varchar('storage_tier', { length: 8 }).notNull().default('local'),
  workloadNodes: text('workload_nodes').array().notNull().default([]),
  attachedNodes: text('attached_nodes').array().notNull().default([]),
  dataNodes: text('data_nodes').array().notNull().default([]),
  actualNodes: text('actual_nodes').array().notNull().default([]),
  reasons: text('reasons').array().notNull().default([]),
  // Migration 0186: nodes where Longhorn builds a spare copy it will delete.
  spareCopyNodes: text('spare_copy_nodes').array().notNull().default([]),
  misplacedSince: timestamp('misplaced_since', { withTimezone: true }),
  notifiedAt: timestamp('notified_at', { withTimezone: true }),
  checkedAt: timestamp('checked_at', { withTimezone: true }).notNull().defaultNow(),
});

/** Migration 0141 — one row per Longhorn salvage of a tenant volume. */
export const tenantStorageFailovers = pgTable('tenant_storage_failovers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 }).notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  volumeName: varchar('volume_name', { length: 253 }).notNull(),
  pvcName: varchar('pvc_name', { length: 253 }),
  remountRequestedAt: timestamp('remount_requested_at', { withTimezone: true }).notNull(),
  nodesBefore: text('nodes_before').array().notNull().default([]),
  nodesAfter: text('nodes_after').array().notNull().default([]),
  detectedAt: timestamp('detected_at', { withTimezone: true }).notNull().defaultNow(),
  /** When its notice went out; NULL = recorded, not announced (failover-notice.ts). */
  announcedAt: timestamp('announced_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('tenant_storage_failovers_event_unique').on(table.volumeName, table.remountRequestedAt),
  index('tenant_storage_failovers_tenant_idx').on(table.tenantId, table.remountRequestedAt),
]);

export const tenantLifecycleHookRuns = pgTable('tenant_lifecycle_hook_runs', {
  id: varchar('id', { length: 36 }).primaryKey(),
  transitionId: varchar('transition_id', { length: 36 })
    .notNull()
    .references(() => tenantLifecycleTransitions.id, { onDelete: 'cascade' }),
  hookName: varchar('hook_name', { length: 64 }).notNull(),
  hookOrder: integer('hook_order').notNull(),
  // 'abort' | 'continue' — declared by the hook, copied here at run time
  // so historical rows survive a hook re-classification.
  blocking: varchar('blocking', { length: 8 }).$type<'abort' | 'continue'>().notNull(),
  state: tenantLifecycleHookRunStateEnum('state').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(5),
  // OperatorError envelope on failure; UI parses + renders via <ErrorPanel>.
  lastError: jsonb('last_error').$type<LifecycleHookErrorEnvelope | null>(),
  startedAt: timestamp('started_at'),
  completedAt: timestamp('completed_at'),
  // Set on retryable failure; scheduler picks rows where now() >= next_attempt_at.
  nextAttemptAt: timestamp('next_attempt_at'),
}, (table) => [
  index('tenant_lifecycle_hook_runs_transition_idx').on(table.transitionId, table.hookOrder),
  uniqueIndex('tenant_lifecycle_hook_runs_uniq_idx').on(table.transitionId, table.hookName),
  // Phase 5 retry tick scans this. Partial index avoids dragging
  // ok/noop rows into every retry pass.
  index('tenant_lifecycle_hook_runs_retry_idx')
    .on(table.nextAttemptAt)
    .where(sql`state = 'failed' AND next_attempt_at IS NOT NULL`),
]);

// ─── M1 Node-role Taxonomy (migration 0046) ───
//
// Backend mirror of k8s node inventory with platform-specific role +
// config annotations. Source of truth for platform-managed fields (role,
// canHostTenantWorkloads); k8s labels are the source of truth for
// operator-managed ad-hoc state and are captured in `labels`. The
// node-sync reconciler upserts from `kubectl get nodes` every 60s.
//
// See migration 0046_cluster_nodes.sql for column semantics.

export const nodeRoleEnum = pgEnum('node_role', ['server', 'worker']);

interface NodeCondition {
  type: string;
  status: string;
  reason?: string;
  message?: string;
}

// Three-state ingress mode (migration 0052). The DB column is a plain
// varchar with a CHECK constraint instead of a pgEnum because Postgres
// enums require a separate `ALTER TYPE … ADD VALUE` migration step
// per new value, which we may want to extend later (e.g. 'maintenance').
export type NodeIngressMode = 'all' | 'local' | 'none';

export const clusterNodes = pgTable('cluster_nodes', {
  name: varchar('name', { length: 253 }).primaryKey(),
  // Optional UI alias. k8s identity stays in `name`; operators see
  // displayName when set. Migration 0052.
  displayName: varchar('display_name', { length: 253 }),
  role: nodeRoleEnum('role').notNull().default('worker'),
  canHostTenantWorkloads: boolean('can_host_tenant_workloads').notNull().default(true),
  ingressMode: varchar('ingress_mode', { length: 8 }).$type<NodeIngressMode>().notNull().default('all'),
  publicIp: inet('public_ip'),
  // Migration 0080 — the node's global IPv6 ExternalIP, kept separate from
  // public_ip so callers can ask for a family instead of sniffing one. NULL on
  // single-stack clusters and wherever the node has no globally-routable v6
  // (a ULA is deliberately never published as an ExternalIP).
  publicIpv6: inet('public_ipv6'),
  kubeletVersion: varchar('kubelet_version', { length: 32 }),
  k3sVersion: varchar('k3s_version', { length: 32 }),
  cpuMillicores: integer('cpu_millicores'),
  memoryBytes: bigint('memory_bytes', { mode: 'number' }),
  storageBytes: bigint('storage_bytes', { mode: 'number' }),
  // Live-usage snapshot from the node-sync reconciler. Aggregates
  // pods.spec.containers[*].resources.requests per node. Null until
  // the reconciler has observed this node at least once.
  scheduledPods: integer('scheduled_pods'),
  cpuRequestsMillicores: integer('cpu_requests_millicores'),
  memoryRequestsBytes: bigint('memory_requests_bytes', { mode: 'number' }),
  statusConditions: jsonb('status_conditions').$type<NodeCondition[] | null>(),
  // Migration 0050 — TIMESTAMPTZ so freshServerCount's NOW()-interval
  // comparison isn't sensitive to the session TimeZone GUC.
  joinedAt: timestamp('joined_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  // Migration 0139 — first time the node was missing from a successful Node
  // list; the "removed from the cluster" notification is claimed on this
  // column so it fires once. NULL while registered. See nodes/lifecycle.ts.
  removedAt: timestamp('removed_at', { withTimezone: true }),
  notes: text('notes'),
  labels: jsonb('labels').$type<Record<string, string> | null>(),
  taints: jsonb('taints').$type<Array<{ key: string; value?: string; effect: string }> | null>(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  index('cluster_nodes_role_idx').on(table.role),
  index('cluster_nodes_last_seen_idx').on(table.lastSeenAt),
]);

export type ClusterNode = typeof clusterNodes.$inferSelect;
export type NewClusterNode = typeof clusterNodes.$inferInsert;

// ─── Passkey (WebAuthn) tables (migration 0061) ──────────────────────

/**
 * One row per registered passkey credential. A user may have many.
 * Deletion cascades on the user row so a hard-deleted user can't leave
 * orphan credentials behind.
 *
 * sign_count rollback detection: only enforced when stored > 0 AND
 * incoming <= stored. Synced passkeys (Apple iCloud Keychain,
 * 1Password, Bitwarden) often report sign_count=0 every time, so a
 * naive `incoming <= stored` check breaks them on every login.
 */
export const userPasskeys = pgTable('user_passkeys', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  credentialId: bytea('credential_id').notNull(),
  publicKey: bytea('public_key').notNull(),
  signCount: integer('sign_count').notNull().default(0),
  transports: jsonb('transports').$type<string[] | null>(),
  aaguid: varchar('aaguid', { length: 36 }),
  nickname: varchar('nickname', { length: 100 }).notNull(),
  backupEligible: boolean('backup_eligible').notNull().default(false),
  backedUp: boolean('backed_up').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
}, (table) => [
  uniqueIndex('user_passkeys_credential_id_unique').on(table.credentialId),
  index('user_passkeys_user_idx').on(table.userId),
]);

export type UserPasskey = typeof userPasskeys.$inferSelect;
export type NewUserPasskey = typeof userPasskeys.$inferInsert;

// Authenticator-app second factor for password sign-in (migration 0151).
export const userTotp = pgTable('user_totp', {
  userId: varchar('user_id', { length: 36 })
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  secretEncrypted: text('secret_encrypted').notNull(),
  enabledAt: timestamp('enabled_at', { withTimezone: true }),
  lastUsedStep: bigint('last_used_step', { mode: 'number' }),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  failedWindowStartedAt: timestamp('failed_window_started_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const userTotpBackupCodes = pgTable('user_totp_backup_codes', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  codeHash: varchar('code_hash', { length: 64 }).notNull(),
  usedAt: timestamp('used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('user_totp_backup_codes_user_hash_unique').on(table.userId, table.codeHash),
]);

// ─── Admin node-terminal sessions (ADR-041 evolved spec) ────────────
//
// Per-session row. Survives platform-api replica restarts, lets any
// replica re-attach to a still-running privileged Pod via fresh
// `exec.exec()`. Replaces the previous per-replica in-memory Map
// (which silently broke under HA — see docs/operations/
// NODE_TERMINAL.md "HA replica mismatch" section).
export const nodeTerminalSessions = pgTable('node_terminal_sessions', {
  id: varchar('id', { length: 36 }).primaryKey(),
  nodeName: text('node_name').notNull(),
  podName: text('pod_name').notNull(),
  podNamespace: text('pod_namespace').notNull().default('platform'),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  userEmail: varchar('user_email', { length: 255 }).notNull(),
  clientIp: varchar('client_ip', { length: 45 }).notNull(),
  // SHA-256 of the 32-byte random wsToken — never plaintext at rest.
  // NULL once consumed (atomic UPDATE … SET ws_token_hash=NULL).
  // Refreshed by the reconnect endpoint with a fresh token + hash.
  wsTokenHash: bytea('ws_token_hash'),
  wsTokenIssuedAt: timestamp('ws_token_issued_at', { withTimezone: true }),
  ownerReplica: text('owner_replica').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastActivityAt: timestamp('last_activity_at', { withTimezone: true }).notNull().defaultNow(),
  // Scheduled-termination clock for grace-period reload survival
  // (migration 0018). NULL = session healthy. Set on WS close to
  // `now() + GRACE_MS`. Cleared by refreshWsToken (reconnect) or
  // bypassed by an explicit terminate frame from the client.
  // The scheduler reaps rows where terminate_after < now().
  terminateAfter: timestamp('terminate_after', { withTimezone: true }),
}, (table) => [
  index('node_terminal_sessions_user_idx').on(table.userId, table.expiresAt),
  index('node_terminal_sessions_expires_idx').on(table.expiresAt),
  index('node_terminal_sessions_activity_idx').on(table.lastActivityAt),
]);

export type NodeTerminalSessionRow = typeof nodeTerminalSessions.$inferSelect;
export type NewNodeTerminalSession = typeof nodeTerminalSessions.$inferInsert;

/**
 * Ephemeral WebAuthn challenge store. Single-use, 5-min TTL.
 * Pruned by a nightly cron. Reading on /verify also marks consumed.
 *
 * userId is set on register and login_2fa flows (we know the user
 * up front), and NULL for login_userless flows where the user is
 * resolved post-assertion via the credential's userHandle.
 */
export const passkeyChallenges = pgTable('passkey_challenges', {
  id: varchar('id', { length: 36 }).primaryKey(),
  challenge: bytea('challenge').notNull(),
  purpose: varchar('purpose', { length: 16 }).notNull(),
  userId: varchar('user_id', { length: 36 })
    .references(() => users.id, { onDelete: 'cascade' }),
  panel: varchar('panel', { length: 16 }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('passkey_challenges_expires_idx').on(table.expiresAt),
  index('passkey_challenges_user_idx').on(table.userId),
]);

export type PasskeyChallenge = typeof passkeyChallenges.$inferSelect;
export type NewPasskeyChallenge = typeof passkeyChallenges.$inferInsert;

/**
 * Single-use token marker. Replaces an in-memory JTI cache because
 * platform-api runs 3 replicas and we can't trust a per-replica
 * Map. Used for pre-auth tokens (issued during 2FA step 1) and
 * password-reset tokens.
 */
export const authConsumedTokens = pgTable('auth_consumed_tokens', {
  jti: varchar('jti', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 })
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  purpose: varchar('purpose', { length: 32 }).notNull(),
  consumedAt: timestamp('consumed_at', { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
}, (table) => [
  index('auth_consumed_tokens_expires_idx').on(table.expiresAt),
]);

export type AuthConsumedToken = typeof authConsumedTokens.$inferSelect;
export type NewAuthConsumedToken = typeof authConsumedTokens.$inferInsert;

// ─── Backup Bundles v2 (ADR-032 / migration 0066) ───────────────────────────

export const backupInitiatorEnum = pgEnum('backup_initiator', [
  'tenant',
  'admin',
  'system',
  'cluster',
]);

export const backupSystemTriggerEnum = pgEnum('backup_system_trigger', [
  'pre_resize',
  'pre_archive',
  'scheduled',
  'manual',
]);

export const backupJobStatusEnum = pgEnum('backup_job_status', [
  'pending',
  'running',
  'completed',
  'partial',
  'failed',
  'expired',
]);

export const backupComponentNameEnum = pgEnum('backup_component_name', [
  'files',
  'mailboxes',
  'config',
  'secrets',
  'databases',
]);

export const backupComponentStatusEnum = pgEnum('backup_component_status', [
  'pending',
  'running',
  'completed',
  'skipped',
  'failed',
]);

export const backupTargetKindEnum = pgEnum('backup_target_kind', [
  'hostpath',
  's3',
  'ssh',
]);

export const tenantBackupScheduleFreqEnum = pgEnum('tenant_backup_schedule_freq', [
  'daily',
  'weekly',
  'monthly',
]);

export const backupJobs = pgTable('backup_jobs', {
  id: varchar('id', { length: 64 }).primaryKey(),
  // LOOSE reference to tenants.id — deliberately NO `.references()`/ON DELETE
  // CASCADE. Deleting a tenant RETAINS its backup_jobs rows so the
  // retention reaper can still expire the off-site bundles by expires_at, and a
  // deleted tenant stays recoverable (DR recover + cross-cluster migration
  // import) for its retention window. The restic password derives from this
  // preserved tenant_id. See the tenant-bundles-cleanup lifecycle hook.
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull(),
  initiator: backupInitiatorEnum('initiator').notNull(),
  systemTrigger: backupSystemTriggerEnum('system_trigger'),
  status: backupJobStatusEnum('status').notNull().default('pending'),
  targetKind: backupTargetKindEnum('target_kind').notNull(),
  targetUri: varchar('target_uri', { length: 1000 }).notNull(),
  targetConfigId: varchar('target_config_id', { length: 36 })
    .references(() => backupConfigurations.id, { onDelete: 'set null' }),
  label: varchar('label', { length: 255 }),
  description: text('description'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
  // Bytes this bundle actually ADDED to the restic repository, summed across
  // its restic components — `data_added_packed` from each snapshot's summary
  // (migration 0132). `sizeBytes` above is the LOGICAL size of everything the
  // bundle captured; restic deduplicates and compresses, so on a nightly
  // bundle of a mostly-unchanged tenant this is a small fraction of it.
  // Summing sizeBytes across bundles is what made a 15 GB repository read as
  // 452 GB in the admin UI.
  // NULL on bundles captured before the column existed, and on any component
  // whose Job log predates the field — NULL means "unknown", never 0.
  resticAddedBytes: bigint('restic_added_bytes', { mode: 'number' }),
  /**
   * Which restic repository layout this bundle's snapshots live in (ADR-061):
   * 'per-component' (`restic-files/<id>` + `restic-mailboxes/<id>`) or
   * 'per-tenant' (`restic/<id>`).
   *
   * NULL means 'per-component'. That default is what makes the merge a no-op
   * for existing data — nothing is backfilled or moved, and every bundle
   * written before the merge keeps resolving to the repository that actually
   * holds it. A restore reading the wrong repository does not error; it
   * reports the bundle as missing, which is why this is resolved per bundle
   * and never inferred from the tenant or from "the current" layout.
   */
  repoLayout: varchar('repo_layout', { length: 16 }),
  retentionDays: integer('retention_days').notNull(),
  expiresAt: timestamp('expires_at'),
  exportMode: varchar('export_mode', { length: 32 }),
  exportArtifact: varchar('export_artifact', { length: 1000 }),
  startedAt: timestamp('started_at'),
  finishedAt: timestamp('finished_at'),
  lastError: text('last_error'),
  // Per-database logical-dump outcome summary (shape: BackupDatabaseDumps in
  // @insula/api-contracts). Null on bundles captured before the column
  // existed. Independent of `status` — a `completed` bundle may carry a
  // `degraded` dump summary (the raw-files floor keeps it restorable).
  databaseDumps: jsonb('database_dumps').$type<BackupDatabaseDumps | null>(),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('backup_jobs_tenant_idx').on(table.tenantId),
  index('backup_jobs_status_idx').on(table.status),
  index('backup_jobs_initiator_idx').on(table.initiator),
  index('backup_jobs_expires_idx').on(table.expiresAt),
]);

export const backupComponents = pgTable('backup_components', {
  id: varchar('id', { length: 36 }).primaryKey(),
  backupJobId: varchar('backup_job_id', { length: 64 })
    .notNull()
    .references(() => backupJobs.id, { onDelete: 'cascade' }),
  component: backupComponentNameEnum('component').notNull(),
  artifactName: varchar('artifact_name', { length: 255 }).notNull(),
  status: backupComponentStatusEnum('status').notNull().default('pending'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
  sha256: varchar('sha256', { length: 64 }),
  // Stamped by the restic reclaimer once this component's snapshot has
  // actually been forgotten from the repo. A bundle row is only purged once
  // every restic component it owns carries this stamp — see migration 0094.
  snapshotReclaimedAt: timestamp('snapshot_reclaimed_at'),
  startedAt: timestamp('started_at'),
  finishedAt: timestamp('finished_at'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  uniqueIndex('backup_components_job_component_artifact_unique')
    .on(table.backupJobId, table.component, table.artifactName),
  index('backup_components_job_idx').on(table.backupJobId),
  index('backup_components_status_idx').on(table.status),
]);

// tenantBackupSchedules table was dropped (migration 0034).
// Tenants no longer set their own bundle schedules; the platform's
// global `backup_schedules.tenant_bundle` row drives all tenant bundles.

export type BackupJob = typeof backupJobs.$inferSelect;
export type NewBackupJob = typeof backupJobs.$inferInsert;
export type BackupComponent = typeof backupComponents.$inferSelect;
export type NewBackupComponent = typeof backupComponents.$inferInsert;

// ─── Tenant Backup v2 (ADR-047, migration 0093) ─────────────────────────
// Per-tenant restic repository state + per-mailbox JMAP state + global
// settings. See docs/architecture/adr/ADR-048-tenant-backup-restic-jmap.md.

export const tenantResticRepoState = pgTable('tenant_restic_repo_state', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  // Component name matching backup_components.component. Today only
  // 'files' and 'mailboxes' use restic.
  component: varchar('component', { length: 32 }).notNull(),
  repoUri: varchar('repo_uri', { length: 2000 }).notNull(),
  targetConfigId: varchar('target_config_id', { length: 36 })
    .references(() => backupConfigurations.id, { onDelete: 'set null' }),
  lastSnapshotId: varchar('last_snapshot_id', { length: 64 }),
  lastBackupJobId: varchar('last_backup_job_id', { length: 64 })
    .references(() => backupJobs.id, { onDelete: 'set null' }),
  lastRepoSizeBytes: bigint('last_repo_size_bytes', { mode: 'number' }).notNull().default(0),
  lastSnapshotAt: timestamp('last_snapshot_at'),
  lastRunAt: timestamp('last_run_at'),
  lastCheckStatus: varchar('last_check_status', { length: 32 }),
  lastCheckAt: timestamp('last_check_at'),
  lastCheckError: text('last_check_error'),
  // Phase 1.5 multi-region/DR (migration 0094). Nullable for existing
  // (pre-Phase-1.5) rows; orchestrator stamps with BUNDLE_SCHEMA_VERSION
  // on next backup. See migration 0094 for the rationale.
  bundleSchemaVersion: integer('bundle_schema_version'),
  sourceRegionId: varchar('source_region_id', { length: 63 }),
  drKeyAddedAt: timestamp('dr_key_added_at'),
  // TRUE deduplicated repository size from `restic stats --mode raw-data`,
  // refreshed on demand from the admin Tenant Backups page. Distinct from
  // `lastRepoSizeBytes` above, which despite its name is the bytes PROCESSED by
  // the most recent snapshot — for an incremental run that is a small fraction
  // of the repo, so it must never be presented as the repo's size.
  // NULL = never measured; the UI says so rather than showing 0.
  repoTotalBytes: bigint('repo_total_bytes', { mode: 'number' }),
  repoStatsAt: timestamp('repo_stats_at'),
  // How `repoTotalBytes` got its current value (migration 0132):
  //   'measured' — `restic stats --mode raw-data` walked the repo. Exact.
  //   'tracked'  — anchored by an earlier measurement, then advanced by each
  //                snapshot's `data_added_packed`. Accurate to ~0.01% until
  //                the next forget/prune, which only ever SHRINKS the repo,
  //                so a tracked figure errs high and is re-anchored by the
  //                reclamation sweep.
  // NULL alongside a NULL repoTotalBytes = never established.
  repoTotalSource: varchar('repo_total_source', { length: 16 }),
  // When repoTotalBytes last changed, by either path. `repoStatsAt` stays the
  // last AUTHORITATIVE measurement, so the UI can say "tracked, last verified
  // <repoStatsAt>" without either timestamp having to lie.
  repoTotalAt: timestamp('repo_total_at'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.component] }),
  index('tenant_restic_repo_state_target_idx').on(table.targetConfigId),
]);

// Reclamation bookkeeping for the per-tenant restic repos (migration 0094).
//
// Separate from tenantResticRepoState because that table's tenantId CASCADEs
// on tenant deletion, while a deleted tenant's restic repo very much still
// exists and still needs reclaiming — backup_jobs.tenantId is deliberately a
// LOOSE reference for exactly this reason. Measured on staging: 135 recorded
// snapshots, zero tenant_restic_repo_state rows. Anchoring the reclaimer to a
// cascading FK would make it blind to its most important case.
export const resticRepoReclaimState = pgTable('restic_repo_reclaim_state', {
  /** LOOSE reference to tenants.id — no FK, matching backupJobs.tenantId. */
  tenantId: varchar('tenant_id', { length: 36 }).notNull(),
  component: varchar('component', { length: 32 }).notNull(),
  lastForgetAt: timestamp('last_forget_at'),
  forgottenSnapshotsTotal: bigint('forgotten_snapshots_total', { mode: 'number' }).notNull().default(0),
  /**
   * Stamped for EVERY repo the sweep examines, whatever the outcome, and used
   * to order candidates. Without it, a repo that is only ever skipped never
   * gets a row and keeps sorting first, starving the tail once there are more
   * repos than the per-tick cap (migration 0095).
   */
  lastSweepAt: timestamp('last_sweep_at'),
  lastSweepOutcome: varchar('last_sweep_outcome', { length: 32 }),
  /** Durable hand-off from the cheap forget pass to the expensive prune pass. */
  prunePending: boolean('prune_pending').notNull().default(false),
  lastPruneAt: timestamp('last_prune_at'),
  lastPruneError: text('last_prune_error'),
  lastPruneDurationMs: integer('last_prune_duration_ms'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.component] }),
  index('restic_repo_reclaim_state_last_forget_idx').on(table.lastForgetAt),
]);

export type ResticRepoReclaimState = typeof resticRepoReclaimState.$inferSelect;
export type NewResticRepoReclaimState = typeof resticRepoReclaimState.$inferInsert;

/**
 * Per-tenant recycle-bin state (migration 0096).
 *
 * A CACHE, not the truth — the bin lives on the tenant PVC and is re-derived
 * from observed contents on every interaction. It exists so the expiry
 * reconciler can skip tenants with nothing to expire instead of starting every
 * tenant's file-manager pod (RWO volume lock) four times a day to find out.
 *
 * `oldestDeletedAt` is allowed to run EARLY but never late: an early value
 * costs one wasted sweep that then self-corrects, a late one would hide an
 * expired bin from the reconciler indefinitely.
 */
export const fileTrashState = pgTable('file_trash_state', {
  /** LOOSE reference to tenants.id — no FK, matching backupJobs.tenantId. A
   *  deleted tenant takes its PVC with it, so a stale row is inert. */
  tenantId: varchar('tenant_id', { length: 36 }).primaryKey(),
  /** NULL means the bin is known to be empty. */
  oldestDeletedAt: timestamp('oldest_deleted_at'),
  usedBytes: bigint('used_bytes', { mode: 'number' }).notNull().default(0),
  entryCount: integer('entry_count').notNull().default(0),
  /**
   * Stamped for EVERY tenant the reconciler examines, whatever the outcome, and
   * used to order candidates — the starvation lesson from migration 0095.
   */
  lastSweepAt: timestamp('last_sweep_at'),
  lastSweepOutcome: varchar('last_sweep_outcome', { length: 32 }),
  lastSweepError: text('last_sweep_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('file_trash_state_last_sweep_idx').on(table.lastSweepAt),
]);

export type FileTrashState = typeof fileTrashState.$inferSelect;
export type NewFileTrashState = typeof fileTrashState.$inferInsert;

export const tenantJmapState = pgTable('tenant_jmap_state', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  mailboxJmapId: varchar('mailbox_jmap_id', { length: 255 }).notNull(),
  mailboxAddress: varchar('mailbox_address', { length: 255 }).notNull(),
  // NULL = no prior state, do a full pull. Persisted ONLY after restic
  // snapshot acks the corresponding backup. At-least-once semantics.
  lastJmapState: text('last_jmap_state'),
  lastSyncedAt: timestamp('last_synced_at'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.mailboxJmapId] }),
  index('tenant_jmap_state_tenant_idx').on(table.tenantId, table.lastSyncedAt),
]);

// Single-row global settings for tenant-backup v2. CHECK constraint in
// the migration enforces id=1.
export const tenantBackupV2Settings = pgTable('tenant_backup_v2_settings', {
  id: integer('id').primaryKey().default(1),
  retentionDays: integer('retention_days').notNull().default(30),
  checkIntervalDays: integer('check_interval_days').notNull().default(7),
  // Per-platform-api-pod cap (default 2 after OOM fix —
  // see migration 0096). Each restic process budgets ~320 MiB pack
  // buffer + ~200 MiB working set = ~520 MiB, so 2 fit in the 2 GiB
  // pod limit alongside ambient platform-api workload.
  maxConcurrentRestic: integer('max_concurrent_restic').notNull().default(2),
  // Cluster-wide cap (default 4) — enforced via tenant_bundle_in_flight
  // table + advisory-lock-serialised acquire. 0 = unlimited.
  globalMaxInFlight: integer('global_max_in_flight').notNull().default(4),
  // Phase 1.5 multi-region/DR (migration 0094):
  // Override for the auto-derived (slugified PLATFORM_BASE_DOMAIN)
  // region id. NULL = use the derived value.
  regionIdOverride: varchar('region_id_override', { length: 63 }),
  // Encrypted-at-rest 32-byte secret used to derive per-tenant DR
  // recovery passwords (HKDF info=`dr-recovery:${tenantId}`). NULL
  // disables auto-add of the DR key — operator runs Option B
  // (one-shot migration keys) only.
  drRecoveryKeyEncrypted: text('dr_recovery_key_encrypted'),
  // Retention reclamation knobs (migration 0094). See restic-retention.ts.
  forgetEnabled: boolean('forget_enabled').notNull().default(true),
  forgetMinAgeHours: integer('forget_min_age_hours').notNull().default(48),
  pruneMinIntervalHours: integer('prune_min_interval_hours').notNull().default(24),
  pruneMaxRepackSize: varchar('prune_max_repack_size', { length: 16 }).default('4G'),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
});

// Cluster-wide concurrency gate for restic-stream captures (migration
// 0096). One row per active (bundle, component) capture. Runtime
// acquire/release lives in `modules/tenant-bundles/cluster-concurrency.ts`.
// Row presence + COUNT(*) < global_max_in_flight is the cap check.
// `refreshed_at` heartbeat (every 60s during capture) lets stale rows
// from a crashed pod expire after 5 min so they don't block new
// captures.
export const tenantBundleInFlight = pgTable('tenant_bundle_in_flight', {
  bundleId: varchar('bundle_id', { length: 64 }).notNull(),
  component: varchar('component', { length: 32 }).notNull(),
  podName: varchar('pod_name', { length: 255 }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  refreshedAt: timestamp('refreshed_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.bundleId, table.component] }),
  index('tenant_bundle_in_flight_refreshed_idx').on(table.refreshedAt),
]);

// External read-only repos for cross-region migration / DR. Operator
// registers a backup_configurations row (S3/SFTP) with read-only IAM
// as a remote source the cross-region restore executor is allowed to
// read from. The registry IS the allowlist.
export const externalBackupRepos = pgTable('external_backup_repos', {
  id: varchar('id', { length: 36 }).primaryKey(),
  targetConfigId: varchar('target_config_id', { length: 36 })
    .notNull()
    .references(() => backupConfigurations.id, { onDelete: 'restrict' }),
  sourceRegionId: varchar('source_region_id', { length: 63 }).notNull(),
  drRecoveryKeyEncrypted: text('dr_recovery_key_encrypted'),
  label: varchar('label', { length: 255 }).notNull(),
  // Hard-defaulted TRUE; CHECK constraint in migration 0094 enforces
  // it at the database layer (`CHECK (read_only = TRUE)`). The Phase 3
  // cross-region restore executor's allowlist guard treats every row in
  // this table as read-only — a future migration that drops the CHECK
  // would silently bypass that guard, so DO NOT remove it without
  // also removing the executor's reliance on this invariant.
  readOnly: boolean('read_only').notNull().default(true),
  lastSeenAt: timestamp('last_seen_at'),
  addedAt: timestamp('added_at').notNull().defaultNow(),
  addedByUserId: varchar('added_by_user_id', { length: 36 })
    .references(() => users.id, { onDelete: 'set null' }),
  notes: text('notes'),
}, (table) => [
  index('external_backup_repos_target_idx').on(table.targetConfigId),
  index('external_backup_repos_region_idx').on(table.sourceRegionId),
]);

export type TenantResticRepoState = typeof tenantResticRepoState.$inferSelect;
export type NewTenantResticRepoState = typeof tenantResticRepoState.$inferInsert;
export type TenantJmapState = typeof tenantJmapState.$inferSelect;
export type NewTenantJmapState = typeof tenantJmapState.$inferInsert;
export type TenantBackupV2Settings = typeof tenantBackupV2Settings.$inferSelect;
export type ExternalBackupRepo = typeof externalBackupRepos.$inferSelect;
export type NewExternalBackupRepo = typeof externalBackupRepos.$inferInsert;

// ─── Private Workers (migration 0076) ─────────────────────────────────────
// Per-tenant tunnel agents. A home box runs the private-worker-agent docker
// container which dials in over WSS to tunnels.${DOMAIN}/c/{slug}/. A frps pod
// in the tenant namespace terminates the tunnel and exposes a Service that
// the existing ingressRoutes target. See docs/operations/PRIVATE_WORKER.md.
// (Enums for this feature are declared near the top of the file alongside
// the other pgEnum declarations because ingressRoutes.targetType references
// ingressTargetTypeEnum and pgEnum forward-references aren't supported.)

export const privateWorkers = pgTable('private_workers', {
  id: varchar('id', { length: 36 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 120 }).notNull(),
  slug: varchar('slug', { length: 60 }).notNull().unique(),
  workerTokenHash: varchar('worker_token_hash', { length: 64 }).notNull(),
  status: privateWorkerStatusEnum('status').notNull().default('pending'),
  exposedPort: integer('exposed_port').notNull(),
  description: text('description'),
  lastSeenAt: timestamp('last_seen_at'),
  lastUsedIp: inet('last_used_ip'),
  bytesIn: bigint('bytes_in', { mode: 'number' }).notNull().default(0),
  bytesOut: bigint('bytes_out', { mode: 'number' }).notNull().default(0),
  createdBy: varchar('created_by', { length: 36 }),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  revokedAt: timestamp('revoked_at'),
  revokedBy: varchar('revoked_by', { length: 36 }),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('private_workers_tenant_idx').on(table.tenantId),
  index('private_workers_status_idx').on(table.status),
  uniqueIndex('private_workers_tenant_name_uq').on(table.tenantId, table.name),
  // Migration 0089 — backstop for service.ts::allocateExposedPort race.
  // Without this, two concurrent creates can pick the same lowest-free
  // port; with it, the second INSERT fails atomically and the caller
  // retries.
  uniqueIndex('private_workers_tenant_port_uq').on(table.tenantId, table.exposedPort),
]);

export const privateWorkerAudit = pgTable('private_worker_audit', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  privateWorkerId: varchar('private_worker_id', { length: 36 })
    .notNull()
    .references(() => privateWorkers.id, { onDelete: 'cascade' }),
  event: varchar('event', { length: 40 }).notNull(),
  ip: inet('ip'),
  detail: jsonb('detail'),
  occurredAt: timestamp('occurred_at').notNull().defaultNow(),
}, (table) => [
  index('private_worker_audit_worker_idx').on(table.privateWorkerId, table.occurredAt),
  index('private_worker_audit_event_idx').on(table.event, table.occurredAt),
]);

export type PrivateWorker = typeof privateWorkers.$inferSelect;
export type NewPrivateWorker = typeof privateWorkers.$inferInsert;
export type PrivateWorkerAuditRow = typeof privateWorkerAudit.$inferSelect;
export type NewPrivateWorkerAuditRow = typeof privateWorkerAudit.$inferInsert;

// ─── Restore Carts (ADR-034 / migration 0079) ───────────────────────────────

export const restoreJobStatusEnum = pgEnum('restore_job_status', [
  'draft',
  'executing',
  'paused',
  'done',
  'failed',
]);

export const restoreItemTypeEnum = pgEnum('restore_item_type', [
  'files-paths',
  'mailboxes-by-address',
  'deployments-by-id',
  'databases-by-id',
  'domains-by-id',
  'config-tables',
]);

export const restoreItemStatusEnum = pgEnum('restore_item_status', [
  'pending',
  'applying',
  'done',
  'failed',
  'skipped',
]);

export const restoreJobs = pgTable('restore_jobs', {
  id: varchar('id', { length: 64 }).primaryKey(),
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  initiatorUserId: varchar('initiator_user_id', { length: 36 })
    .references(() => users.id, { onDelete: 'set null' }),
  status: restoreJobStatusEnum('status').notNull().default('draft'),
  preRestoreSnapshotId: varchar('pre_restore_snapshot_id', { length: 36 }),
  description: text('description'),
  startedAt: timestamp('started_at'),
  finishedAt: timestamp('finished_at'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('restore_jobs_tenant_idx').on(table.tenantId),
  index('restore_jobs_status_idx').on(table.status),
  index('restore_jobs_created_idx').on(table.createdAt),
]);

export const restoreItems = pgTable('restore_items', {
  id: varchar('id', { length: 36 }).primaryKey(),
  restoreJobId: varchar('restore_job_id', { length: 64 })
    .notNull()
    .references(() => restoreJobs.id, { onDelete: 'cascade' }),
  // Loose FK to backup_jobs.id — we keep orphan visibility on bundle
  // delete instead of cascade (operator sees the broken reference).
  bundleId: varchar('bundle_id', { length: 64 }).notNull(),
  type: restoreItemTypeEnum('type').notNull(),
  selector: jsonb('selector').$type<Record<string, unknown>>().notNull(),
  label: varchar('label', { length: 255 }),
  seq: integer('seq').notNull(),
  status: restoreItemStatusEnum('status').notNull().default('pending'),
  // text (migration 0198): what the item did, in full — it was varchar(500)
  // and the executors cut their summaries to fit.
  progressMessage: text('progress_message'),
  sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull().default(0),
  startedAt: timestamp('started_at'),
  finishedAt: timestamp('finished_at'),
  lastError: text('last_error'),
  createdAt: timestamp('created_at').notNull().defaultNow(),
  updatedAt: timestamp('updated_at').notNull().defaultNow().$onUpdate(() => new Date()),
}, (table) => [
  index('restore_items_job_idx').on(table.restoreJobId),
  index('restore_items_status_idx').on(table.status),
  uniqueIndex('restore_items_seq_unique').on(table.restoreJobId, table.seq),
]);

export type RestoreJob = typeof restoreJobs.$inferSelect;
export type NewRestoreJob = typeof restoreJobs.$inferInsert;
export type RestoreItem = typeof restoreItems.$inferSelect;
export type NewRestoreItem = typeof restoreItems.$inferInsert;

// ─── Top-bar Task Tracker (migration 0090) ────────────────────────────
//
// UI-projection of long-running operations for the chip in the admin /
// tenant panel header. Helper-only writes — see backend/src/modules/tasks/.
// Idempotent on (kind, ref_id); pg_notify trigger emits deltas to
// `tasks_user_<id>` channels for SSE consumers.

export const tasks = pgTable('tasks', {
  id: varchar('id', { length: 36 }).primaryKey(),
  kind: varchar('kind', { length: 64 }).notNull(),
  refId: varchar('ref_id', { length: 64 }),
  scope: varchar('scope', { length: 16 }).notNull(),
  userId: varchar('user_id', { length: 36 }),
  tenantId: varchar('tenant_id', { length: 36 }),
  label: text('label').notNull(),
  status: varchar('status', { length: 16 }).notNull(),
  progressPct: integer('progress_pct'),
  progressText: text('progress_text'),
  target: jsonb('target').$type<Record<string, unknown>>().notNull(),
  errorMessage: text('error_message'),
  details: jsonb('details').$type<Record<string, unknown>>(),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
  clearedAt: timestamp('cleared_at', { withTimezone: true }),
  parentTaskId: varchar('parent_task_id', { length: 36 }),
}, (table) => [
  // Drizzle's index DSL doesn't model partial indexes; the migration
  // (0090_tasks.sql) declares the partial indexes directly. These are
  // covering indexes used by the schema dump only.
  index('tasks_user_updated_idx').on(table.userId, table.updatedAt),
  index('tasks_tenant_updated_idx').on(table.tenantId, table.updatedAt),
  index('tasks_parent_idx').on(table.parentTaskId),
]);

export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;

// ─── Node-health monitor (migration 0092) ────────────────────────────────────
//
// Persistent state for the 5-min node-health reconciler. See
// backend/src/modules/node-health/scheduler.ts for the writer +
// notification-throttling logic.
const stringArray = customType<{ data: string[]; driverData: string }>({
  dataType() { return 'text[]'; },
  toDriver(v: string[]) {
    // Postgres array literal: {a,b,c} with quoting on items containing commas/quotes.
    return '{' + v.map((s) => '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"').join(',') + '}';
  },
  fromDriver(v: unknown) {
    if (Array.isArray(v)) return v as string[];
    if (typeof v !== 'string' || v.length === 0) return [];
    const inner = v.replace(/^\{|\}$/g, '');
    if (inner === '') return [];
    return inner.split(',').map((s) => s.replace(/^"|"$/g, '').replace(/\\"/g, '"').replace(/\\\\/g, '\\'));
  },
});

export const nodeHealthState = pgTable('node_health_state', {
  nodeName: text('node_name').primaryKey(),
  ready: boolean('ready').notNull().default(true),
  pressures: stringArray('pressures').notNull().default(sql`'{}'::text[]`),
  csiDriversPresent: integer('csi_drivers_present').notNull().default(0),
  csiDriversExpected: integer('csi_drivers_expected').notNull().default(0),
  csiDriversMissing: stringArray('csi_drivers_missing').notNull().default(sql`'{}'::text[]`),
  evictionsLastHour: integer('evictions_last_hour').notNull().default(0),
  diskUsedPct: numeric('disk_used_pct', { precision: 5, scale: 2 }),
  severity: varchar('severity', { length: 16 }).notNull().default('normal'),
  lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
  observedAt: timestamp('observed_at', { withTimezone: true }).notNull().defaultNow(),
  // Kernel bootID (status.nodeInfo.bootID). A CHANGE is proof of a reboot; a
  // kubelet restart or a NotReady flap leaves it alone. Migration 0107.
  bootId: text('boot_id'),
  // Did a "rebooting" notice go out for the CURRENT boot? Lets the startup
  // notification say whether the operator was warned — a single-node control
  // plane usually cannot announce its own shutdown.
  rebootAnnounced: boolean('reboot_announced').notNull().default(false),
  // When the node left Ready for the outage in progress; NULL while Ready. The
  // startup notice's downtime starts here. Migration 0161.
  downSince: timestamp('down_since', { withTimezone: true }),
  // Outbound TCP 25/465/587 as the node's security-probe measured them, judged
  // (NodeOutboundMail in api-contracts). NULL = no check reported. Migration 0175.
  outboundMail: jsonb('outbound_mail').$type<import('@insula/api-contracts').NodeOutboundMail>(),
});

export type NodeHealthState = typeof nodeHealthState.$inferSelect;
export type NewNodeHealthState = typeof nodeHealthState.$inferInsert;

/**
 * One row per tenant database: its last backup attempt and its last good one
 * (migration 0187). Written after every bundle from its `database_dumps`
 * summary (database-backup-status/recorder.ts); read by the stale-backup sweep
 * and by both panels. `subjectKey` is the deployment id, or 'sqlite' for
 * SQLite files on the tenant volume.
 */
export const databaseBackupStatus = pgTable('database_backup_status', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  subjectKey: varchar('subject_key', { length: 64 }).notNull(),
  databaseName: text('database_name').notNull(),
  deploymentId: varchar('deployment_id', { length: 36 }),
  deploymentName: varchar('deployment_name', { length: 255 }).notNull(),
  engine: varchar('engine', { length: 32 }),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }).notNull(),
  lastAttemptBundleId: varchar('last_attempt_bundle_id', { length: 64 }).notNull(),
  /** 'dumped' | 'degraded' | 'failed' (CHECK in the migration). */
  lastStatus: varchar('last_status', { length: 16 }).notNull(),
  lastError: text('last_error'),
  lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
  lastSuccessBundleId: varchar('last_success_bundle_id', { length: 64 }),
  lastSuccessSizeBytes: bigint('last_success_size_bytes', { mode: 'number' }),
  staleSince: timestamp('stale_since', { withTimezone: true }),
  alertedAt: timestamp('alerted_at', { withTimezone: true }),
  /** When this database last caused an overdue alert; survives the episode (migration 0188). */
  lastAlertedAt: timestamp('last_alerted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.subjectKey, table.databaseName] }),
  index('database_backup_status_stale_idx').on(table.staleSince).where(sql`stale_since IS NOT NULL`),
]);

// Migration 0133 — per-tenant resource-saturation EPISODES.
//
// One row per (tenant, resource); `level` is a column so warning→critical is a
// transition inside one episode instead of a second row that can never clear.
// Replaces an hour-bucketed dedupe key that re-announced a sustained condition
// 24 times a day to both the operator and the tenant, and never sent an
// all-clear. See the migration for the measurement.
//
// `cleared_at IS NULL` is the open-episode predicate; cleared rows are a short
// audit tail, GC'd at 30 days like `mailbox_quota_events`.
export const tenantSaturationEvents = pgTable('tenant_saturation_events', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  /** 'CPU' | 'memory' | 'storage' — the label the notification renders. */
  resource: varchar('resource', { length: 16 }).notNull(),
  /** 'warning' | 'critical'. */
  level: varchar('level', { length: 16 }).notNull(),
  usedPct: integer('used_pct').notNull(),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }).notNull().defaultNow(),
  /** Drives the reminder ladder (1h → 6h → daily). Reset to 1 on escalation. */
  notifyCount: integer('notify_count').notNull().default(1),
  clearedAt: timestamp('cleared_at', { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.resource] }),
  index('tenant_saturation_events_open_idx').on(table.tenantId),
]);

/**
 * Tenant workload availability episodes + the auto-heal audit trail
 * (migration 0135).
 *
 * The observation nothing else made: a Deployment with `spec.replicas > 0` and
 * `availableReplicas < spec.replicas`. A production tenant sat exactly there
 * for 18h38m while namespace-integrity (which audits only MISSING objects), the
 * Bound PVC, the `attached/healthy` Longhorn volume and the Ready node all read
 * clean. Both dashboards render from THIS table so the two panels cannot
 * disagree about whether a tenant is up.
 *
 * `firstSeenAt` is the hysteresis — the row is written on first observation, but
 * neither the healer nor the dashboards act until the condition outlives the
 * grace window. A rollout, an image pull and a node reboot all look like "down"
 * for a few seconds and none of them is a fault.
 */
export const tenantWorkloadHealthEvents = pgTable('tenant_workload_health_events', {
  tenantId: varchar('tenant_id', { length: 36 })
    .notNull()
    .references(() => tenants.id, { onDelete: 'cascade' }),
  /** Deployment name. Tenant namespaces are single-tenant, so this is unique. */
  workload: varchar('workload', { length: 253 }).notNull(),
  namespace: varchar('namespace', { length: 63 }).notNull(),
  desiredReplicas: integer('desired_replicas').notNull(),
  availableReplicas: integer('available_replicas').notNull().default(0),
  /** volume_attach | quota_rejected | unschedulable | image | crash | unknown */
  reason: varchar('reason', { length: 32 }).notNull().default('unknown'),
  /** The kubelet/ReplicaSet message `reason` was derived from, truncated. */
  detail: text('detail'),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull().defaultNow(),
  healAttempts: integer('heal_attempts').notNull().default(0),
  lastHealAt: timestamp('last_heal_at', { withTimezone: true }),
  lastHealError: text('last_heal_error'),
  /** Set when a heal attempt was followed by the workload coming back. */
  healedAt: timestamp('healed_at', { withTimezone: true }),
  lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
  notifyCount: integer('notify_count').notNull().default(0),
  /** Set when the workload is available again, however it recovered. */
  clearedAt: timestamp('cleared_at', { withTimezone: true }),
  /** The group key its down alert went out under (`node:<name>` | `tenant:<id>`); set once. */
  announcedGroup: varchar('announced_group', { length: 300 }),
  /** The outage start that alert reported. */
  announcedSince: timestamp('announced_since', { withTimezone: true }),
  /** When its "running again" was announced; NULL on a cleared, announced episode = still due. */
  recoveryNotifiedAt: timestamp('recovery_notified_at', { withTimezone: true }),
  /** Seconds it was available between the breaks of this episode; the grace window counts downtime only (0201). */
  upBetweenSeconds: integer('up_between_seconds').notNull().default(0),
  /** When the current break began (a relapse restarts it); NULL on older rows = first_seen_at (0201). */
  downSince: timestamp('down_since', { withTimezone: true }),
  /** When this episode's own "workloads down" last reached an operator / the tenant (0201). */
  toldAdminAt: timestamp('told_admin_at', { withTimezone: true }),
  toldTenantAt: timestamp('told_tenant_at', { withTimezone: true }),
}, (table) => [
  primaryKey({ columns: [table.tenantId, table.workload] }),
  index('tenant_workload_health_open_idx').on(table.tenantId),
  index('tenant_workload_health_first_seen_idx').on(table.firstSeenAt),
]);

export type TenantWorkloadHealthEvent = typeof tenantWorkloadHealthEvents.$inferSelect;
export type NewTenantWorkloadHealthEvent = typeof tenantWorkloadHealthEvents.$inferInsert;

export type TenantSaturationEvent = typeof tenantSaturationEvents.$inferSelect;
export type NewTenantSaturationEvent = typeof tenantSaturationEvents.$inferInsert;

// Distinct node memory events (kernel SystemOOM on a node, kubelet pod
// evictions) recorded by the node-health reconciler for the admin UI +
// categorized admin notifications (migration 0074, operator decision
// ). dedupe_key = k8s event uid + aggregation count, so a
// re-observed (aggregated) event lands once per occurrence. Pruned to a
// 30-day window on each reconcile tick.
export const nodeMemoryEvents = pgTable('node_memory_events', {
  id: varchar('id', { length: 36 }).primaryKey().default(sql`gen_random_uuid()`),
  dedupeKey: text('dedupe_key').notNull().unique(),
  kind: varchar('kind', { length: 16 }).notNull(), // 'system-oom' | 'pod-evicted' | 'container-oom' (0075)
  nodeName: text('node_name').notNull(),
  namespace: text('namespace'),
  podName: text('pod_name'),
  systemWorkload: boolean('system_workload').notNull().default(false),
  // What actually happened (0142) — nodeMemoryEventCauseSchema in api-contracts.
  cause: varchar('cause', { length: 32 }),
  message: text('message').notNull().default(''),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type NodeMemoryEventRow = typeof nodeMemoryEvents.$inferSelect;
export type NewNodeMemoryEventRow = typeof nodeMemoryEvents.$inferInsert;

// ─── Operator-managed trusted upstream proxies (migration 0020) ──────────────
//
// CIDRs whose X-Forwarded-For chain is honored by nginx (admin-panel +
// tenant-panel) and Traefik (entryPoints forwardedHeaders.trustedIPs).
// Materialised by cluster-trusted-proxy-reconciler — see
// backend/src/modules/cluster-trusted-proxies/reconciler.ts.
export const clusterTrustedProxyRanges = pgTable('cluster_trusted_proxy_ranges', {
  // The migration uses uuid + gen_random_uuid() at the DB layer; the
  // Drizzle column is varchar(36) (codebase convention — see users.id,
  // tenants.id, etc.) so callers receive the canonical text form.
  id: varchar('id', { length: 36 }).primaryKey().default(sql`gen_random_uuid()`),
  cidr: text('cidr').notNull(),
  description: text('description').notNull().default(''),
  // 'system' | 'bootstrap' | 'operator' — see migration 0020 comment.
  source: text('source').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  createdBy: varchar('created_by', { length: 36 }),
});

export type ClusterTrustedProxyRange = typeof clusterTrustedProxyRanges.$inferSelect;
export type NewClusterTrustedProxyRange = typeof clusterTrustedProxyRanges.$inferInsert;

// ─────────────────────────────────────────────────────────────────────────────
// Mail drift items (migration 0032). Persisted drift state surfaced by
// stalwart-principals-sync — platform_db rows whose corresponding Stalwart
// entry has vanished (typical cause: a failed mail-stack failover prior to
// the fixes).
//
// Pre-migration behaviour: log.warn only. Operationally invisible.
// Post-migration: admin notification + UI alert + per-item "Recreate empty"
// action (the snapshot-restore action is a separate future PR).
//
// See migration 0032_mail_drift_items.sql for column semantics.
export const mailDriftItems = pgTable('mail_drift_items', {
  id: varchar('id', { length: 36 }).primaryKey(),
  kind: varchar('kind', { length: 16 }).notNull(),
  expectedName: varchar('expected_name', { length: 255 }).notNull(),
  expectedStalwartId: varchar('expected_stalwart_id', { length: 64 }),
  platformRowId: varchar('platform_row_id', { length: 36 }).notNull(),
  firstDetectedAt: timestamp('first_detected_at').notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at').notNull().defaultNow(),
  resolvedAt: timestamp('resolved_at'),
  resolvedVia: varchar('resolved_via', { length: 32 }),
  notes: text('notes'),
});

export type MailDriftItem = typeof mailDriftItems.$inferSelect;
export type NewMailDriftItem = typeof mailDriftItems.$inferInsert;

// ─────────────────────────────────────────────────────────────────────────────
// W9 / ADR-045 — platform-migration registry (migration 0047).
//
// CLUSTER-migration registry: TypeScript platform-migrations applied at backend
// startup by platform-upgrades/registry/runner.ts. DISTINCT from the
// __platform_migrations SQL schema tracker (db/migrate.ts). One row per applied
// platform-migration; the runner reads this to compute the pending set.
export const platformMigrations = pgTable('platform_migrations', {
  // Stable, order-bearing id, e.g. '0001_record_baseline'. Renaming a shipped
  // migration is forbidden (ci-migration-idempotency.sh).
  id: text('id').primaryKey(),
  // CalVer the migration first shipped in (e.g. '2026.6.1').
  version: text('version').notNull(),
  // sha256 of the migration source at apply time → drift detection (WARN).
  checksum: text('checksum').notNull(),
  appliedAt: timestamp('applied_at', { withTimezone: true }).notNull().defaultNow(),
  durationMs: integer('duration_ms').notNull().default(0),
});

export type PlatformMigrationRow = typeof platformMigrations.$inferSelect;
export type NewPlatformMigrationRow = typeof platformMigrations.$inferInsert;

// Versioned cluster facts (k3s/calico/longhorn/platform) recorded by the W9
// baseline platform-migration. Key/value so new keys need no schema change.
export const platformBaselines = pgTable('platform_baselines', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  // Where the value was read from (e.g. 'k8s-node', 'config'). Nullable.
  source: text('source'),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export type PlatformBaselineRow = typeof platformBaselines.$inferSelect;
export type NewPlatformBaselineRow = typeof platformBaselines.$inferInsert;

// Per-upgrade rollback manifest (ADR-045 W16). One row captured BEFORE each
// applied platform upgrade: the Flux ref to roll back to + the Longhorn rescue
// snapshots taken for the data-restore path. `platform-ops rollback` reads the
// most recent `captured` row.
export const platformUpgradeSnapshots = pgTable('platform_upgrade_snapshots', {
  id: uuid('id').primaryKey().defaultRandom(),
  fromVersion: text('from_version'), // installed version before the upgrade
  toVersion: text('to_version').notNull(), // target version
  gitRepository: text('git_repository').notNull(), // the Flux source re-pinned
  // The ref to roll BACK to (the source's ref before the upgrade): {tag?|branch?|commit?}.
  previousRef: jsonb('previous_ref').$type<Record<string, string>>().notNull(),
  // Longhorn rescue snapshots for the destructive data-restore path:
  //   [{ volumeName, namespace, pvcName, snapshotName }]
  rescueSnapshots: jsonb('rescue_snapshots').$type<Array<Record<string, string>>>().notNull().default(sql`'[]'::jsonb`),
  status: text('status').notNull().default('captured'), // captured | rolled-back
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export type PlatformUpgradeSnapshotRow = typeof platformUpgradeSnapshots.$inferSelect;
export type NewPlatformUpgradeSnapshotRow = typeof platformUpgradeSnapshots.$inferInsert;

/**
 * ADR-064: one platform upgrade, recorded as a run in three steps (migration 0154).
 * `nodes` is the last per-node view the run recorded — what the progress view and
 * the history show once the cluster has moved on.
 */
export const platformUpgradeRuns = pgTable('platform_upgrade_runs', {
  id: uuid('id').primaryKey().defaultRandom(),
  fromVersion: text('from_version'),
  toVersion: text('to_version').notNull(),
  mode: text('mode').notNull().default('manual'), // manual | auto
  status: text('status').notNull().default('running'), // running | succeeded | failed | cancelled | rolled-back
  step: text('step').notNull().default('prepare-nodes'), // prepare-nodes | update-services | finish | upgrade-kubernetes | done
  /** ADR-064 §8: the k3s version the opt-in Kubernetes step takes the cluster to (null = no such step). */
  kubernetesVersion: text('kubernetes_version'),
  excludedNodes: jsonb('excluded_nodes').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  nodes: jsonb('nodes').$type<Array<Record<string, unknown>>>().notNull().default(sql`'[]'::jsonb`),
  message: text('message'),
  initiatedBy: varchar('initiated_by', { length: 36 }).references(() => users.id, { onDelete: 'set null' }),
  startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
  stepStartedAt: timestamp('step_started_at', { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp('finished_at', { withTimezone: true }),
});

export type PlatformUpgradeRunRow = typeof platformUpgradeRuns.$inferSelect;
export type NewPlatformUpgradeRunRow = typeof platformUpgradeRuns.$inferInsert;

// ─── Monitoring / SLO alerting (ADR-051 phase 3) ──────────────────────────────

// Live alert state per rule — the evaluator (modules/monitoring) is the
// only writer. Severity-transition semantics + the 24h re-fire throttle
// mirror node_health_state.
// One row per (rule, SUBJECT) — not per rule.
//
// This was keyed by rule_id alone, which made it structurally impossible to
// say WHICH object an alert was about: "a certificate is not Ready" with no
// way to record that cert A is broken while cert B is fine. Combined with
// rules that aggregated their labels away, every alert in the system was
// anonymous. `subject_key` is the rule's subjectLabels rendered stably
// (empty string for genuinely cluster-wide rules); `subject_labels` keeps
// the raw label set so the panel can render and link to the object.
export const alertState = pgTable('alert_state', {
  ruleId: varchar('rule_id', { length: 100 }).notNull(),
  subjectKey: varchar('subject_key', { length: 512 }).notNull().default(''),
  subjectLabels: jsonb('subject_labels').$type<Record<string, string>>().notNull().default({}),
  state: varchar('state', { length: 16 }).notNull(), // firing | resolved
  severity: varchar('severity', { length: 16 }).notNull(), // warning | critical
  since: timestamp('since', { withTimezone: true }).notNull().defaultNow(),
  lastValue: doublePrecision('last_value'),
  lastNotifiedAt: timestamp('last_notified_at', { withTimezone: true }),
  lastEvaluatedAt: timestamp('last_evaluated_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.ruleId, table.subjectKey] }),
}));
export type AlertStateRow = typeof alertState.$inferSelect;

// Single-row lease for the 60s evaluator — conditional-UPDATE claim so
// exactly ONE of the HA platform-api replicas evaluates per minute
// (same pattern as backup_schedules.last_fired_at).
export const monitoringEvaluatorLease = pgTable('monitoring_evaluator_lease', {
  id: varchar('id', { length: 16 }).primaryKey(), // always 'evaluator'
  lastRunAt: timestamp('last_run_at', { withTimezone: true }),
});

// Operator overrides for the in-code rule pack: threshold tweak and/or
// disable. The pack itself ships with each release (modules/monitoring/
// rules.ts) — overrides deliberately can't add NEW rules.
export const monitoringRuleOverrides = pgTable('monitoring_rule_overrides', {
  ruleId: varchar('rule_id', { length: 100 }).primaryKey(),
  threshold: doublePrecision('threshold'),
  enabled: boolean('enabled').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  updatedBy: varchar('updated_by', { length: 36 }),
});
export type MonitoringRuleOverrideRow = typeof monitoringRuleOverrides.$inferSelect;

// ─── AI agents (MCP) ──────────────────────────────────────────────────────────
// OAuth clients registered dynamically (RFC 7591) by MCP clients, the pending
// authorizations a user approves on the consent page, the connections those
// approvals become (admin or tenant panel, 8 h at most, refreshable), and the
// bearer tokens agents present — OAuth (1 h, under a connection) and personal
// access tokens. Secrets are stored as SHA-256 hashes only. See modules/mcp.

export const mcpOauthClients = pgTable('mcp_oauth_clients', {
  id: varchar('id', { length: 64 }).primaryKey(),
  name: varchar('name', { length: 200 }).notNull(),
  redirectUris: text('redirect_uris').array().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
});

export const mcpOauthRequests = pgTable('mcp_oauth_requests', {
  id: varchar('id', { length: 64 }).primaryKey(),
  clientId: varchar('client_id', { length: 64 }).notNull()
    .references(() => mcpOauthClients.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  state: text('state'),
  codeChallenge: varchar('code_challenge', { length: 128 }).notNull(),
  resource: text('resource').notNull(),
  requestedScopes: text('requested_scopes').array().notNull(),
  /** Set once the user decided; the code is the hash of what the client got. */
  userId: varchar('user_id', { length: 36 }).references(() => users.id, { onDelete: 'cascade' }),
  grantedScopes: text('granted_scopes').array(),
  codeHash: varchar('code_hash', { length: 64 }),
  codeUsedAt: timestamp('code_used_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('mcp_oauth_requests_code_hash_idx').on(table.codeHash),
]);

/**
 * One approved agent: the consent page's answer, for the admin panel's MCP
 * endpoint or a tenant panel's. Ends at `expiresAt` (8 h after approval) or
 * when revoked, taking every token issued under it along.
 */
export const mcpConnections = pgTable('mcp_connections', {
  id: varchar('id', { length: 36 }).primaryKey(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  /** Set for audience 'tenant': the tenant the approving user belongs to. */
  tenantId: varchar('tenant_id', { length: 36 }).references(() => tenants.id, { onDelete: 'cascade' }),
  clientId: varchar('client_id', { length: 64 }).notNull().references(() => mcpOauthClients.id, { onDelete: 'cascade' }),
  audience: varchar('audience', { length: 10 }).notNull(), // 'admin' | 'tenant'
  name: varchar('name', { length: 200 }).notNull(),
  scopes: text('scopes').array().notNull(),
  resource: text('resource').notNull(),
  refreshTokenHash: varchar('refresh_token_hash', { length: 64 }).notNull(),
  /** The refresh token this one replaced; presenting it again revokes the connection. */
  previousRefreshHash: varchar('previous_refresh_hash', { length: 64 }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('mcp_connections_refresh_hash_idx').on(table.refreshTokenHash),
  index('mcp_connections_previous_refresh_hash_idx').on(table.previousRefreshHash),
  index('mcp_connections_user_idx').on(table.userId),
  index('mcp_connections_tenant_idx').on(table.tenantId),
]);

export const mcpTokens = pgTable('mcp_tokens', {
  id: varchar('id', { length: 36 }).primaryKey(),
  kind: varchar('kind', { length: 10 }).notNull(), // 'pat' | 'oauth'
  tokenHash: varchar('token_hash', { length: 64 }).notNull(),
  prefix: varchar('prefix', { length: 24 }).notNull(),
  userId: varchar('user_id', { length: 36 }).notNull().references(() => users.id, { onDelete: 'cascade' }),
  clientId: varchar('client_id', { length: 64 }).references(() => mcpOauthClients.id, { onDelete: 'cascade' }),
  /** OAuth tokens: the connection they were issued under. */
  connectionId: varchar('connection_id', { length: 36 }).references(() => mcpConnections.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 200 }).notNull(),
  scopes: text('scopes').array().notNull(),
  resource: text('resource'),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (table) => [
  uniqueIndex('mcp_tokens_token_hash_idx').on(table.tokenHash),
  index('mcp_tokens_user_idx').on(table.userId),
  index('mcp_tokens_connection_idx').on(table.connectionId),
]);
