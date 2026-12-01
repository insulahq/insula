/**
 * Notification category seed data.
 *
 * This is the canonical catalogue of "event kinds" the platform emits.
 * Each entry maps to one row in `notification_categories`, inserted
 * idempotently at boot by categories/service.ts:seedCategoriesIfMissing.
 *
 * Adding a new category here = a new event kind. The operator can then
 * edit per-user opt-out, rate-limits, or active flag via the admin
 * Settings → Notifications UI — but the row itself is owned by code.
 *
 * Ordering rule: tenant-facing first, admin-facing second, legacy
 * fall-throughs last. Within each block sort by `id` ASC so diff
 * review is stable.
 */
import type { NotificationClass } from '../routing/classes.js';
import type { Subsystem } from '../routing/channel-spec.js';
import type {
  NotificationAudience,
  NotificationSeverity,
  NotificationChannelId,
  NotificationGdprBasis,
} from '@insula/api-contracts';
// Every category starts with EVERY channel on. Derived from the channel enum,
// so adding a channel needs no edit here — see ALL_NOTIFICATION_CHANNELS for
// why (ntfy shipped fully built and stayed off on all fifty sources).
//
// NOTE: this deliberately overrides the one category that used to be in-app
// only, `tls.certificate_issued` — it was kept off email so tenants are not
// mailed on every routine renewal. Operator decision was that every
// source starts with every channel; turn it back off for that source in the
// admin panel if the renewal mail proves noisy.
//
// The list is rebuilt here from a total `Record<NotificationChannelId, true>`
// rather than imported as a value from `@insula/api-contracts`. This file is
// executed by `ci-notification-template-coverage.sh` through node's
// type-stripping loader, which resolves no `node_modules` and builds no
// packages — a runtime (non-`type`) import from the contracts package makes
// that guard fail to even load the seed. The Record keeps the compile-time
// guarantee that mattered: add a channel to the enum without adding it here
// and tsc fails, so the list can never silently fall behind.
const EVERY_CHANNEL: Record<NotificationChannelId, true> = {
  in_app: true,
  email: true,
  ntfy: true,
};
const ALL_NOTIFICATION_CHANNELS = Object.keys(EVERY_CHANNEL) as readonly NotificationChannelId[];

export interface CategoryDefinition {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly audience: NotificationAudience;
  /**
   * WHY the recipient is being told, which decides whether the message leaves
   * the platform UI at all. Severity says how loud; class says how far.
   */
  readonly cls: NotificationClass;
  /**
   * The subsystem this event REPORTS ON. The router excludes any channel that
   * depends on it, so an alert about mail is never sent by mail and an alert
   * about the platform being down is never left in the platform's own panel.
   */
  readonly reportsOn: Subsystem | null;
  readonly defaultSeverity: NotificationSeverity;
  readonly defaultChannels: readonly NotificationChannelId[];
  readonly isMandatory: boolean;
  readonly gdprBasis: NotificationGdprBasis;
  readonly rateLimitWindowS?: number;
  readonly rateLimitMax?: number;
  /**
   * `false` for an Action whose condition is over long before the unread
   * reminder could chase it (escalation/service.ts, 48 h). A warning about
   * this hour's sending window, raised again two days later, asks the operator
   * about a window that closed 47 hours ago.
   */
  readonly escalates?: false;
}

const TENANT_CATEGORIES: readonly CategoryDefinition[] = [
  {
    id: 'security.password_reset',
    cls: 'security',
    reportsOn: 'security',
    displayName: 'Password reset requested',
    description: 'Sent when a password reset link is requested for your account.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    id: 'security.password_changed',
    cls: 'security',
    reportsOn: 'security',
    displayName: 'Password changed',
    description: 'Confirmation that your account password was updated.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    id: 'subscription.expiry_warning',
    cls: 'action',
    reportsOn: 'billing',
    displayName: 'Subscription expiring soon',
    description: 'Your hosting subscription will expire shortly — action required.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    id: 'subscription.renewed',
    cls: 'record',
    reportsOn: 'billing',
    displayName: 'Subscription renewed',
    description: 'Your hosting subscription was renewed for another billing cycle.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'subscription.changed',
    cls: 'record',
    reportsOn: 'billing',
    displayName: 'Subscription changed',
    description: 'Your subscription plan or billing details were modified.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'account.sub_account_added',
    cls: 'security',
    reportsOn: 'security',
    displayName: 'Sub-account added',
    description: 'A new sub-user was added to your account.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'mailbox.quota_threshold',
    cls: 'action',
    reportsOn: null,
    displayName: 'Mailbox nearing its storage quota',
    description: 'A mailbox crossed 80%, 90% or 99% of its storage quota. Sent to the tenant admin AND mailed directly to the mailbox owner, who has no platform account.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'mailbox.quota_exceeded',
    cls: 'incident',
    reportsOn: null,
    displayName: 'Mailbox storage quota full',
    description: 'A mailbox is at 100% of its storage quota and new mail to it is being rejected.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tasks.scheduled_failure',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Scheduled task failed',
    description: 'A scheduled task (cronjob, backup, etc.) failed to complete.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 3,
  },
  {
    id: 'tenant.suspended',
    cls: 'security',
    reportsOn: 'billing',
    displayName: 'Account suspended',
    description: 'Your hosting account was suspended.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.restored',
    cls: 'record',
    reportsOn: 'billing',
    displayName: 'Account restored',
    description: 'Your hosting account was restored from its archive.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    // Sent by the automatic archive/delete sweep, a notice period ahead
    // (Platform → Tenant Lifecycle Hooks). `action`: the tenant can still
    // settle whatever it was suspended for, and keep the account.
    id: 'tenant.archive_scheduled',
    cls: 'action',
    reportsOn: 'billing',
    displayName: 'Account will be archived',
    description: 'Your suspended hosting account will be archived on the date given — its sites and mailboxes are removed, a copy of its files is kept for a limited time.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.archived',
    cls: 'record',
    reportsOn: 'billing',
    displayName: 'Account archived',
    description: 'Your hosting account was archived — data is retained read-only.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.deleted',
    cls: 'record',
    reportsOn: 'billing',
    displayName: 'Account scheduled for deletion',
    description: 'Your hosting account is being permanently removed.',
    audience: 'tenant',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    // The automatic sweep's notice before it deletes an archived tenant.
    id: 'tenant.deletion_scheduled',
    cls: 'action',
    reportsOn: 'billing',
    displayName: 'Account will be deleted',
    description: 'Your archived hosting account will be permanently deleted on the date given.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'contract',
  },
  {
    // TLS state is tenant-visible: their visitors are the ones seeing a
    // browser warning, and the usual cause (DNS not pointed at us yet,
    // or a customer-managed zone) is something only they can fix.
    id: 'tls.certificate_failed',
    cls: 'action',
    reportsOn: 'tls',
    displayName: 'Certificate could not be issued',
    description:
      'A TLS certificate for one of your domains could not be issued. Visitors will see a security warning until it is.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tls.certificate_issued',
    cls: 'ambient',
    reportsOn: 'tls',
    displayName: 'Certificate issued',
    description: 'A TLS certificate for one of your domains was issued or renewed.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tls.certificate_fallback',
    cls: 'action',
    reportsOn: 'tls',
    displayName: 'Wildcard certificate unavailable',
    description:
      'A wildcard certificate could not be issued, so individual per-hostname certificates are being used instead. New subdomains will not be covered automatically until the wildcard succeeds.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
];

const ADMIN_CATEGORIES: readonly CategoryDefinition[] = [
  {
    // Distinct from cert_renewal_failed: this is FIRST issuance, where
    // the tenant has no working certificate at all (browser warning),
    // not a renewal of one that is still valid for weeks.
    id: 'admin.cert_issuance_failed',
    cls: 'action',
    reportsOn: 'tls',
    displayName: 'Certificate issuance failed',
    description:
      'A TLS certificate for a tenant domain could not be issued. The hostname has no valid certificate until this is resolved.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cert_expiring',
    cls: 'action',
    reportsOn: 'tls',
    displayName: 'Certificate expiring',
    description: 'A managed TLS certificate is approaching expiry.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cert_renewal_failed',
    cls: 'action',
    reportsOn: 'tls',
    displayName: 'Certificate renewal failed',
    description: 'Automated TLS certificate renewal failed and needs operator attention.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cert_check_unavailable',
    cls: 'action',
    reportsOn: 'tls',
    displayName: 'Certificate checks not running',
    description:
      'The platform could not reach the Kubernetes API to check certificate status, so it '
      + 'currently cannot tell whether renewals are working. Raised once per outage, not once '
      + 'per certificate, and only after it survives a retry.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cert_check_resumed',
    cls: 'record',
    reportsOn: 'tls',
    displayName: 'Certificate checks running again',
    description:
      'Closes a "certificate checks not running" warning: status checks are working again and '
      + 'how long they were interrupted.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cert_recovered',
    cls: 'record',
    reportsOn: 'tls',
    displayName: 'Certificate recovered',
    description:
      'Closes a certificate issuance or renewal failure: the certificate is valid again, and '
      + 'until when.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.backup_failed',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Backup failed',
    description: 'A scheduled platform or tenant backup did not complete successfully.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.backup_target_unreachable',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Backup target unreachable',
    description: 'The configured backup destination cannot be contacted.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 43200,
    rateLimitMax: 1,
  },
  {
    // The failure that had NO detector: the CronJob fires, the Jobs fail, and
    // nothing compares "when did a backup last succeed" against "when was one
    // supposed to". Measured on DEV: last successful mail snapshot
    // four days earlier, 178 scheduled fires missed, every operator surface
    // green. A failed Job is caught by the Job watcher; this catches the
    // absence of runs, which is what silence actually looks like.
    id: 'admin.backup_stale',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Backups have stopped running',
    description: 'A backup schedule has missed several consecutive runs — the repo was '
      + 'receiving backups and is not any more. Counted in missed fires, not elapsed hours, '
      + 'so a weekday-only schedule is not called stale over a weekend.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 43200,
    rateLimitMax: 1,
  },
  {
    // Deliberately NOT the same category as stale. A repo that has never
    // produced a backup is unfinished setup; telling an operator it "went
    // stale" sends them hunting a regression that never existed. Separate
    // category rather than one template with {{#if}} branches, because a
    // Handlebars conditional whose variable is missing renders EMPTY and
    // silently drops the distinction this exists to preserve.
    id: 'admin.backup_never_run',
    cls: 'action',
    reportsOn: 'storage',
    displayName: 'Backup has never run',
    description: 'A backup schedule exists but has never recorded a successful run. This is '
      + 'a setup problem, not a regression — the destination, credentials or schedule have '
      + 'most likely never worked.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 86400,
    rateLimitMax: 1,
  },
  {
    id: 'admin.node_down',
    cls: 'availability',
    reportsOn: 'platform',
    displayName: 'Cluster node down',
    description: 'A cluster node has gone offline or NotReady.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_auto_repinned',
    // Not `ambient`: that class is for events the reader was there for, and
    // this one happens unattended, usually at night. It restarts every app of
    // the tenant on another node and drops the placement the operator chose,
    // like its sibling admin.tenant_storage_failover.
    cls: 'incident',
    reportsOn: 'compute',
    displayName: 'Tenant automatically re-pinned',
    description: 'An HA-tier tenant was pinned to a node that had been offline for five minutes (by default). Because its data has a complete copy on a healthy node, the platform cleared the pin and its apps restarted elsewhere. Local-tier tenants are never moved automatically.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_rebooting',
    cls: 'availability',
    reportsOn: 'platform',
    displayName: 'Node shutting down',
    description: 'A cluster node reported a graceful shutdown (it may be a reboot — that is only known once it is back). A node that goes down without one is reported as down instead. On a single-node cluster the control plane goes down with it, so this cannot always be sent — the startup notification reports the restart either way.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_startup_complete',
    cls: 'availability',
    reportsOn: 'platform',
    displayName: 'Node startup complete',
    description: 'A cluster node finished booting and is Ready again, with the approximate downtime.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_back_online',
    cls: 'availability',
    reportsOn: 'platform',
    displayName: 'Node back online',
    description: 'A cluster node that was reported down is Ready again without having rebooted, with the downtime.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_joined',
    cls: 'record',
    reportsOn: null,
    displayName: 'Node joined the cluster',
    description: 'A server or worker registered with the cluster, with its role, addresses and Kubernetes version. Health alerts for a joining node are held for a grace window while its bootstrap finishes.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_storage_failover',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Tenant storage failover',
    description: 'Longhorn lost every replica of a tenant volume (typically a storage stall on '
      + 'its node), salvaged it and restarted the tenant\'s workloads, which shut down and '
      + 'remounted the filesystem. Lists where the tenant ran before and after — the restart can '
      + 'land on a node other than the tenant\'s primary one.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_misplaced',
    cls: 'action',
    reportsOn: 'storage',
    displayName: 'Tenant not on its primary node',
    description: 'A tenant\'s workloads or data have been running away from its primary node '
      + '(the "primary data location" in its Placement card) for several minutes — after a storage '
      + 'failover, a node outage or a pod that was scheduled elsewhere. Move it back, or make the '
      + 'node it is on its primary, from the tenant\'s Placement card.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_removed',
    cls: 'record',
    reportsOn: null,
    displayName: 'Node removed from the cluster',
    description: 'A node that was part of the cluster is no longer registered with Kubernetes, either deleted from the admin panel or removed directly with kubectl.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_memory_event_critical',
    cls: 'incident',
    reportsOn: 'compute',
    displayName: 'Node out of memory / SYSTEM pod evicted',
    description: 'The node ran out of memory (kernel SystemOOM), or the kubelet evicted a SYSTEM pod under node pressure (memory, disk or PIDs). The eviction design takes tenant pods first, so either is abnormal. Container OOM kills are reported separately (Tenant workload OOM-killed / Platform workload OOM-killed).',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 6,
  },
  {
    id: 'admin.node_memory_event_warning',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Tenant pods evicted',
    description: 'The kubelet evicted tenant pods: under node pressure (memory, disk or PIDs - the designed backpressure), or because a pod exceeded its own ephemeral-storage limit. The notification names which. Container OOM kills are reported as Tenant workload OOM-killed, never as evictions.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 4,
  },
  {
    id: 'admin.security_hardening_drift',
    cls: 'action',
    reportsOn: 'security',
    displayName: 'Security hardening drift',
    description: 'A node has drifted from the desired security hardening baseline.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.slo_alert_critical',
    cls: 'incident',
    reportsOn: null,
    displayName: 'SLO alert firing (critical)',
    description: 'A critical SLO monitoring rule is firing (ADR-051 evaluator). Immediate operator '
      + 'attention required — see Monitoring → SLOs.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.slo_alert_resolved',
    cls: 'ambient',
    reportsOn: null,
    displayName: 'SLO alert resolved',
    description: 'A monitoring rule that was firing has recovered — the condition it watches is back inside its threshold.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.slo_alert_warning',
    cls: 'action',
    reportsOn: null,
    displayName: 'SLO alert firing (warning)',
    description: 'A warning-level SLO monitoring rule is firing (ADR-051 evaluator). '
      + 'See Monitoring → SLOs.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.wal_archive_failing',
    cls: 'incident',
    reportsOn: 'database',
    displayName: 'Database WAL archiving failing',
    description: 'PostgreSQL continuous WAL archiving to the configured backup target is failing. '
      + 'Un-archived WAL accumulates on disk until the volume fills — fix the backup target sink.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 21600, // at most once / 6h while failing
    rateLimitMax: 1,
  },
  {
    id: 'admin.wal_archive_auto_disabled',
    cls: 'incident',
    reportsOn: 'database',
    displayName: 'Database WAL archiving auto-disabled',
    description: 'WAL archiving was AUTOMATICALLY disabled because it kept failing and pg_wal was '
      + 'filling the data volume. Backups for this database are now OFF (no PITR) until an operator '
      + 'fixes the sink and re-enables archiving.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true, // safety-critical — operators cannot opt out
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.wal_archive_recovered',
    cls: 'record',
    reportsOn: 'database',
    displayName: 'Database WAL archiving working again',
    description: 'Closes a "Database WAL archiving failing" alert: WAL reaches the backup target again, '
      + 'and how long it failed. Sent only for a failure that alerted.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  // ── R4/R6 PR 4: outbound-mail protection (send quotas + FBL complaints) ──
  {
    id: 'tenant.email_quota_warning',
    cls: 'action',
    reportsOn: null,
    displayName: 'Email sending quota at 80%',
    description: 'Your outbound email usage crossed 80% of the hourly or daily limit. '
      + 'Further messages may be deferred once the limit is reached.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
    // The hour or day it measured is over before 48 h pass.
    escalates: false,
  },
  {
    id: 'tenant.email_quota_exceeded',
    cls: 'incident',
    reportsOn: null,
    displayName: 'Email sending quota reached',
    description: 'Your outbound email usage reached the hourly or daily limit. '
      + 'Additional messages are deferred until the window rolls over.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  // ── Mail monitoring: outbound send-limit saturation + blocklist ──
  {
    id: 'admin.email_abuse_warning',
    cls: 'action',
    reportsOn: null,
    displayName: 'Outbound send-limit saturation',
    description: 'A tenant is generating an abnormal volume of rate-limited / quota-rejected '
      + 'outbound mail (>= the warning threshold in the last hour) — a runaway sender or early '
      + 'abuse. Investigate before it becomes a complaint/reputation problem. See Monitoring → Mail.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    // Measured over the last hour, which is over before 48 h pass.
    escalates: false,
  },
  {
    id: 'admin.email_abuse_critical',
    cls: 'incident',
    reportsOn: null,
    displayName: 'Outbound send-limit saturation (critical)',
    description: 'A tenant crossed the CRITICAL rate-limited / quota-rejected volume threshold in '
      + 'the last hour — almost certainly a compromised account or a broken loop hammering the send '
      + 'limit. Consider suspending outbound for the tenant. See Monitoring → Mail.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.mail_blocklisted',
    cls: 'incident',
    reportsOn: 'mail',
    displayName: 'Mail IP on a DNS blocklist',
    description: 'A server-role node IP that sends mail is listed on a DNS blocklist (DNSBL). '
      + 'Outbound deliverability is degraded until the IP is delisted. See Monitoring → Mail → '
      + 'Deliverability.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 43200, // at most once / 12h per (ip,list) via dedupeKey; cap the fan-out too
    rateLimitMax: 8,
  },
  {
    // The tenant's half of admin.custom_deployment_failed. Only the operator
    // was told; the tenant — whose container and whose plan it is — saw it
    // only on the Custom Containers tab, and only after a reload. Class
    // `action` so it reaches the panel (an `availability` class would be
    // email-only — see workload-disk-limit-channels.test.ts).
    id: 'tenant.custom_deployment_failed',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Container failed to start',
    description: 'One of your custom containers could not start or keeps stopping — for example '
      + 'your plan has no room left for it, it runs out of memory, its image cannot be pulled, or '
      + 'it crashes on start. The notification names the container and the reason. It keeps '
      + 'retrying until it is fixed or stopped.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
    rateLimitWindowS: 3600, // dedupeKey fires once per (deployment, reason); cap the fan-out too
    rateLimitMax: 20,
  },
  {
    id: 'tenant.custom_deployment_rolled_back',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Container auto-update rolled back',
    description: 'An automatic image update for one of your containers failed to start, so the '
      + 'previous image was restored and auto-update was switched off for that container.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'admin.custom_deployment_failed',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Custom deployment failed',
    description: 'A tenant custom container entered a failed state (CrashLoopBackOff, '
      + 'ImagePullBackOff, OOMKilled, or timed out). The notification names the tenant, the '
      + 'deployment, and the container reason so the operator can diagnose it without hunting '
      + 'through the cluster; the container will keep restarting until fixed or stopped.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600, // dedupeKey already fires once per (deployment,reason); cap the fan-out
    rateLimitMax: 20,
  },
  {
    id: 'admin.mail_health_degraded',
    cls: 'incident',
    reportsOn: 'mail',
    displayName: 'Mail server health check failing',
    description: 'A mail-server health component is FAILING — the Stalwart pod, its JMAP API, the '
      + 'RocksDB store, the TLS certificate, a mail port, or the external deliverability probes. '
      + 'Mail is likely not being delivered. See Monitoring → Mail.',
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    // Matches the scheduler's 12h dedupe bucket per component. The cap is the
    // backstop for the fan-out: six components, so eight leaves headroom for a
    // total outage without turning one bad night into a mailbox full of alerts.
    rateLimitWindowS: 43200,
    rateLimitMax: 8,
  },
  // ── Resource monitoring: per-tenant CPU/memory/storage saturation ──
  {
    id: 'admin.tenant_resource_saturation_warning',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Tenant resource usage high',
    description: 'A tenant crossed the warning threshold (≈90%) of its CPU, memory, or storage '
      + 'allocation. May indicate a runaway workload or a tenant that needs a bigger plan. See the '
      + 'tenant\'s Resource Limits.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600, // dedupe is per (tenant,resource,hour); cap total fan-out too
    rateLimitMax: 20,
  },
  {
    id: 'admin.tenant_resource_saturation_critical',
    cls: 'incident',
    reportsOn: 'compute',
    displayName: 'Tenant resource usage at limit',
    description: 'A tenant reached its CPU/memory/storage limit — workloads may be throttled, '
      + 'OOM-killed, or unable to write. Raise the tenant\'s limit/plan or investigate the workload.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 20,
  },
  {
    id: 'admin.tenant_resource_saturation_recovered',
    cls: 'record',
    reportsOn: 'compute',
    displayName: 'Tenant resource usage back to normal',
    description: 'Closes a tenant CPU/memory/storage saturation alert: usage has fallen back below '
      + 'the warning threshold. Without this, the alerts simply stop, which is indistinguishable '
      + 'from the alerting itself having broken.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  // ── Phase 1d: per-tenant OOM-kill alert ──
  {
    id: 'admin.tenant_pod_oom',
    cls: 'action',
    reportsOn: 'compute',
    displayName: 'Tenant workload OOM-killed',
    description: 'A tenant container was killed by the kernel out-of-memory killer - at its own memory limit, or '
      + 'because the node ran out of memory; the notification says which, from the kernel\'s own counters. A '
      + 'SIGKILL (exit 137) the platform could not confirm is reported here too, worded as unconfirmed; one the '
      + 'kernel shows was not memory is not reported.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 30,
  },
  // The platform's own containers, which used to be filed as "Node memory
  // event (system)" — a node category for what is a container event, with a
  // node-eviction description. Sized by the platform, so investigate-now.
  {
    id: 'admin.system_pod_oom',
    cls: 'incident',
    reportsOn: 'compute',
    displayName: 'Platform workload OOM-killed',
    description: 'A platform container (a system namespace, or a platform-sized pod such as the file manager in a '
      + 'tenant namespace) was killed by the kernel out-of-memory killer, or SIGKILLed (exit 137) for a cause that '
      + 'could not be confirmed - the notification says which. Platform workloads are sized by the platform, not '
      + 'by a tenant plan.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 12,
  },
  // ── Monthly bandwidth (BW-3): 80/90 warning, 100 critical (cap active) ──
  {
    id: 'admin.subscriptions_expiring',
    cls: 'action',
    reportsOn: 'billing',
    displayName: 'Subscriptions expiring soon',
    description: 'Aggregated list of tenants whose subscription expires within the warning horizon. The tenant-facing warning has always existed; the operator, who chases the renewal, was never told.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.email_quota_exceeded',
    cls: 'incident',
    reportsOn: null,
    displayName: 'Tenant saturated its sending limit',
    description: 'A tenant has reached 100% of its hourly or daily sending limit. Worth operator attention as well as tenant attention: a sender that suddenly saturates its limit looks the same as a compromised account, and either way the sending reputation of the whole platform is exposed.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cluster_storage_capacity',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Cluster storage capacity',
    description: 'Storage commitment has crossed 80% (warning) or 95% (critical), either cluster-wide or on a single node. Act before the critical threshold: once volumes cannot grow, tenant workloads begin failing writes.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: true,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.cluster_cpu_reservation',
    cls: 'action',
    reportsOn: null,
    displayName: 'CPU reserved but not used',
    description: 'A node is close to fully RESERVED on CPU while running far below that in actual use. Kubernetes schedules on reservations, so the node can refuse new work while almost idle — and the refusal surfaces as something else: a quota message, or a pod evicted to make room for a routine job. Reports the gap, the schedulable remainder, and the pods holding the most unused reservation. Does not fire on a genuinely busy node, which is a capacity conversation rather than a sizing one.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.mailbox_quota_fleet',
    cls: 'action',
    reportsOn: null,
    displayName: 'Mailboxes over storage quota (fleet)',
    description: 'One aggregated notification naming every mailbox at 100% of quota, with its tenant and contact. Replaces the mail-mailbox-over-quota SLO rule, which read a global counter and could name nothing.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.storage_event',
    cls: 'action',
    reportsOn: 'storage',
    displayName: 'Storage subsystem event',
    description: 'Storage-subsystem events that are not capacity thresholds — policy changes, image-cache pressure, and similar. Informational unless the text says otherwise.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.node_event',
    cls: 'availability',
    reportsOn: 'platform',
    displayName: 'Node subsystem event',
    description: 'Per-node subsystem health and node-level health transitions. Availability class: the panel is exactly what may be unreachable when these fire, so they never rely on it.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.database_event',
    cls: 'incident',
    reportsOn: 'database',
    displayName: 'Database event',
    description: 'Database operations worth watching: point-in-time restores, standby promotions, and backup health. A restore that stalls is reported here.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_database_access_lost',
    cls: 'incident',
    reportsOn: 'database',
    displayName: 'Platform lost its login to a tenant database',
    description: 'The platform can no longer log in as administrator to a tenant database instance, so the '
      + 'SQL Manager, its logical backups and restores fail there. Repair database access on the instance '
      + '(it restarts the database once) restores the login.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_database_access_restored',
    cls: 'record',
    reportsOn: 'database',
    displayName: 'Platform login to a tenant database restored',
    description: 'The platform can log in as administrator to a tenant database instance again, after an alert that it could not.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.mail_event',
    cls: 'action',
    reportsOn: 'mail',
    displayName: 'Mail subsystem event',
    description: 'Mail migrations and Stalwart principal-sync drift.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.platform_event',
    cls: 'action',
    reportsOn: null,
    displayName: 'Platform event',
    description: 'Upgrade convergence, system-settings changes, resource-quota changes and end-of-life scanner findings.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_workloads_down',
    // `incident`, not `availability`: availability is the platform's OWN
    // reachability and routes around the panel, so this alert never reached
    // the operator's bell (production — email and push only, and
    // the email was queued behind a mail outage). A tenant being down is an
    // incident the panel is perfectly able to show.
    cls: 'incident',
    reportsOn: 'compute',
    displayName: 'Tenant workloads down, auto-heal failed',
    description: "A tenant's workloads have been unavailable past the grace window and the platform's automatic recovery could not bring them back, or the cause is one a restart cannot fix (such as the node the tenant is pinned to being down). Nothing else detects this: namespace-integrity audits only MISSING objects, so a tenant whose namespace, PVC, quota and NetworkPolicy all exist can be completely down while every component reports healthy. One production tenant sat like that for 18h38m before this category existed. One notification per tenant lists its workloads, the reason and whether auto-heal ran; tenants down because their node is down are reported together, once per node.",
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_workloads_recovered',
    cls: 'record',
    reportsOn: 'compute',
    displayName: 'Tenant workloads running again',
    description: 'Workloads that a "Tenant workloads down" alert reported are running again. Sent only for an outage that had alerted, grouped the same way, so every alert gets its end.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    // The failure that had no detector: every bundle recorded its database
    // dumps' outcome on itself and nothing read it. A production tenant's
    // databases failed to dump every night for at least two weeks while every
    // bundle said `completed`.
    id: 'admin.database_backup_stale',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Tenant database backups overdue',
    description: "One or more tenant databases have had no good backup for longer than the tenant backup schedule allows (the longest gap between two scheduled runs, plus two hours). Each database is listed once per incident, with its tenant, when it was last backed up and why the last attempt failed. The database's own files are still copied by the files snapshot, but they are copied from the running server and are not guaranteed to restore; the dump is the backup.",
    audience: 'admin',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.database_backup_recovered',
    cls: 'record',
    reportsOn: 'storage',
    displayName: 'Tenant database backups working again',
    description: 'Databases that a "Tenant database backups overdue" alert listed have been backed up again. Sent only for databases that alerted, so every alert gets its end.',
    audience: 'admin',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.tenant_integrity',
    cls: 'incident',
    reportsOn: null,
    displayName: 'Tenant namespace integrity',
    description: 'The Kubernetes namespace for a tenant no longer matches what the platform declared for it — something outside the platform changed it, or a reconcile did not complete. The tenant detail page shows what differs.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
  },
  {
    id: 'admin.notification_escalated',
    cls: 'action',
    reportsOn: null,
    displayName: 'Unacknowledged notifications escalated',
    description: 'A notification that asked the platform admins to act has gone unread by every admin for 48 hours. '
      + 'Lists each one once, with what it said. Tenants\' notifications never escalate here.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    // A reminder about an unread reminder is noise, and its quote of the first
    // one would carry tenant text as a "platform admins" item.
    escalates: false,
  },
  {
    id: 'admin.tenant_bandwidth_warning',
    cls: 'ambient',
    reportsOn: 'network',
    displayName: 'Tenant bandwidth usage high',
    description: 'A tenant crossed 80%/90% of its monthly bandwidth allowance. At 100% the '
      + 'tenant\'s sites are capped (509) until the month resets — raise the limit/plan if this '
      + 'is expected growth.',
    audience: 'admin',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 20,
  },
  {
    id: 'admin.tenant_bandwidth_critical',
    cls: 'action',
    reportsOn: 'network',
    displayName: 'Tenant bandwidth cap active',
    description: 'A tenant reached 100% of its monthly bandwidth allowance — its sites are now '
      + 'capped (HTTP 509) until the calendar month resets. Raise the limit/plan to restore '
      + 'serving immediately.',
    audience: 'admin',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'legitimate_interest',
    rateLimitWindowS: 3600,
    rateLimitMax: 20,
  },
  {
    id: 'tenant.workloads_down',
    cls: 'availability',
    reportsOn: 'compute',
    displayName: 'Your site is not running',
    description: 'One or more of your applications has stopped running and the platform could not restart it automatically. Your site or database may be unreachable until it is fixed. The platform operator is alerted at the same time and does not need to be contacted.',
    audience: 'tenant',
    defaultSeverity: 'critical',
    // Every channel, like every other source. A narrower default was tried here
    // first — the reasoning being that the operator is the one who can act, so
    // emailing and pushing the tenant too is three messages for one event, two
    // of them to someone who can only wait. That is a real argument, but it is
    // not this file's to make: the standing operator decision is that every
    // source starts with every channel and is narrowed in Settings →
    // Notifications, and `default-channels.test.ts` enforces it precisely so a
    // channel added later is on by default everywhere instead of being silently
    // off on one source (which is what happened to ntfy on all fifty sources).
    // An operator who wants workload outages to be admin-only turns email and
    // ntfy off for THIS source, in one place, and it stays off.
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.workloads_recovered',
    cls: 'record',
    reportsOn: 'compute',
    displayName: 'Your site is running again',
    description: 'Applications you were told had stopped running are running again. Sent only after a "Your site is not running" notice.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.database_backup_stale',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Your database backups are overdue',
    description: 'One or more of your databases have not been backed up successfully for longer than the backup schedule allows. Each is listed once, with when it was last backed up and why the last attempt failed. The platform operator is alerted at the same time.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.database_backup_recovered',
    cls: 'record',
    reportsOn: 'storage',
    displayName: 'Your database backups are working again',
    description: 'Databases you were told had no recent backup have been backed up again. Sent only after a "Your database backups are overdue" notice.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.workload_disk_limit',
    // `action`, not `availability`: availability is the platform's OWN
    // reachability and deliberately never relies on the panel, which strips
    // in_app — the one channel a tenant reliably reads. This is a tenant's
    // app restarting and something they may need to change (where it writes).
    cls: 'action',
    reportsOn: 'storage',
    displayName: 'Application restarted: local disk limit',
    description: "One of your applications wrote more to its own container filesystem (temporary files, caches, logs written outside your storage) than the platform's per-application limit allows, so it was restarted on a clean filesystem. Your files and databases on your storage were not touched. If it keeps happening, the application is writing where it should not: move that data to your storage, or ask the platform operator to raise the limit. Without this limit one application could fill the server's disk for everyone on it.",
    audience: 'tenant',
    defaultSeverity: 'warning',
    // Every channel, like every other source (default-channels.test.ts).
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.resource_saturation_warning',
    cls: 'action',
    reportsOn: 'storage',
    displayName: 'Resource nearing its limit',
    description: 'A tenant resource (storage, CPU or memory) has crossed 90% of its limit. The operator has always been told; the tenant — the only party who can delete files or upgrade — was not.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.resource_saturation_critical',
    cls: 'incident',
    reportsOn: 'storage',
    displayName: 'Resource limit reached',
    description: 'A tenant resource is at or above its critical threshold (95% for storage, 100% for CPU and memory) and writes or workloads are being refused.',
    audience: 'tenant',
    defaultSeverity: 'error',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.resource_saturation_recovered',
    cls: 'record',
    reportsOn: 'storage',
    displayName: 'Resource usage back to normal',
    description: 'Closes a resource warning: CPU, memory or storage has dropped back below the '
      + 'warning threshold and nothing is being refused.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.domain_verification',
    cls: 'action',
    reportsOn: null,
    displayName: 'Domain verification',
    description: 'A domain has not passed DNS verification, so mail and certificates for it cannot be set up yet. The domain page lists the records that are still missing or wrong.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.backup_event',
    cls: 'record',
    reportsOn: null,
    displayName: 'Backup event',
    description: 'Whether a backup or restore of tenant data finished, and what it contained. A partial result is reported as a failure, because a partial backup is not a backup.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.mail_event',
    cls: 'record',
    reportsOn: null,
    displayName: 'Mail account event',
    description: 'General mail events for a tenant: email being switched on for a domain, an automatic replacement of the key that signs their outgoing mail, and reaching the mailbox limit of their plan. Mailbox migrations have their own category.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.mailbox_migration',
    cls: 'record',
    reportsOn: null,
    displayName: 'Mailbox migration',
    description:
      'Whether a mailbox migration from another provider finished, failed or was cancelled, which '
      + 'mailbox it was, and how much mail moved.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'platform.digest',
    cls: 'record',
    reportsOn: null,
    displayName: 'Notification digest',
    description: 'The periodic summary a user receives when their digest_mode is hourly or daily. Never itself digestible — batching the batch is how a digest stops arriving.',
    audience: 'tenant',
    defaultSeverity: 'info',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.bandwidth_warning',
    cls: 'action',
    reportsOn: 'network',
    displayName: 'Bandwidth usage high',
    description: 'Your monthly data-transfer usage crossed 80%/90% of your allowance. If you reach '
      + '100%, your sites will be temporarily unavailable until the month resets — upgrade your '
      + 'plan to increase the allowance.',
    audience: 'tenant',
    defaultSeverity: 'warning',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
  {
    id: 'tenant.bandwidth_exceeded',
    cls: 'incident',
    reportsOn: 'network',
    displayName: 'Bandwidth limit reached',
    description: 'You reached your monthly data-transfer limit. Your sites are temporarily '
      + 'unavailable (HTTP 509) until the month resets. Upgrade your plan to restore them now.',
    audience: 'tenant',
    defaultSeverity: 'critical',
    defaultChannels: ALL_NOTIFICATION_CHANNELS,
    isMandatory: false,
    gdprBasis: 'contract',
  },
];

/**
 * Legacy categories — used by notifyUser/notifyUsers call-sites that
 * don't supply a category. Keeps every persisted row with a category
 * id so dispatcher metrics and operator filtering remain consistent.
 * Mandatory=false + basis=legitimate_interest so opt-out works.
 */
const LEGACY_CATEGORIES: readonly CategoryDefinition[] = [
];

/**
 * A note on `description`.
 *
 * It is UI copy. The admin Notifications page renders it under the display
 * name and searches it, so it is read by an operator deciding whether to
 * enable, mute or route a category — not by a reviewer.
 *
 * It answers two questions and stops: WHAT will this tell me, and WHEN does it
 * fire. Eleven of these once carried the reasoning for having built the
 * category instead — "Previously in-app only", "These were the last four
 * events on the legacy notifyUser path", a template fragment, a date. All of
 * it true, none of it any use to the person reading the settings table, and
 * the operator reported one as confusing. Reasoning worth keeping belongs in a
 * comment here, or in the git history.
 */
export const ALL_CATEGORIES: readonly CategoryDefinition[] = [
  ...TENANT_CATEGORIES,
  ...ADMIN_CATEGORIES,
  ...LEGACY_CATEGORIES,
];

/** Map notification `type` (legacy 4-value) to legacy category id. */
