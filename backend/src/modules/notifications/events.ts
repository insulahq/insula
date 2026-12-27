/**
 * Phase 3 of tenant-panel email parity round 2: typed notification
 * event helpers.
 *
 * Each helper takes a minimal payload shape, resolves the tenant's
 * notification recipients via getTenantNotificationRecipients, and
 * fans out the pre-formatted notification. Call-sites never build
 * titles/messages by hand — they pass domain data and let the
 * helper produce consistent wording, types, and resource tags.
 *
 * Rationale: notification copy and severity levels should be owned
 * by this module so we can change them in one place. The ecosystem
 * (mailboxes service, DKIM scheduler, IMAPSync runner, email-domains
 * service) should only know about the *event*, not the presentation.
 */

import { emitEvent, type EmitResult } from './dispatcher/dispatch.js';
import { getProviderForCategoryEmail } from './providers/service.js';
import type { Database } from '../../db/index.js';
import { EMAIL_DOMAIN_RESOURCE } from './action-path.js';

/**
 * Phase 1 of the notification-system rewrite: every legacy event
 * helper ALSO calls the categorised dispatcher so the new
 * notification_deliveries audit log accumulates rows. The legacy
 * notifyUsers path is preserved so behaviour doesn't regress on
 * call-sites that read the `notifications` table directly.
 *
 * Failures from emitEvent are swallowed — the existing helpers were
 * fire-and-forget and we don't want to change that contract.
 */
async function dispatchSafe(
  db: Database,
  categoryId: string,
  scope: Parameters<typeof emitEvent>[1]['scope'],
  variables: object,
  tenantId?: string,
  extraOpts?: {
    readonly dedupeKey?: string;
    readonly externalRecipients?: readonly string[];
    /** See EmitEventOptions.externalRecipientsOptedIn — opt-in address lists only. */
    readonly externalRecipientsOptedIn?: boolean;
    /** What the event is ABOUT, when that differs from the scope. */
    readonly resourceType?: string;
    readonly resourceId?: string;
    /** See EmitEventOptions.tenantScopedContent. */
    readonly tenantScopedContent?: boolean;
    /** See EmitEventOptions.externalOnly. */
    readonly externalOnly?: boolean;
  },
): Promise<EmitResult | null> {
  try {
    return await emitEvent(db, {
      categoryId,
      scope,
      variables: { ...variables } as Record<string, unknown>,
      tenantId,
      dedupeKey: extraOpts?.dedupeKey,
      externalRecipients: extraOpts?.externalRecipients,
      externalRecipientsOptedIn: extraOpts?.externalRecipientsOptedIn,
      resourceType: extraOpts?.resourceType,
      resourceId: extraOpts?.resourceId,
      tenantScopedContent: extraOpts?.tenantScopedContent,
      externalOnly: extraOpts?.externalOnly,
    });
  } catch {
    // Legacy contract: never throw from an event helper.
    return null;
  }
}

/**
 * Did this dispatch reach anyone — on any channel, now or queued? False when
 * every recipient had already been told under the same dedupe key, when
 * nobody is subscribed, and when the dispatch failed.
 */
function toldSomeone(result: EmitResult | null): boolean {
  return (result?.perChannelStatuses ?? []).some((s) => s.status === 'sent' || s.status === 'queued');
}

/**
 * What one notice came to. `failed`: the dispatch itself threw — most often
 * the platform database being away — so nobody knows whether anyone was due a
 * copy, and sending it again under the same dedupe key is safe. `not-told`: it
 * ran, and nobody was due one (already told under the key, muted, nobody
 * subscribed).
 */
export type NoticeOutcome = 'told' | 'not-told' | 'failed';

function noticeOutcome(result: EmitResult | null): NoticeOutcome {
  if (result === null) return 'failed';
  return toldSomeone(result) ? 'told' : 'not-told';
}

// ──────────────────────────────────────────────────────────────────
// Mailbox limit reached — DELIBERATELY NOT A NOTIFICATION
// ──────────────────────────────────────────────────────────────────
//
// There was a `notifyTenantMailboxLimitReached` here. It is gone, and nothing
// should replace it. Operator decision.
//
// It fired synchronously from the tenant's OWN failed click: `createMailbox`
// rejects with 409 CLIENT_MAILBOX_LIMIT_REACHED, carrying the limit, the
// current count and the remediation, which the panel renders on the spot. The
// mailbox page already shows the used/quota bar, and the tenant cannot create
// another mailbox anyway. So the notification restated — by EMAIL — a number
// the user was looking at, about an action they had just taken and already
// seen fail.
//
// That is the general shape to avoid: a notification fired from a request path
// about a rejection the caller can already see is noise by construction. It
// also made the platform's own report-intake reconciler mail every capped
// tenant every 5 minutes, because a retrying caller re-triggered it forever.

// ──────────────────────────────────────────────────────────────────
// DKIM key rotated
// ──────────────────────────────────────────────────────────────────

export interface DkimRotatedPayload {
  readonly emailDomainId: string;
  readonly domainName: string;
  readonly selector: string;
}

/**
 * Fire when the DKIM rotation scheduler rolls a new key for a
 * tenant's email domain. Info level — no action required from the
 * tenant but they should know the key material changed.
 */
export async function notifyTenantDkimRotated(
  db: Database,
  tenantId: string,
  payload: DkimRotatedPayload,
): Promise<void> {
  await dispatchSafe(db, 'tenant.mail_event', { kind: 'tenant', tenantId }, {
    // "DKIM" and "selector" are terms for whoever runs a mail server, not for
    // the person who owns the domain. What the tenant needs to know is that
    // the thing proving their mail is genuine was replaced, and that they do
    // not have to do anything.
    subsystem: 'Email signing key',
    objectLabel: payload.domainName,
    detail:
      'The cryptographic key that proves mail from this domain is genuine was replaced automatically. '
      + 'Mail keeps flowing throughout — receivers pick up the new key from DNS.',
    severityLabel: 'replaced',
    recommendedAction: 'Nothing to do — the platform manages this key for you.',
    items: [],
  }, tenantId);
}

// ──────────────────────────────────────────────────────────────────
// IMAPSync terminal state
// ──────────────────────────────────────────────────────────────────

// Note: we accept 'completed' as an alias for 'succeeded' so the
// helper remains friendly to future code / tests that use either
// wording. The IMAPSync reconciler uses 'succeeded' as the terminal
// success state.
export type ImapsyncTerminalStatus = 'succeeded' | 'completed' | 'failed' | 'cancelled';

export interface ImapsyncTerminalPayload {
  readonly jobId: string;
  /**
   * The mailbox being migrated INTO — the only thing a tenant needs to
   * identify this notification, and the thing it did not carry.
   *
   * Required. The old payload had no mailbox at all, so the subject was built
   * from the job id: `objectLabel: \`job ${jobId}\``. The dispatcher then
   * resolved that id against tenants, users, mailboxes and domains, matched
   * none of them (it is a JOB id), and substituted its placeholder — leaving
   * the tenant with "IMAPSync migration: job (unnamed)".
   */
  readonly mailboxAddress: string;
  /** Where the mail is being copied FROM, for context. */
  readonly sourceHost?: string;
  readonly status: ImapsyncTerminalStatus;
  readonly messagesTransferred?: number;
  readonly errorMessage?: string;
}

function isTerminal(status: string): status is ImapsyncTerminalStatus {
  return (
    status === 'succeeded'
    || status === 'completed'
    || status === 'failed'
    || status === 'cancelled'
  );
}

/**
 * Fire when an IMAPSync migration job reaches a terminal state.
 * No-op for non-terminal statuses so the caller can blindly pipe
 * every status transition through this helper.
 */
export async function notifyTenantImapsyncTerminal(
  db: Database,
  tenantId: string,
  payload: ImapsyncTerminalPayload,
): Promise<void> {
  if (!isTerminal(payload.status)) return;

  // No recipient pre-check. Resolving recipients here and bailing when the
  // list is empty is what made the old path invisible: the dispatcher owns
  // scope resolution, records the event either way, and can reach audiences
  // (like a mailbox owner) that have no user row to resolve at all.
  // No hand-derived `title` or `type` any more: the template builds the
  // subject and the category supplies the severity. Those two locals existed
  // only because the legacy path had nowhere else to put them.
  // Plain language, on purpose. "IMAPSync" is the name of the tool the
  // platform happens to shell out to; a tenant migrating their mail from an
  // old host has never heard it and gains nothing from it. What they want is
  // WHICH mailbox, whether it worked, and how much moved.
  const outcomeLabel = (() => {
    if (payload.status === 'succeeded' || payload.status === 'completed') return 'finished';
    if (payload.status === 'failed') return 'failed';
    return 'was cancelled';
  })();

  const detail = (() => {
    if (payload.status === 'succeeded' || payload.status === 'completed') {
      const count = payload.messagesTransferred ?? 0;
      return count === 1
        ? '1 message was copied across.'
        : `${count} messages were copied across.`;
    }
    if (payload.status === 'failed') {
      return payload.errorMessage
        ? `The error was: ${payload.errorMessage}`
        : 'Open the migration on your Email page to see what went wrong.';
    }
    return 'It was stopped before it finished, so some mail may not have been copied.';
  })();

  // Every key written as `name: value`, never shorthand and never a
  // conditional spread. The variable-contract guard reads the payload keys out
  // of this literal with `^\s*(\w+):` — shorthand (`detail,`) and a spread
  // (`...(x ? { y } : {})`) are both invisible to it, so it reported three
  // variables as supplied by nobody. `sourceLabel` is undefined rather than
  // absent when there is no source host; the template guards it with
  // `{{#if sourceLabel}}`, which treats undefined as absent, so nothing
  // renders as "(copying from )".
  await dispatchSafe(db, 'tenant.mailbox_migration', { kind: 'tenant', tenantId }, {
    mailboxAddress: payload.mailboxAddress,
    outcomeLabel: outcomeLabel,
    detail: detail,
    sourceLabel: payload.sourceHost,
    recommendedAction: payload.status === 'failed'
      ? 'You can start the migration again from the Email page once the problem is fixed.'
      : '',
  }, tenantId);
}

// ──────────────────────────────────────────────────────────────────
// Email bootstrap confirmation
// ──────────────────────────────────────────────────────────────────

export interface EmailBootstrappedPayload {
  readonly emailDomainId: string;
  readonly domainName: string;
}

/**
 * Fire when a tenant enables email on a domain for the first time.
 * Success level — confirms a tenant-initiated action.
 */
export async function notifyTenantEmailBootstrapped(
  db: Database,
  tenantId: string,
  payload: EmailBootstrappedPayload,
): Promise<void> {
  await dispatchSafe(db, 'tenant.mail_event', { kind: 'tenant', tenantId }, {
    subsystem: 'Email hosting',
    objectLabel: payload.domainName,
    detail: 'Email hosting is now active for this domain.',
    severityLabel: 'enabled',
    recommendedAction: 'Create mailboxes and configure DNS from the tenant panel Mail page.',
    items: [],
  }, tenantId);
}

// ──────────────────────────────────────────────────────────────────
// Webmail cert / provisioning failure
// ──────────────────────────────────────────────────────────────────
//
// Round-4 Phase 2 review HIGH-2: notifyTenantWebmailCertFailed was
// removed as a dead code path. The previous behaviour was to fire
// an "error" notification whenever ensureRouteCertificate threw —
// but in dev (and any environment using HTTP-01 ACME without real
// DNS propagation) this was a false alarm because the Ingress was
// still created without TLS and serving HTTP. The new
// `webmail_status` column on `email_domains` tracks the lifecycle
// in a way the UI can render directly without the noise.
//
// If a future iteration adds a real "webmail provisioning broke
// in a way the user must manually fix" path, re-add the helper
// here and call it from the corresponding error branch in
// ensureWebmailIngress.

// ──────────────────────────────────────────────────────────────────
// Phase 1 categorised event helpers
// ──────────────────────────────────────────────────────────────────
//
// Thin wrappers around emitEvent that bake in the category id +
// recipient scope so call-sites pass only their domain payload.

export interface SubscriptionChangedPayload {
  readonly tenantName?: string;
  readonly oldPlanName?: string;
  readonly newPlanName?: string;
}
export async function notifyTenantSubscriptionChanged(
  db: Database,
  tenantId: string,
  payload: SubscriptionChangedPayload = {},
): Promise<void> {
  await dispatchSafe(db, 'subscription.changed', { kind: 'tenant', tenantId }, payload, tenantId);
}

export interface SubscriptionRenewedPayload {
  readonly tenantName?: string;
  readonly newExpiresAt: string;
}
/**
 * Fire when a tenant's subscription_expires_at advances past its
 * previous value — admin manual renewal today, auto-renewal worker
 * tomorrow. The category is informational (non-mandatory).
 */
export async function notifyTenantSubscriptionRenewed(
  db: Database,
  tenantId: string,
  payload: SubscriptionRenewedPayload,
): Promise<void> {
  await dispatchSafe(db, 'subscription.renewed', { kind: 'tenant', tenantId }, payload, tenantId);
}

export interface SubscriptionExpiryPayload {
  readonly tenantName?: string;
  readonly expiresAt: string;
  readonly daysUntilExpiry?: number;
}
/**
 * The `dedupeKey` argument lets the scheduler call this from a daily
 * cron without flooding the tenant inbox — the dispatcher silently
 * skips when the same key has fired for this recipient in the last 30
 * days. Format the key as
 *   `subscription-expiry:<tenantId>:<daysOut>:<expiryDate>`
 * so that each (tenant, warning slot, expiry slot) emits at most once.
 */
export async function notifyTenantSubscriptionExpiry(
  db: Database,
  tenantId: string,
  payload: SubscriptionExpiryPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(
    db,
    'subscription.expiry_warning',
    { kind: 'tenant', tenantId },
    payload,
    tenantId,
    { dedupeKey },
  );
}

export interface SubAccountAddedPayload {
  readonly tenantName?: string;
  readonly subAccountEmail: string;
}
export async function notifyTenantSubAccountAdded(
  db: Database,
  tenantId: string,
  payload: SubAccountAddedPayload,
): Promise<void> {
  await dispatchSafe(db, 'account.sub_account_added', { kind: 'tenant', tenantId }, payload, tenantId);
}

export async function notifyTenantPasswordChanged(
  db: Database,
  userId: string,
): Promise<void> {
  // No `userName` here on purpose. This passed `userName: userId` — a raw id
  // as the display name, which would have rendered "Hi 3fd54013-…" had it ever
  // been called. The dispatcher resolves the recipient's real name per
  // recipient, which is the only place that knows who is being addressed.
  await dispatchSafe(db, 'security.password_changed', { kind: 'user', userId }, {});
}

// `notifyTenantSuspiciousActivity` and its payload lived here.
//
// Removed (operator decision). It had templates on every channel
// and no caller, because nothing on the platform defines "suspicious".
// Detecting it means choosing a security policy — is a new source IP
// suspicious? a new user-agent? a new country? — and the wrong choice either
// cries wolf at every coffee-shop login or stays silent through a real
// takeover. A source that can never fire is worse than none, because it reads
// as coverage.

export interface TenantCertificatePayload {
  readonly hostname: string;
  readonly errorMessage?: string;
  readonly expiresAt?: string;
}

/**
 * Success has no error to report.
 *
 * `tls.certificate_issued` used to reuse TenantCertificatePayload, which
 * carries `errorMessage` — so the variable-contract guard correctly flagged a
 * field collected for a category whose template can never render it. A shared
 * interface across success and failure hides exactly that: the emitter looks
 * like it supplies something meaningful and the reader never sees it.
 */
export interface TenantCertificateIssuedPayload {
  readonly hostname: string;
  readonly expiresAt?: string;
}

/**
 * TLS issuance failed for a tenant hostname.
 *
 * Both audiences get told: the tenant because their visitors are the
 * ones seeing the browser warning and the usual cause (DNS not pointed
 * at the platform yet) is theirs to fix, the operator because a
 * platform-side cause (a broken DNS-01 solver, an exhausted ACME rate
 * limit) is invisible to the tenant.
 */
export async function notifyTenantCertificateFailed(
  db: Database,
  tenantId: string,
  payload: TenantCertificatePayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'tls.certificate_failed', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export async function notifyTenantCertificateIssued(
  db: Database,
  tenantId: string,
  payload: TenantCertificateIssuedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'tls.certificate_issued', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

/** A wildcard could not be issued; per-hostname certs are standing in. */
export async function notifyTenantCertificateFallback(
  db: Database,
  tenantId: string,
  payload: TenantCertificatePayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'tls.certificate_fallback', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface AdminCertIssuanceFailedPayload {
  readonly certSubject: string;
  readonly tenantName?: string;
  readonly errorMessage?: string;
}
export async function notifyAdminCertIssuanceFailed(
  db: Database,
  payload: AdminCertIssuanceFailedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cert_issuance_failed', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminCertExpiringPayload {
  readonly certSubject: string;
  readonly expiresAt: string;
}
export async function notifyAdminCertExpiring(
  db: Database,
  payload: AdminCertExpiringPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cert_expiring', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminCertRenewalFailedPayload {
  readonly certSubject: string;
  readonly errorMessage?: string;
}
/**
 * `dedupeKey` is REQUIRED here, unlike most notifiers.
 *
 * It used to be optional, and the one caller omitted it while the
 * `cert_expiring` call fifteen lines above it passed one. A 21-second
 * Kubernetes API blackout on production then produced 29 of these in a single
 * second — one per domain. An optional parameter is exactly what made the
 * omission invisible in review, so the type now refuses it.
 */
export async function notifyAdminCertRenewalFailed(
  db: Database,
  payload: AdminCertRenewalFailedPayload,
  dedupeKey: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cert_renewal_failed', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminCertCheckUnavailablePayload {
  /** Plain-English name of what could not be reached. */
  readonly dependency: string;
  /** How many certificates were left unchecked. */
  readonly uncheckedCount: string;
  readonly detail: string;
  readonly recommendedAction: string;
}
/**
 * The platform could not CHECK its certificates — not a verdict on any one of
 * them. Raised once per outage, never per subject, and only once the failure
 * has survived a retry (the reconciler runs every 60 seconds, so a single blip
 * is over before an operator could read about it).
 */
export async function notifyAdminCertCheckUnavailable(
  db: Database,
  payload: AdminCertCheckUnavailablePayload,
  dedupeKey: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cert_check_unavailable', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminCertCheckResumedPayload {
  readonly dependency: string;
  /** How long checks were interrupted, already humanised. */
  readonly outageLabel: string;
  readonly certificateSummary: string;
}
/** Closes an `admin.cert_check_unavailable` warning. */
export async function notifyAdminCertCheckResumed(
  db: Database,
  payload: AdminCertCheckResumedPayload,
  dedupeKey: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cert_check_resumed', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminCertRecoveredPayload {
  readonly certSubject: string;
  readonly expiresAt: string;
  /** What it was doing before it recovered, in the operator's words. */
  readonly previousState: string;
}
/**
 * The closing half of a failure that was already reported.
 *
 * Two real wildcard issuance failures were each reported twice, the retry
 * succeeded, and nobody was told — so the newest word an operator had on
 * those domains stayed "failed" for weeks after they were fine. A failure
 * notification without a recovery notification teaches operators that alarms
 * mean nothing.
 */
export async function notifyAdminCertRecovered(
  db: Database,
  payload: AdminCertRecoveredPayload,
  dedupeKey: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cert_recovered', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminBackupFailedPayload {
  readonly backupName: string;
  readonly errorMessage?: string;
  /** What failed, one per entry (e.g. each tenant of a wave). Rendered as a list on every channel. */
  readonly items?: readonly string[];
}
/**
 * Resolves true when this call told someone. A caller that re-reports a
 * standing failure under one dedupe key gets false from the second call on.
 */
export async function notifyAdminBackupFailed(
  db: Database,
  payload: AdminBackupFailedPayload,
  dedupeKey?: string,
): Promise<boolean> {
  return toldSomeone(await dispatchSafe(db, 'admin.backup_failed', { kind: 'admin' }, { ...payload, items: payload.items ?? [] }, undefined, { dedupeKey }));
}

export interface AdminBackupTargetUnreachablePayload {
  readonly targetName: string;
  readonly errorMessage?: string;
}
export async function notifyAdminBackupTargetUnreachable(
  db: Database,
  payload: AdminBackupTargetUnreachablePayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.backup_target_unreachable', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminBackupStalePayload {
  /** namespace/name of the schedule that stopped producing backups. */
  readonly backupName: string;
  /** Consecutive SCHEDULED fires missed — not elapsed hours. */
  readonly missedFires: string;
  /** How long ago the last success was, already formatted (e.g. "92.4h"). */
  readonly lastSuccessAge: string;
  /** The cron the runs were expected on, so the count can be checked. */
  readonly schedule: string;
  readonly detail: string;
}
/**
 * A schedule that WAS producing backups and has stopped. Dedupe belongs to the
 * caller: the freshness sweep re-evaluates every tick and must not re-notify a
 * condition the operator has already been told about.
 */
export async function notifyAdminBackupStale(
  db: Database,
  payload: AdminBackupStalePayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.backup_stale', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminBackupNeverRunPayload {
  readonly backupName: string;
  readonly schedule: string;
  /** How long the schedule has existed without ever succeeding. */
  readonly configuredAge: string;
  readonly detail: string;
}
/**
 * A schedule that has NEVER succeeded. Separate from stale on purpose — see the
 * category comment in categories/seed.ts.
 */
export async function notifyAdminBackupNeverRun(
  db: Database,
  payload: AdminBackupNeverRunPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.backup_never_run', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminWalArchiveFailingPayload {
  readonly clusterName: string;
  /** pg_wal as a % of the data volume (e.g. "62"). */
  readonly pressurePercent: string;
  readonly reason?: string;
}
/**
 * Resolves true when the alert reached someone: a channel sent or queued it, or
 * it was a duplicate of one that already had. False when nothing went out
 * (rate limit, mutes, no recipients, a dispatch error). The caller only owes a
 * "recovered" notice for an alert that reached someone.
 */
export async function notifyAdminWalArchiveFailing(
  db: Database,
  payload: AdminWalArchiveFailingPayload,
  dedupeKey?: string,
): Promise<boolean> {
  const res = await dispatchSafe(db, 'admin.wal_archive_failing', { kind: 'admin' }, payload, undefined, { dedupeKey });
  return (res?.perChannelStatuses ?? []).some((s) => s.status === 'sent' || s.status === 'queued'
    || (s.status === 'skipped' && s.error === 'duplicate'));
}

export interface AdminWalArchiveRecoveredPayload {
  readonly clusterName: string;
  /** How long archiving failed, as the sentence reads it: "25 minutes". */
  readonly failedFor: string;
}
/** Closes an "archiving failing" alert. Sent only for a failure that alerted. */
export async function notifyAdminWalArchiveRecovered(
  db: Database,
  payload: AdminWalArchiveRecoveredPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.wal_archive_recovered', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminWalArchiveAutoDisabledPayload {
  readonly clusterName: string;
  readonly reason?: string;
}
export async function notifyAdminWalArchiveAutoDisabled(
  db: Database,
  payload: AdminWalArchiveAutoDisabledPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.wal_archive_auto_disabled', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

/**
 * Like `dispatchSafe`, but tells the caller whether the event actually went out.
 *
 * `dispatchSafe`'s body is `try { await emitEvent(...) } catch { }` — a bare,
 * UNLOGGED swallow, kept for a legacy contract that event helpers never throw.
 * That is tolerable for an ambient notification and not tolerable for an alert
 * whose entire purpose is that somebody finally gets told a tenant is down: a
 * template-rendering bug or a DB error on the notification tables would be
 * invisible, and the caller's rate-limit ladder slot would already be spent, so
 * the next attempt is deferred by up to a day.
 *
 * Still never throws — the caller decides what a failure means.
 */
/**
 * A dispatch that reports: `ok` = it ran (false = it threw, `error` says why);
 * `told` = it reached someone (a copy sent or queued) — false when every
 * recipient muted it, was rate-limited, had it already under the key, or
 * nobody is subscribed.
 */
export interface ReportedDispatch {
  readonly ok: boolean;
  readonly told?: boolean;
  readonly error?: string;
}

async function dispatchReporting(
  db: Database,
  categoryId: string,
  scope: Parameters<typeof emitEvent>[1]['scope'],
  variables: object,
  tenantId?: string,
  extraOpts?: {
    readonly dedupeKey?: string;
    /** The admin's "Notify tenant" unticked: the tenant is not told. */
    readonly suppressTenantNotification?: boolean;
  },
): Promise<ReportedDispatch> {
  try {
    const result = await emitEvent(db, {
      categoryId,
      scope,
      variables: { ...variables } as Record<string, unknown>,
      tenantId,
      dedupeKey: extraOpts?.dedupeKey,
      suppressTenantNotification: extraOpts?.suppressTenantNotification === true,
    });
    return { ok: true, told: toldSomeone(result) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[notifications] dispatch of '${categoryId}' FAILED: ${error}`);
    return { ok: false, error };
  }
}

/**
 * The tenant's account was archived. `keptUntil` is how long its backup is
 * kept, as the sentence reads it: "until January 18, 2027" or "with no end
 * date". Sent by the lifecycle hook (notify-on-transition.ts).
 */
export async function notifyTenantArchived(
  db: Database,
  tenantId: string,
  payload: { readonly keptUntil: string },
  opts: { readonly suppressTenantNotification?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'tenant.archived', { kind: 'tenant', tenantId }, {
    keptUntil: payload.keptUntil,
  }, tenantId, { suppressTenantNotification: opts.suppressTenantNotification });
}

/**
 * The tenant's account was restored from its archive. `mailboxNote` tells
 * restored mailboxes they need new passwords; undefined when it has none.
 */
export async function notifyTenantRestored(
  db: Database,
  tenantId: string,
  payload: { readonly mailboxNote?: string },
  opts: { readonly suppressTenantNotification?: boolean } = {},
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'tenant.restored', { kind: 'tenant', tenantId }, {
    mailboxNote: payload.mailboxNote,
  }, tenantId, { suppressTenantNotification: opts.suppressTenantNotification });
}

export interface TenantWorkloadsDownPayload {
  /** The workloads that are down, as the tenant would recognise them (e.g. "moodle"). Rendered as a list. */
  readonly workloads: readonly string[];
  readonly downSince: string;
  /** Plain-language cause, already translated out of kubelet-speak. */
  readonly reasonLabel: string;
}
/**
 * The tenant's own copy of "your site is not running". in-app only by default
 * (see the category seed): the operator is the one who can act, and they are
 * alerted on every channel by notifyAdminTenantWorkloadsDown at the same time.
 *
 * dedupeKey is per (tenant x workload x episode-start), so a multi-hour outage
 * announces itself once rather than on every 5-minute reconcile tick — the
 * mistake `tenant_saturation_events` was created to fix, where the dedupe key
 * embedded the current hour and the loop period was also an hour, so nothing
 * ever deduplicated.
 */
export async function notifyTenantWorkloadsDown(
  db: Database,
  tenantId: string,
  payload: TenantWorkloadsDownPayload,
  dedupeKey?: string,
): Promise<ReportedDispatch> {
  return dispatchReporting(db, 'tenant.workloads_down', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface TenantLifecycleNoticePayload {
  /** The date the tenant is given, as YYYY-MM-DD: nothing happens to it before. */
  readonly dueDate: string;
}

/**
 * The automatic archive/delete sweep's notice to a tenant: it will be archived
 * (or deleted) on `dueDate` (Platform → Tenant Lifecycle Hooks).
 *
 * It goes to the tenant's own admins, and by email to `contactAddresses` — the
 * account's contact addresses, which reach a tenant that has no user at all;
 * an address that is also one of those admins' gets one copy.
 *
 * The sweep acts on the date it gives here, so it has to know what became of
 * the message. `ok: false` — it could not be dispatched at all. `reached` —
 * how many copies are on their way to a person, or were sent before under the
 * same key; 0 means there was nobody to tell (no user and no address, the
 * category switched off, notifications disabled). The sweep does not count
 * such a notice. The operators' broadcast channel is not a person — and an
 * email is on its way to nobody while the platform has no mail provider to
 * send it through: it is queued all the same, and then fails.
 *
 * Never throws.
 */
export async function notifyTenantLifecycleNotice(
  db: Database,
  tenantId: string,
  step: 'archive' | 'delete',
  payload: TenantLifecycleNoticePayload,
  dedupeKey?: string,
  contactAddresses: readonly string[] = [],
): Promise<{ ok: boolean; reached: number; error?: string }> {
  const categoryId = step === 'archive' ? 'tenant.archive_scheduled' : 'tenant.deletion_scheduled';
  try {
    const result = await emitEvent(db, {
      categoryId,
      scope: { kind: 'tenant', tenantId },
      variables: { ...payload },
      tenantId,
      dedupeKey,
      externalRecipients: contactAddresses,
    });
    const onItsWay = result.perChannelStatuses.filter((s) => s.channel !== 'ntfy'
      && (s.status === 'queued' || s.status === 'sending' || s.status === 'sent' || (s.status === 'skipped' && s.error === 'duplicate')));
    // The same lookup the mail worker does when it comes to send. Unreadable
    // counts as "cannot": the sweep then tells again, which costs a repeat,
    // where the other mistake costs a tenant archived unannounced.
    const canMail = onItsWay.some((s) => s.channel === 'email')
      && await getProviderForCategoryEmail(db, categoryId).then((p) => !!p?.smtpHost, () => false);
    const reached = onItsWay.filter((s) => s.channel !== 'email' || canMail).length;
    return { ok: true, reached };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[notifications] dispatch of '${categoryId}' FAILED: ${error}`);
    return { ok: false, reached: 0, error };
  }
}

export interface TenantWorkloadDiskLimitPayload {
  /**
   * One item per restarted application, as the tenant names it, with the
   * limit it reached — e.g. "blog (2048Mi limit)". A list on every channel.
   */
  readonly workloads: readonly string[];
}
/**
 * The tenant's own copy of "the kubelet evicted your pod for exceeding its
 * local disk limit" (R37). Without it the limit looks like random restarts:
 * the replacement pod comes up healthy and the evicted record is filtered out
 * of the application's status. The admin side is the node memory-event alert.
 *
 * dedupeKey is per (tenant x hour): an application in an eviction loop is
 * announced once an hour, not once per restart.
 */
export async function notifyTenantWorkloadDiskLimit(
  db: Database,
  tenantId: string,
  payload: TenantWorkloadDiskLimitPayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'tenant.workload_disk_limit', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface AdminTenantWorkloadsDownPayload {
  /** The tenant — or "Tenants pinned to <node>" when that node being down is the cause. */
  readonly tenantName: string;
  /** The tenant's namespace; empty for a node outage (several tenants). */
  readonly namespace: string;
  /** One line per workload, or per tenant for a node outage. Rendered as a list. */
  readonly workloads: readonly string[];
  readonly downSince: string;
  readonly downMinutes: string;
  /** volume_attach | quota_rejected | unschedulable | image | crash | unknown */
  readonly reason: string;
  readonly reasonLabel: string;
  /** The kubelet / ReplicaSet message, truncated. */
  readonly detail?: string;
  /** "Auto-heal tried 1x and could not bring it back." / "…was not attempted…" */
  readonly healSummary: string;
  readonly lastHealError?: string;
  readonly recommendedAction: string;
}
/**
 * A tenant is down and automatic recovery could not fix it.
 *
 * This is the alert whose absence let a production tenant stay down for 18h38m
 * once: the PVC was Bound, the Longhorn volume `attached/healthy`, the
 * node Ready, nothing OOM-killed, namespace-integrity clean (it audits only
 * MISSING objects) — and the storage-lifecycle module emitted no notifications
 * at all. 571 consecutive kubelet mount rejections, and nobody was told.
 *
 * It fires only AFTER auto-heal has been tried and failed, so it always carries
 * `healAttempts` — an alert that cannot distinguish "we tried and could not fix
 * it" from "nothing ever ran" sends the operator to look in the wrong place.
 */
export async function notifyAdminTenantWorkloadsDown(
  db: Database,
  payload: AdminTenantWorkloadsDownPayload,
  dedupeKey?: string,
): Promise<ReportedDispatch> {
  return dispatchReporting(db, 'admin.tenant_workloads_down', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminTenantWorkloadsRecoveredPayload {
  /** The tenant — or "Tenants pinned to <node>", the way the outage was reported. */
  readonly tenantName: string;
  /** What is running again. Rendered as a list. */
  readonly workloads: readonly string[];
  readonly downSince: string;
  readonly downMinutes: string;
}
/**
 * The half the workloads-down alert never had: it is over. On production
 * a tenant came back two minutes after "auto-heal failed" and
 * the operator was told nothing more. Only for episodes that had alerted.
 */
export async function notifyAdminTenantWorkloadsRecovered(
  db: Database,
  payload: AdminTenantWorkloadsRecoveredPayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'admin.tenant_workloads_recovered', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminTenantDatabaseAccessPayload {
  readonly count: string;
  /** "Tenant — instance (engine): what failed", one per instance. Rendered as a list. */
  readonly tenantList: readonly string[];
}
/**
 * The platform lost its administrator login to tenant database instances
 * (db-admin-reconciler.ts). True when it reached someone — the caller records
 * the alert, and owes a "restored" notice, only then.
 */
export async function notifyAdminTenantDatabaseAccessLost(
  db: Database,
  payload: AdminTenantDatabaseAccessPayload,
  dedupeKey: string,
): Promise<boolean> {
  const res = await dispatchReporting(db, 'admin.tenant_database_access_lost', { kind: 'admin' }, payload, undefined, { dedupeKey });
  return res.ok;
}

/** Closes a "login lost" alert. Sent only for an incident that alerted. */
export async function notifyAdminTenantDatabaseAccessRestored(
  db: Database,
  payload: AdminTenantDatabaseAccessPayload,
  dedupeKey: string,
): Promise<void> {
  await dispatchReporting(db, 'admin.tenant_database_access_restored', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface TenantWorkloadsRecoveredPayload {
  /** What is running again. Rendered as a list. */
  readonly workloads: readonly string[];
  readonly downSince: string;
}
/** The tenant's copy of "it is running again", after a "not running" notice. */
export async function notifyTenantWorkloadsRecovered(
  db: Database,
  tenantId: string,
  payload: TenantWorkloadsRecoveredPayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'tenant.workloads_recovered', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface AdminDatabaseBackupStalePayload {
  /**
   * One item per database whose last good backup is older than the schedule
   * allows: tenant, instance, database, when it last backed up (or "never")
   * and why the last attempt failed. Rendered as a list.
   */
  readonly databases: readonly string[];
  readonly databaseCount: string;
  readonly tenantCount: string;
  /** The scheduled run they had no good backup in, as "YYYY-MM-DD HH:MM UTC". */
  readonly missedRun: string;
}
/**
 * Tenant databases with no good backup for longer than the schedule allows.
 *
 * Every bundle recorded its dumps' outcome on itself and nothing read it: a
 * production tenant's databases failed to dump every night for at least two
 * weeks while every bundle said `completed`. One notification per sweep lists
 * every newly overdue database; `tenantId` is passed only when they all belong
 * to one tenant, so the link opens that tenant instead of the fleet page.
 */
export async function notifyAdminDatabaseBackupStale(
  db: Database,
  tenantId: string | undefined,
  payload: AdminDatabaseBackupStalePayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'admin.database_backup_stale', { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface AdminDatabaseBackupRecoveredPayload {
  /** The databases backed up again, each with when. Rendered as a list. */
  readonly databases: readonly string[];
  readonly databaseCount: string;
}
/** The end of a stale-backup alert. Sent only for episodes that alerted. */
export async function notifyAdminDatabaseBackupRecovered(
  db: Database,
  tenantId: string | undefined,
  payload: AdminDatabaseBackupRecoveredPayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'admin.database_backup_recovered', { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface TenantDatabaseBackupStalePayload {
  /** The tenant's overdue databases, each with its last good backup and what went wrong. Rendered as a list. */
  readonly databases: readonly string[];
  /** The scheduled run they had no good backup in. */
  readonly missedRun: string;
}
/** The tenant's own copy: these databases of yours have no recent backup. */
export async function notifyTenantDatabaseBackupStale(
  db: Database,
  tenantId: string,
  payload: TenantDatabaseBackupStalePayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'tenant.database_backup_stale', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface TenantDatabaseBackupRecoveredPayload {
  /** The tenant's databases backed up again. Rendered as a list. */
  readonly databases: readonly string[];
}
/** The tenant's copy of "backed up again", after an overdue notice. */
export async function notifyTenantDatabaseBackupRecovered(
  db: Database,
  tenantId: string,
  payload: TenantDatabaseBackupRecoveredPayload,
  dedupeKey: string,
): Promise<{ ok: boolean; error?: string }> {
  return dispatchReporting(db, 'tenant.database_backup_recovered', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface AdminNodeDownPayload {
  readonly nodeName: string;
}
export async function notifyAdminNodeDown(
  db: Database,
  payload: AdminNodeDownPayload,
  dedupeKey?: string,
): Promise<NoticeOutcome> {
  return noticeOutcome(await dispatchSafe(db, 'admin.node_down', { kind: 'admin' }, payload, undefined, { dedupeKey }));
}

export interface AdminNodeShuttingDownPayload {
  readonly nodeName: string;
}
export interface AdminTenantAutoRepinnedPayload {
  readonly tenantName: string;
  readonly strandedOn: string;
}
/**
 * An HA-tier tenant was unpinned from an offline node so it could reschedule.
 * Warning, not info: nothing is broken, but the operator's explicit placement
 * decision was overridden by the platform and they need to know. dedupeKey is
 * per (tenant x node) so a multi-tick outage notifies once.
 */
export async function notifyAdminTenantAutoRepinned(
  db: Database,
  payload: AdminTenantAutoRepinnedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.tenant_auto_repinned', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

/**
 * The kubelet reported a graceful shutdown (category id `admin.node_rebooting`
 * kept: preferences and mutes are stored against it). Not called a reboot: the
 * platform cannot know whether the server will come back until it does.
 * Best-effort by nature: on a single-node cluster the API server is drained
 * with the node, so this often cannot be sent at all —
 * `admin.node_startup_complete` is the one that always arrives. dedupeKey is
 * the node's "going down" key (nodeDownDedupeKey), shared with
 * `admin.node_down`: one outage, one going-down notice.
 */
export async function notifyAdminNodeShuttingDown(
  db: Database,
  payload: AdminNodeShuttingDownPayload,
  dedupeKey?: string,
): Promise<NoticeOutcome> {
  return noticeOutcome(await dispatchSafe(db, 'admin.node_rebooting', { kind: 'admin' }, payload, undefined, { dedupeKey }));
}

export interface AdminNodeStartupCompletePayload {
  readonly nodeName: string;
  /** Approximate outage, pre-rendered ("6m 50s"). Overstates by up to one tick. */
  readonly downtimeText: string;
  /** " at 14:32 UTC" or "" — leading space included so the sentence reads. */
  readonly bootedAtText: string;
  /** Says whether the shutdown was announced; explains the gap when it wasn't. */
  readonly announcementNote: string;
}
/**
 * A node finished booting and is Ready. Keyed on the kubelet's bootID, so it
 * fires once per real reboot and never for a NotReady flap. dedupeKey is per
 * (node x bootID).
 */
export async function notifyAdminNodeStartupComplete(
  db: Database,
  payload: AdminNodeStartupCompletePayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.node_startup_complete', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminNodeBackOnlinePayload {
  readonly nodeName: string;
  /** Pre-rendered ("1m 10s"): from leaving Ready to Ready again. */
  readonly downtimeText: string;
  /** "11:59 UTC" */
  readonly downAtText: string;
  /** "12:00 UTC" */
  readonly backAtText: string;
  /** Whether it rebooted, as far as is known — a sentence. */
  readonly bootNote: string;
}
/**
 * The all-clear for a "down" notice: the node is Ready again on the SAME boot
 * (node-health/back-online.ts). A return on a new boot is the startup notice
 * instead. dedupeKey is per (node × boot × day the outage began).
 */
export async function notifyAdminNodeBackOnline(
  db: Database,
  payload: AdminNodeBackOnlinePayload,
  dedupeKey?: string,
): Promise<NoticeOutcome> {
  return noticeOutcome(await dispatchSafe(db, 'admin.node_back_online', { kind: 'admin' }, payload, undefined, { dedupeKey }));
}

export interface AdminNodeJoinedPayload {
  readonly nodeName: string;
  /** "server" or "worker". */
  readonly nodeRole: string;
  /** Every address the Node publishes, each labelled internal/external. */
  readonly addresses: string;
  /** Kubelet version, e.g. "v1.31.4+k3s1". */
  readonly k8sVersion: string;
  /** Whether, and until when, health alerts for the node are held (join grace). */
  readonly graceNote: string;
  /** The Node object's creationTimestamp (ISO) — when it registered. */
  readonly occurredAt: string;
}
/**
 * A node registered with the cluster — for the first time, or again after it
 * had been removed. Detected from the persisted inventory (nodes/lifecycle.ts),
 * so a platform-api restart does not re-announce existing nodes. dedupeKey is
 * per (node x Node object), i.e. once per registration.
 */
export async function notifyAdminNodeJoined(
  db: Database,
  payload: AdminNodeJoinedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.node_joined', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminNodeRemovedPayload {
  readonly nodeName: string;
  /** "server" or "worker", as last recorded. */
  readonly nodeRole: string;
  /** The public address(es) last recorded for the node. */
  readonly addresses: string;
  /** How the removal was seen, and what (if anything) to do about it. */
  readonly removalDetail: string;
}
/**
 * A node that was in the inventory is no longer registered with Kubernetes —
 * deleted from the admin panel, or seen missing from a SUCCESSFUL Node list (a
 * failed list call never counts). Claimed on `cluster_nodes.removed_at`, so it
 * fires once per removal across replicas and restarts.
 */
export async function notifyAdminNodeRemoved(
  db: Database,
  payload: AdminNodeRemovedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.node_removed', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminTenantPlacementPayload {
  /** One tenant's name, or "N tenants". */
  readonly summary: string;
  /** One item per tenant: what happened, where it was, where it is. Rendered as a list. */
  readonly details: readonly string[];
  /** What to do about it. */
  readonly guidance: string;
}
/**
 * Longhorn salvaged one or more tenant volumes (every replica failed, the
 * volume was remounted and the workloads restarted). One notification per
 * reconciler pass, claimed by the insert of the event rows; `tenantId` only
 * when it concerns exactly one tenant, so the link lands on that tenant.
 */
export async function notifyAdminTenantStorageFailover(
  db: Database,
  payload: AdminTenantPlacementPayload,
  tenantId: string | undefined,
  dedupeKey: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.tenant_storage_failover', { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

/**
 * One or more tenants have been away from their primary node for longer than
 * the hysteresis window. Claimed per misplacement episode on
 * `tenant_placement_state.notified_at`.
 */
export async function notifyAdminTenantMisplaced(
  db: Database,
  payload: AdminTenantPlacementPayload,
  tenantId: string | undefined,
  dedupeKey: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.tenant_misplaced', { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface AdminNodeMemoryEventPayload {
  readonly nodeName: string;
  /**
   * What happened, for the subject — e.g. "Tenant pods evicted (node disk
   * pressure)" or "Node ran out of memory (kernel OOM killer)". Built from the
   * events themselves, so the subject can never name a different event class
   * than the body (it used to say "memory pressure" for container OOM kills).
   */
  readonly headline: string;
  /** One item per affected pod (and the node's own OOM). Rendered as a list. */
  readonly summary: readonly string[];
  /** What to do about it. */
  readonly advice: string;
}
/**
 * Node memory events: kernel SystemOOM and kubelet evictions. SystemOOM or a
 * SYSTEM eviction dispatches critical; tenant-only evictions dispatch warning.
 * Container OOM kills are NOT node events and never come here — see
 * notifyAdminTenantOom / notifyAdminSystemPodOom. Caller supplies an
 * hour-scoped dedupeKey so a sustained incident notifies at most once per
 * node/class/hour (the category rate limits back-stop bursts).
 */
export async function notifyAdminNodeMemoryEvents(
  db: Database,
  severity: 'critical' | 'warning',
  payload: AdminNodeMemoryEventPayload,
  dedupeKey?: string,
): Promise<void> {
  const categoryId = severity === 'critical'
    ? 'admin.node_memory_event_critical'
    : 'admin.node_memory_event_warning';
  await dispatchSafe(db, categoryId, { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminSecurityHardeningDriftPayload {
  readonly nodeName: string;
  readonly driftSummary?: string;
}
export async function notifyAdminSecurityHardeningDrift(
  db: Database,
  payload: AdminSecurityHardeningDriftPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.security_hardening_drift', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminSloAlertPayload {
  readonly ruleId: string;
  readonly ruleName: string;
  /** Maps to the admin.slo_alert_<severity> category on firing. */
  readonly severity: 'critical' | 'warning';
  readonly description?: string;
  readonly value?: string;
  /**
   * WHICH object is affected, rendered for humans — e.g.
   * `certificate=wildcard-tls namespace=tenant-acme`.
   *
   * Absent only for genuinely cluster-wide rules. Before this existed the
   * admin got "Certificate not Ready" with no way to tell which
   * certificate, in which namespace, for which tenant — the alert named a
   * symptom and nothing else.
   */
  readonly subject?: string;
  /** Raw labels behind `subject`, so surfaces can link to the object. */
  readonly subjectLabels?: Record<string, string>;
}
/**
 * Fire when an SLO monitoring rule (ADR-051 evaluator) transitions to
 * firing. The evaluator owns the 24h re-notify throttle via
 * alert_state.lastNotifiedAt, so callers normally omit dedupeKey.
 */
export async function notifyAdminSloAlertFiring(
  db: Database,
  payload: AdminSloAlertPayload,
  dedupeKey?: string,
): Promise<void> {
  const categoryId = payload.severity === 'critical'
    ? 'admin.slo_alert_critical'
    : 'admin.slo_alert_warning';
  await dispatchSafe(db, categoryId, { kind: 'admin' }, payload, undefined, { dedupeKey });
}

/** Fire when a previously-firing SLO monitoring rule recovers. */
export async function notifyAdminSloAlertResolved(
  db: Database,
  payload: AdminSloAlertPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.slo_alert_resolved', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

// ── R4/R6 PR 4: outbound-mail protection ───────────────────────────────────

export interface AdminSubscriptionsExpiringPayload {
  readonly tenantCount: string;
  readonly horizonDays: string;
  /** Rendered as a list on every channel. */
  readonly tenantList: readonly string[];
  readonly occurredAt: string;
}
/**
 * Subscriptions approaching expiry, aggregated for the operator.
 *
 * The tenant-facing warning has existed since Phase 4; the operator, who has
 * to chase the renewal, was never told at all. One notification per run rather
 * than one per tenant per slot — the fleet view is a list, not a stream.
 */
export async function notifyAdminSubscriptionsExpiring(
  db: Database,
  payload: AdminSubscriptionsExpiringPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.subscriptions_expiring', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface TenantResourceSaturationPayload {
  readonly resource: string;
  readonly usedPct: string;
  readonly used: string;
  readonly limit: string;
  readonly unit: string;
  readonly occurredAt: string;
}
/**
 * A tenant resource crossed its warning or critical threshold.
 *
 * The operator has always been told (admin.tenant_resource_saturation_*). The
 * TENANT — the only party who can delete files or upgrade the plan — was not,
 * because the event was given exactly one audience when it was built. This is
 * the other half.
 */
export async function notifyTenantResourceSaturation(
  db: Database,
  tenantId: string,
  level: 'warning' | 'critical',
  payload: TenantResourceSaturationPayload,
  dedupeKey?: string,
): Promise<void> {
  const categoryId = level === 'critical'
    ? 'tenant.resource_saturation_critical'
    : 'tenant.resource_saturation_warning';
  await dispatchSafe(db, categoryId, { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

export interface ResourceRecoveredPayload {
  readonly resource: string;
  readonly usedPct: string;
  readonly used: string;
  readonly limit: string;
  readonly unit: string;
  readonly occurredAt: string;
  /** "3 hours" — how long the episode ran, so the close has a shape. */
  readonly durationText: string;
}
/**
 * A tenant resource episode ended.
 *
 * The counterpart to the two above, and the reason they can now be quiet: an
 * alert that simply STOPS is indistinguishable from an alerting path that
 * broke. Sent once, when usage falls back below the warning threshold minus
 * hysteresis.
 */
export async function notifyTenantResourceRecovered(
  db: Database,
  tenantId: string,
  payload: ResourceRecoveredPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(
    db,
    'tenant.resource_saturation_recovered',
    { kind: 'tenant', tenantId },
    payload,
    tenantId,
    { dedupeKey },
  );
}

export interface AdminEmailQuotaPayload {
  readonly tenantLabel: string;
  /** The sending domain at its limit — the limits are per domain. */
  readonly domain: string;
  /** When the mail it holds is retried, e.g. "00:00 UTC (YYYY-MM-DD)". */
  readonly releasesAt: string;
  readonly window: string;
  readonly used: string;
  readonly limit: string;
  readonly percent: string;
  readonly occurredAt: string;
  /** The accounts that actually sent — "a@x (48), b@x (5)". */
  /** Rendered as a list on every channel. */
  readonly topSenders: readonly string[];
}
/**
 * A tenant saturated its sending limit.
 *
 * The mirror image of the gap above: this event was built tenant-only, so the
 * operator never learned that a tenant was hammering the limit — which is the
 * shape of both a compromised account and a platform-wide deliverability risk.
 */
export async function notifyAdminEmailQuotaExceeded(
  db: Database,
  payload: AdminEmailQuotaPayload,
  dedupeKey?: string,
  /**
   * The tenant this is ABOUT. Not the scope — the notification goes to
   * operators — but the subject, so the row carries a resource and the links
   * point at that tenant instead of the tenant LIST, which shows no sending
   * limits at all. Production's copy of this alert linked to /tenants.
   */
  subjectTenantId?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.email_quota_exceeded', { kind: 'admin' }, payload, undefined, {
    dedupeKey,
    resourceType: subjectTenantId ? 'tenant' : undefined,
    resourceId: subjectTenantId,
  });
}

export interface MailboxQuotaPayload {
  readonly mailboxAddress: string;
  readonly tenantName: string;
  readonly percent: string;
  readonly usedMb: string;
  readonly quotaMb: string;
  readonly occurredAt: string;
}

/**
 * A mailbox crossed a storage threshold.
 *
 * TWO audiences, which is the whole point. The tenant admin gets it in their
 * panel and by email; the mailbox owner — who has NO platform account and is
 * therefore invisible to every user-id-based resolver in the system — is
 * mailed directly at the mailbox address. That second binding is why the old
 * implementation notified nobody: it resolved recipients from `mailbox_access`,
 * a table with zero rows platform-wide.
 */
export async function notifyMailboxQuotaThreshold(
  db: Database,
  tenantId: string,
  mailboxAddress: string,
  payload: MailboxQuotaPayload,
  opts: { readonly exceeded: boolean; readonly dedupeKey?: string },
): Promise<void> {
  await dispatchSafe(
    db,
    opts.exceeded ? 'mailbox.quota_exceeded' : 'mailbox.quota_threshold',
    { kind: 'tenant', tenantId },
    payload,
    tenantId,
    { dedupeKey: opts.dedupeKey, externalRecipients: [mailboxAddress] },
  );
}

/**
 * The shared shape for subsystem operational events.
 *
 * Identity-first on purpose: which subsystem, which object, what happened,
 * when, and what to do. The ~20 raw `db.insert(notifications)` call sites this
 * replaces built a title and a message by hand and named the object only when
 * the author happened to interpolate it — and carried no category, so they
 * reached no template, no email, no preference gate and no delivery audit.
 */
export interface EscalationPayload {
  readonly count: string;
  readonly ageHours: string;
  /** One item per unread title. Rendered as a list on every channel. */
  readonly summary: readonly string[];
}
/**
 * Action notifications that went unread past the deadline.
 *
 * Escalates to the OPERATOR because they are the party who can act when the
 * recipient has not. Fires once per notification — `notifications.escalated_at`
 * enforces that, because an escalation that repeats every tick becomes the
 * noise it was built to cut through.
 */
export async function notifyAdminEscalation(
  db: Database,
  payload: EscalationPayload,
  dedupeKey?: string,
  opts: { readonly tenantScopedContent?: boolean } = {},
): Promise<void> {
  await dispatchSafe(db, 'admin.notification_escalated', { kind: 'admin' }, payload, undefined, {
    dedupeKey,
    tenantScopedContent: opts.tenantScopedContent,
  });
}

export interface DigestPayload {
  readonly itemCount: string;
  readonly summary: string;
  /** Newline-separated, for the plaintext channels. */
  readonly items: string;
  /** Pre-escaped `<ul>` markup, so the HTML email renders a real list. */
  readonly itemsHtml: string;
}
/**
 * The periodic digest itself.
 *
 * Emitted from the digest scheduler through the ORDINARY dispatch path, so it
 * gets a template, a delivery row and a retry like anything else. A digest
 * that bypassed the machinery would be a fourth delivery path with extra steps.
 *
 * Scope is `user`, not `tenant`: a digest is one person's batch.
 */
export async function notifyUserDigest(
  db: Database,
  userId: string,
  payload: DigestPayload,
): Promise<void> {
  await dispatchSafe(db, 'platform.digest', { kind: 'user', userId }, payload);
}

export interface OperationalEventPayload {
  readonly subsystem: string;
  /** The specific thing: a node name, a domain, a volume, a job id. */
  readonly objectLabel: string;
  /** One sentence of specifics, ending in a full stop. */
  readonly detail: string;
  readonly severityLabel: string;
  /** What the reader should do. Empty string when genuinely nothing. */
  readonly recommendedAction: string;
  /**
   * The individual things `detail` is about — failed checks, volumes, gates —
   * one per entry. Rendered as a list on every channel; never join them into
   * `detail`.
   */
  readonly items?: readonly string[];
}

/** The templates always reference `{{items}}`; an event about one thing passes none. */
function withItems(payload: OperationalEventPayload): OperationalEventPayload & { readonly items: readonly string[] } {
  return { ...payload, items: payload.items ?? [] };
}

const OPERATIONAL_CATEGORY = {
  storage: 'admin.storage_event',
  node: 'admin.node_event',
  database: 'admin.database_event',
  mail: 'admin.mail_event',
  platform: 'admin.platform_event',
  integrity: 'admin.tenant_integrity',
} as const;

export type OperationalSubsystem = keyof typeof OPERATIONAL_CATEGORY;

/**
 * Operator-facing subsystem event. `resourceType` names what the event is
 * about when the subsystem's category covers several things — it picks the
 * page the notification opens (action-path.ts `RESOURCE_PATHS`). Never throws:
 * a caller that must not lose the notice sends it again on `failed`.
 */
export async function notifyAdminOperationalEvent(
  db: Database,
  subsystem: OperationalSubsystem,
  payload: OperationalEventPayload,
  dedupeKey?: string,
  resourceType?: string,
): Promise<NoticeOutcome> {
  return noticeOutcome(await dispatchSafe(db, OPERATIONAL_CATEGORY[subsystem], { kind: 'admin' }, withItems(payload), undefined, { dedupeKey, resourceType }));
}

/** Tenant-facing domain-verification state. */
export async function notifyTenantDomainVerification(
  db: Database,
  tenantId: string,
  payload: OperationalEventPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'tenant.domain_verification', { kind: 'tenant', tenantId }, withItems(payload), tenantId, { dedupeKey });
}

/** Tenant-facing backup/restore outcome. */
export async function notifyTenantBackupEvent(
  db: Database,
  tenantId: string,
  payload: OperationalEventPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'tenant.backup_event', { kind: 'tenant', tenantId }, withItems(payload), tenantId, { dedupeKey });
}

export interface AdminClusterCapacityPayload {
  readonly level: string;
  /** The fullest node — the one whose commitment set `level`. */
  readonly nodeName: string;
  readonly nodePct: string;
  readonly clusterPct: string;
  readonly clusterDetail: string;
  readonly recommendedAction: string;
  readonly occurredAt: string;
}
/**
 * Cluster storage capacity crossed a threshold.
 *
 * Moved off the raw-insert path. It used to call
 * `db.insert(notifications)` directly, which reaches no template, no email, no
 * push, no preference gate and no delivery audit — and `category_id` is
 * nullable, so the row could not even be listed in the admin Sources screen.
 * The 80% warning and the 95% critical for every Longhorn node in the fleet
 * were in-app only, forever.
 */
export async function notifyAdminClusterCapacity(
  db: Database,
  payload: AdminClusterCapacityPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cluster_storage_capacity', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminCpuReservationPayload {
  readonly nodeName: string;
  readonly reservedPct: string;
  readonly usedPct: string;
  readonly freeCores: string;
  readonly slackSummary: string;
  readonly recommendedAction: string;
  readonly occurredAt: string;
}
/**
 * A node is reserved-full while running idle (ADR-062).
 *
 * The condition this reports went unalerted through a real incident: a tenant
 * lost ~90 seconds of service every ten minutes for over half an hour, and
 * every notification the platform could have sent was about something else.
 * Nothing watched the reserved-versus-used gap at all.
 *
 * Deliberately NOT fired on high reservation alone — a node that is reserved
 * AND busy is correctly provisioned, and alerting there would train operators
 * to dismiss this. `dedupeKey` is the node, so a persistent condition is one
 * ongoing alarm rather than one per reconcile tick.
 */
export async function notifyAdminCpuReservation(
  db: Database,
  payload: AdminCpuReservationPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.cluster_cpu_reservation', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface AdminMailboxQuotaFleetPayload {
  readonly mailboxCount: string;
  readonly tenantCount: string;
  /** Every affected mailbox with its tenant and contact, already formatted. */
  /** Rendered as a list on every channel. */
  readonly mailboxList: readonly string[];
  readonly occurredAt: string;
}
/**
 * The operator's view: ONE aggregated notification naming every mailbox at
 * 100%, its tenant and its contact.
 *
 * Replaces the `mail-mailbox-over-quota` SLO rule, which alerted on
 * `max(platform_mail_mailboxes_over_quota) > 0` — a single global counter with
 * `subjectLabels: []`, structurally incapable of naming a mailbox, a tenant or
 * a contact. A mailbox filling up is a tenant capacity event, not a platform
 * service-level objective.
 */
export async function notifyAdminMailboxQuotaFleet(
  db: Database,
  payload: AdminMailboxQuotaFleetPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.mailbox_quota_fleet', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface ScheduledTaskFailurePayload {
  readonly taskName: string;
  readonly errorMessage: string;
  /** The cron expression and the clock it is read on, e.g. `0 3 * * * (UTC)`. */
  readonly schedule: string;
  /**
   * Failed runs in a row, e.g. `2`; null for a single failure. Always present:
   * a variable left out is filled with a placeholder, which `{{#if}}` reads
   * as set — "failed on — runs in a row".
   */
  readonly failedRuns: string | null;
}
/**
 * A tenant's scheduled task (web cron) run failed.
 *
 * `tasks.scheduled_failure` shipped with templates on all three channels and
 * NO emitter anywhere — the cron scheduler recorded `lastRunStatus: 'failed'`
 * with the response body and told nobody. A tenant's nightly job could fail
 * every night indefinitely and the only trace was a column in the panel they
 * had to think to open.
 *
 * Dedupe per (job, day): a job on a 5-minute schedule that is broken would
 * otherwise send 288 notifications before breakfast.
 *
 * TWO audiences, like the mailbox-quota event: the tenant admins by scope (per
 * their own preferences), and the addresses a job opted into by address —
 * see cron-jobs/failure-email.ts, which also bounds how often those are mailed.
 * A job with "inform the tenant's admins" off (`informTenantAdmins: false`)
 * reaches only those addresses: the admins get nothing on any channel. They
 * used to get the panel notice and their own email regardless, so a job set
 * to mail only the operator kept emailing the client (seen on production).
 */
export async function notifyTenantScheduledTaskFailure(
  db: Database,
  tenantId: string,
  payload: ScheduledTaskFailurePayload,
  opts: {
    readonly dedupeKey?: string;
    readonly externalRecipients?: readonly string[];
    readonly informTenantAdmins?: boolean;
  } = {},
): Promise<void> {
  await dispatchSafe(
    db,
    'tasks.scheduled_failure',
    { kind: 'tenant', tenantId },
    payload,
    tenantId,
    // Each address was chosen on the job for exactly this event, so it is
    // skipped only when its account holder was actually emailed about it.
    {
      dedupeKey: opts.dedupeKey,
      externalRecipients: opts.externalRecipients,
      externalRecipientsOptedIn: true,
      externalOnly: opts.informTenantAdmins === false,
    },
  );
}

export interface TenantEmailQuotaPayload {
  /** The sending domain at its limit — the limits are per domain. */
  readonly domain: string;
  /** When the mail it holds is retried, e.g. "15:00 UTC". */
  readonly releasesAt: string;
  readonly window: 'hour' | 'day';
  readonly percent: string;
  readonly used: string;
  readonly limit: string;
  /** Which of the tenant's own accounts sent — they need this to find it. */
  /** Rendered as a list on every channel. */
  readonly topSenders: readonly string[];
}
/**
 * The resource of a tenant send-limit notification: the email domain, so its
 * link opens Email → Statistics with that domain picked (action-path.ts). A
 * domain that only sends through the relay has no email-domain row; the link
 * then opens the tab without a pick.
 */
function emailDomainResource(emailDomainId: string | null | undefined): { resourceType?: string; resourceId?: string } {
  return emailDomainId ? { resourceType: EMAIL_DOMAIN_RESOURCE, resourceId: emailDomainId } : {};
}
/** 80% crossing — the mail-events threshold evaluator owns dedupe. */
export async function notifyTenantEmailQuotaWarning(
  db: Database,
  tenantId: string,
  payload: TenantEmailQuotaPayload,
  emailDomainId?: string | null,
): Promise<void> {
  await dispatchSafe(db, 'tenant.email_quota_warning', { kind: 'tenant', tenantId }, payload, tenantId,
    emailDomainResource(emailDomainId));
}
/** 100% crossing. */
export async function notifyTenantEmailQuotaExceeded(
  db: Database,
  tenantId: string,
  payload: TenantEmailQuotaPayload,
  emailDomainId?: string | null,
): Promise<void> {
  await dispatchSafe(db, 'tenant.email_quota_exceeded', { kind: 'tenant', tenantId }, payload, tenantId,
    emailDomainResource(emailDomainId));
}

// ── Mail monitoring: send-limit saturation + blocklist ───────────

export interface AdminEmailAbusePayload {
  readonly tenantLabel: string;
  readonly domain: string;
  readonly rateLimited: string;
  readonly quotaRejected: string;
  readonly total: string;
  readonly window: string;
  readonly recommendedAction: string;
}
/**
 * A tenant is producing abnormal rate-limited / quota-rejected outbound
 * volume. `dedupeKey` (caller passes tenant+level+hour bucket) makes it
 * fire at most once per tenant/level/hour while the burst persists.
 */
export async function notifyAdminEmailSendingAbuse(
  db: Database,
  level: 'warning' | 'critical',
  payload: AdminEmailAbusePayload,
  dedupeKey?: string,
  /** The tenant this is about, so the link opens its Email tab. */
  subjectTenantId?: string,
): Promise<void> {
  const categoryId = level === 'critical'
    ? 'admin.email_abuse_critical'
    : 'admin.email_abuse_warning';
  await dispatchSafe(db, categoryId, { kind: 'admin' }, payload, undefined, {
    dedupeKey,
    resourceType: subjectTenantId ? 'tenant' : undefined,
    resourceId: subjectTenantId,
  });
}

export interface AdminMailBlocklistedPayload {
  readonly ip: string;
  readonly list: string;
  readonly severity: string;
  readonly lookupUrl?: string;
}
/**
 * A server-role sending IP is listed on a DNSBL. `dedupeKey` (caller
 * passes ip+list+day bucket) fires it at most once per (ip,list) per day
 * while the listing persists.
 */
export async function notifyAdminMailBlocklisted(
  db: Database,
  payload: AdminMailBlocklistedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.mail_blocklisted', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

export interface CustomDeploymentRolledBackPayload {
  readonly deploymentName: string;
  /** Digest that was pulled and failed to start. */
  readonly failedDigest: string;
  /** Digest restored, or 'none' when there was nothing to restore. */
  readonly restoredDigest: string;
  /**
   * Deep link to the deployment in the tenant panel.
   *
   * The email template has always rendered `{{panelUrl}}` as its call to
   * action and no caller ever supplied it, so under strict mode the bare
   * reference threw and the EMAIL leg of this notification could never be
   * delivered — a rolled-back deployment told the tenant nothing by mail.
   */
  readonly panelUrl?: string;
}
/**
 * An auto-update pulled a republished image that never became Ready, so the
 * platform restored the previous digest and switched auto-update OFF.
 *
 * The tenant MUST be told: their container silently changed underneath them,
 * it broke, and the automation they enabled is now disabled. Every one of
 * those three facts is something they would otherwise discover by accident.
 */
export async function notifyTenantCustomDeploymentRolledBack(
  db: Database,
  tenantId: string,
  payload: CustomDeploymentRolledBackPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(
    db,
    'tenant.custom_deployment_rolled_back',
    { kind: 'tenant', tenantId },
    payload,
    tenantId,
    { dedupeKey },
  );
}

export interface AdminMailHealthDegradedPayload {
  /** Operator-facing component name: 'pod' | 'JMAP API' | 'certificate' | … */
  readonly component: string;
  readonly mailHostname: string;
  /**
   * One sentence of specifics, ALREADY prefixed with a leading space (or ''):
   * templates have no conditionals, so an absent detail must render as nothing
   * rather than as a dangling separator.
   */
  readonly detail?: string;
  /** The failing sub-probes, one per entry. Rendered as a list on every channel. */
  readonly items: readonly string[];
  /** What it means for mail, one sentence (componentImpact) — not every component carries mail. */
  readonly impact: string;
  readonly panelUrl?: string;
}
/**
 * A mail-server health COMPONENT is failing (not merely warning).
 *
 * Until now the only mail signal that ever reached a notification channel was
 * a DNSBL listing: mail health itself was computed on demand for the admin
 * modal, and the periodic collector published Prometheus gauges only. So a
 * cluster could serve a self-signed certificate on 465/993, or have Stalwart
 * down entirely, and nothing told the operator on any configured channel.
 *
 * Callers pass a dedupeKey of `mail-health:<component>:<12h bucket>` so a
 * sustained outage alerts twice a day per component, not every pass.
 */
export async function notifyAdminMailHealthDegraded(
  db: Database,
  payload: AdminMailHealthDegradedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.mail_health_degraded', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

// ── Resource monitoring: per-tenant CPU/memory/storage saturation ─

export interface AdminTenantSaturationPayload {
  readonly tenantLabel: string;
  /** 'CPU' | 'memory' | 'storage' */
  readonly resource: string;
  readonly usedPct: string;
  readonly used: string;
  readonly limit: string;
  /** e.g. ' cores', ' GiB' — leading space kept so "4 GiB" renders cleanly. */
  readonly unit: string;
}
/**
 * A tenant crossed a warning/critical fraction of its CPU/memory/storage
 * allocation. `dedupeKey` (caller passes tenant+resource+level+hour bucket)
 * fires it at most once per tenant/resource/level/hour while sustained.
 */
export async function notifyAdminTenantResourceSaturation(
  db: Database,
  tenantId: string,
  level: 'warning' | 'critical',
  payload: AdminTenantSaturationPayload,
  dedupeKey?: string,
): Promise<void> {
  const categoryId = level === 'critical'
    ? 'admin.tenant_resource_saturation_critical'
    : 'admin.tenant_resource_saturation_warning';
  // tenantId tags the row so the admin notification deep-links to /tenants/<id>
  // (recipients stay admin-scoped — tenantId only sets resourceType/resourceId).
  await dispatchSafe(db, categoryId, { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface AdminTenantRecoveredPayload {
  readonly tenantLabel: string;
  readonly resource: string;
  readonly usedPct: string;
  readonly used: string;
  readonly limit: string;
  readonly unit: string;
  readonly durationText: string;
}
/**
 * A tenant's saturation episode closed. Fires once per episode, so the
 * operator's inbox shows a matched pair rather than a stream that stops for
 * an unknowable reason.
 */
export async function notifyAdminTenantResourceRecovered(
  db: Database,
  tenantId: string,
  payload: AdminTenantRecoveredPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(
    db,
    'admin.tenant_resource_saturation_recovered',
    { kind: 'admin' },
    payload,
    tenantId,
    { dedupeKey },
  );
}

// ── Container OOM kills (node-health/memory-event-notify.ts) ─────────────────

export interface AdminOomPayload {
  readonly tenantLabel: string;
  readonly podName: string;
  readonly containerName: string;
  readonly restartCount: string;
  /** Subject fragment from describeContainerKill() — what the evidence supports. */
  readonly killSummary: string;
  /** Body sentence from describeContainerKill(), including the remediation hint. */
  readonly killDetail: string;
}
/**
 * A tenant container was OOM-killed, or SIGKILLed for a cause that could not
 * be confirmed (the wording says which). `dedupeKey` (caller passes
 * tenant+pod+container+restartCount) fires once per distinct kill — a new kill
 * bumps restartCount and re-alerts; a still-Running-after-old-kill pod does not.
 */
export async function notifyAdminTenantOom(
  db: Database,
  tenantId: string | undefined,
  payload: AdminOomPayload,
  dedupeKey?: string,
): Promise<void> {
  // tenantId tags the row so the admin notification deep-links to /tenants/<id>.
  await dispatchSafe(db, 'admin.tenant_pod_oom', { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface AdminSystemPodOomPayload {
  /** The namespace, or "platform component in tenant \"X\"" for a platform-sized pod. */
  readonly component: string;
  readonly podName: string;
  readonly containerName: string;
  readonly nodeName: string;
  readonly restartCount: string;
  /** Subject fragment from describeContainerKill(). */
  readonly killSummary: string;
  /** Body sentence from describeContainerKill(), including the remediation hint. */
  readonly killDetail: string;
}
/**
 * A PLATFORM container — a system namespace, or a platform-sized pod in a
 * tenant namespace such as the file manager — was OOM-killed or SIGKILLed.
 * Its own category because a platform workload is sized by the platform: the
 * advice differs from a tenant's, and it was previously filed under the
 * node-memory categories it is not. One per kill (dedupeKey).
 */
export async function notifyAdminSystemPodOom(
  db: Database,
  payload: AdminSystemPodOomPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'admin.system_pod_oom', { kind: 'admin' }, payload, undefined, { dedupeKey });
}

// ── Custom deployment failure (CrashLoopBackOff / ImagePullBackOff / OOM) ────

export interface AdminCustomDeploymentFailedPayload {
  /** Tenant display name, resolved so the admin doesn't decode a namespace. */
  readonly tenantLabel: string;
  /** The custom deployment's name (what the tenant sees in their panel). */
  readonly deploymentName: string;
  /** Diagnostic reason, e.g. "app: CrashLoopBackOff — back-off restarting failed container". */
  readonly reason: string;
}
/**
 * A tenant custom deployment transitioned into `failed`. Before this the status
 * flipped to failed in the DB (with a diagnostic message) but nothing told the
 * operator — the container just restarted forever with no signal. `dedupeKey`
 * (deployment id + reason) fires once per distinct failure episode; a NEW reason
 * re-alerts, a still-failing-for-the-same-reason deployment does not.
 */
export async function notifyAdminCustomDeploymentFailed(
  db: Database,
  tenantId: string,
  payload: AdminCustomDeploymentFailedPayload,
  dedupeKey?: string,
): Promise<void> {
  // tenantId tags the row so the admin notification deep-links to /tenants/<id>.
  await dispatchSafe(db, 'admin.custom_deployment_failed', { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface TenantCustomDeploymentFailedPayload {
  /** The custom deployment's name, as the tenant's panel shows it. */
  readonly deploymentName: string;
  /** The reason the panel shows on the row (tenant-visible part only). */
  readonly reason: string;
}
/**
 * The tenant's half of notifyAdminCustomDeploymentFailed: their container went
 * into `failed`. Same transition, same dedupe scheme (one per deployment and
 * reason) — the tenant used to learn of it only from the Custom Containers tab.
 */
export async function notifyTenantCustomDeploymentFailed(
  db: Database,
  tenantId: string,
  payload: TenantCustomDeploymentFailedPayload,
  dedupeKey?: string,
): Promise<void> {
  await dispatchSafe(db, 'tenant.custom_deployment_failed', { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}

// ── Monthly bandwidth (BW-3): admin + tenant alerts at 80/90/100% ───────────

export interface AdminBandwidthPayload {
  readonly tenantLabel: string;
  readonly usedPct: string;
  readonly used: string;
  readonly limit: string;
}
export async function notifyAdminTenantBandwidth(
  db: Database,
  tenantId: string,
  level: 'warning' | 'critical',
  payload: AdminBandwidthPayload,
  dedupeKey?: string,
): Promise<void> {
  const categoryId = level === 'critical' ? 'admin.tenant_bandwidth_critical' : 'admin.tenant_bandwidth_warning';
  // tenantId tags the row so the admin notification deep-links to /tenants/<id>.
  await dispatchSafe(db, categoryId, { kind: 'admin' }, payload, tenantId, { dedupeKey });
}

export interface TenantBandwidthPayload {
  readonly usedPct: string;
  readonly used: string;
  readonly limit: string;
}
export async function notifyTenantBandwidth(
  db: Database,
  tenantId: string,
  level: 'warning' | 'critical',
  payload: TenantBandwidthPayload,
  dedupeKey?: string,
): Promise<void> {
  const categoryId = level === 'critical' ? 'tenant.bandwidth_exceeded' : 'tenant.bandwidth_warning';
  await dispatchSafe(db, categoryId, { kind: 'tenant', tenantId }, payload, tenantId, { dedupeKey });
}
