/**
 * Seed templates — one row per (category, channel, locale='en'), for
 * EVERY channel in `NOTIFICATION_CHANNEL_ID`. See `CHANNEL_SEED_STRATEGY`
 * at the foot of this file for how a channel declares where its rows come
 * from, and why that Record is total over the contract enum.
 *
 * Email bodies are compact MJML (h1 + paragraph + optional CTA). In-app
 * bodies are short plaintext. ntfy bodies are derived from in-app.
 *
 * Variables follow a small convention:
 *   {{userName}}     — recipient's full name (or email local part)
 *   {{tenantName}}   — tenant display name (for tenant-scoped events)
 *   {{platformName}} — the brand name (default "Hosting Platform")
 *   + category-specific (e.g. {{mailboxAddress}} for a mailbox quota warning)
 *
 * NEVER include raw HTML in the seed bodies — Handlebars escape-by-default
 * neutralises var injection, but MJML compiles structured tags. Keep
 * structure in MJML, content in `{{ }}`.
 */
import type {
  NotificationBodyFormat,
  NotificationChannelId,
  NotificationTemplateVariable,
} from '@insula/api-contracts';

export interface SeedTemplate {
  readonly categoryId: string;
  readonly channel: NotificationChannelId;
  readonly locale: string;
  readonly subjectTemplate: string | null;
  readonly bodyTemplate: string;
  readonly bodyFormat: NotificationBodyFormat;
  readonly variablesSchema: readonly NotificationTemplateVariable[];
}

const COMMON_VARS: readonly NotificationTemplateVariable[] = [
  { name: 'userName', type: 'string', required: false },
  // Supplied by the dispatcher from the recipient's own name; null for a
  // mailbox-owner recipient, which collapses the wrapper's `#if greeting`.
  { name: 'greeting', type: 'string', required: false },
  // Links (action-links.ts), resolved per category and pre-rendered so no
  // template has to know how to build a URL. `actionButtons` is emitted by the
  // shared email wrapper, which is why every email template references it.
  { name: 'actionButtons', type: 'string', required: false },
  { name: 'actionUrl', type: 'string', required: false },
  { name: 'actionText', type: 'string', required: false },
  { name: 'tenantLink', type: 'string', required: false },
  { name: 'tenantName', type: 'string', required: false },
  { name: 'platformName', type: 'string', required: false },
  // The tenant's billing/technical contact PERSON, distinct from the
  // organisation name. Populated centrally by the dispatcher from
  // tenants.contact_name, which was filled in for every tenant and read by
  // nothing.
  { name: 'contactName', type: 'string', required: false },
  // Seeded by the dispatcher from "now"; a caller with a more precise instant
  // (when the threshold was actually crossed) overrides it.
  { name: 'occurredAt', type: 'string', required: false },
];

/**
 * Shared by every admin.slo_alert_* template (firing + resolved, all channels)
 * so the firing and resolved legs of one alert cannot drift apart — they are
 * dispatched from the SAME AdminSloAlertPayload.
 *
 * `subject` names WHICH object is affected. The evaluator has always sent it
 * and no template rendered it, so 19 of 28 rules alerted on a symptom with no
 * object: "Certificate not Ready" with no way to tell which certificate, in
 * which namespace, for which tenant.
 */
const SLO_ALERT_VARS: readonly NotificationTemplateVariable[] = [
  ...COMMON_VARS,
  { name: 'ruleName', type: 'string', required: true },
  { name: 'ruleId', type: 'string', required: true },
  { name: 'description', type: 'string', required: false },
  { name: 'value', type: 'string', required: false },
  { name: 'subject', type: 'string', required: false },
  { name: 'severity', type: 'string', required: false },
];

/**
 * Compact MJML wrapper. Keeps tests readable and operator-edit-friendly.
 * Most production styling is upstream of this in the Stalwart/Roundcube
 * branding layer; the seed templates are intentionally plain.
 */
/**
 * The core content of a notification, as a real list.
 *
 * Operator requirement: the ACTUAL content has to be visually separated from
 * the prose describing it. Run into a sentence, a digest's twelve items
 * collapse into a wall of text — HTML eats the newlines the plain-text build
 * relied on, so "as of 09:00: 1. Backup failed 2. Cert expiring …" arrives as
 * one paragraph.
 *
 * Pre-rendered HTML through a triple-stache, exactly like `{{{actionButtons}}}`
 * above it. A `{{#each}}` loop would be the obvious alternative, but this
 * renderer runs Handlebars in STRICT mode and the seed-consistency guard reads
 * every `{{ref}}` as a top-level variable — loop-scoped `{{subject}}` fails
 * both. The builder escapes each value with the same `escapeHtml` the action
 * buttons use, so nothing unescaped reaches the template.
 *
 * Inline styles, not classes: this is an email.
 */
const LIST_BLOCK = `<mj-text font-size="14px" line-height="22px">{{{itemsHtml}}}</mj-text>`;

function emailMjml(
  headline: string,
  paragraph: string,
  ctaText?: string,
  ctaUrl?: string,
  /** Emit the `itemList` block under the paragraph. Digest-style bodies only. */
  opts: { readonly list?: boolean } = {},
): string {
  // A template that names its own call to action keeps it — "Review your
  // account" beats a generic label. Everything else gets the per-category
  // buttons the dispatcher resolves, pre-rendered as MJML so the strict
  // renderer never sees loop-scoped variables. Never both: two button rows is
  // the same as having no primary action.
  const cta = ctaText && ctaUrl
    ? `<mj-button href="${ctaUrl}">${ctaText}</mj-button>`
    : '{{{actionButtons}}}';
  // The greeting is emitted by the WRAPPER, not by each template: the operator
  // requirement is that every notification addresses the person, and 58
  // templates each remembering to open with one is 58 chances to forget.
  // `{{greeting}}` is null for a mailbox-owner recipient — they have no
  // platform account and no name — and the `#if` collapses rather than
  // rendering "Hi ,".
  return `<mjml><mj-body><mj-section><mj-column>
{{#if greeting}}<mj-text font-size="14px" line-height="22px">{{greeting}}</mj-text>{{/if}}
<mj-text font-size="20px" font-weight="600">${headline}</mj-text>
<mj-text font-size="14px" line-height="22px">${paragraph}</mj-text>
${opts.list ? LIST_BLOCK : ''}
${cta}
{{#if occurredAt}}<mj-text font-size="12px" color="#999">Recorded at {{occurredAt}}.</mj-text>{{/if}}
<mj-text font-size="12px" color="#999">This is an automated notification from {{platformName}}.</mj-text>
</mj-column></mj-section></mj-body></mjml>`;
}

const TENANT_TEMPLATES: readonly SeedTemplate[] = [
  // ── security.password_reset ────────────────────────────────────────
  {
    categoryId: 'security.password_reset',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Password reset requested',
    bodyTemplate: emailMjml(
      'Password reset requested',
      'A password reset was requested for your account ({{userName}}). If this was you, follow the link in the separate reset email to choose a new password.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: COMMON_VARS,
  },
  {
    categoryId: 'security.password_reset',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Password reset requested',
    bodyTemplate: 'A password reset was requested for {{userName}} on {{occurredAt}}. If this was not you, contact support immediately.',
    bodyFormat: 'plaintext',
    variablesSchema: COMMON_VARS,
  },

  // ── security.password_changed ──────────────────────────────────────
  {
    categoryId: 'security.password_changed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your password was changed',
    bodyTemplate: emailMjml(
      'Your password was changed',
      'The password for {{userName}} was updated. If you did not make this change, please contact support.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: COMMON_VARS,
  },
  {
    categoryId: 'security.password_changed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Password changed',
    bodyTemplate: 'The password for {{userName}} was updated on {{occurredAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: COMMON_VARS,
  },

  // ── security.suspicious_activity ───────────────────────────────────
  // ── subscription.expiry_warning ────────────────────────────────────
  {
    categoryId: 'subscription.expiry_warning',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your subscription expires soon',
    bodyTemplate: emailMjml(
      'Subscription expiring soon',
      'The subscription for {{tenantName}} expires in {{daysUntilExpiry}} days, on {{expiresAt}}. Renew now to avoid service interruption.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'expiresAt', type: 'string', required: true },
      { name: 'daysUntilExpiry', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'subscription.expiry_warning',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Subscription expiring soon',
    bodyTemplate: 'Your subscription for {{tenantName}} expires in {{daysUntilExpiry}} days, on {{expiresAt}}. Renew to avoid service interruption.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'expiresAt', type: 'string', required: true },
      { name: 'daysUntilExpiry', type: 'string', required: false },
    ],
  },

  // ── admin.subscriptions_expiring ───────────────────────────────────
  {
    categoryId: 'admin.subscriptions_expiring',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{tenantCount}} subscription(s) expire within {{horizonDays}} days',
    bodyTemplate: emailMjml(
      'Subscriptions expiring',
      '{{tenantCount}} subscription(s) expire within the next {{horizonDays}} days, as of {{occurredAt}}: '
      + '{{tenantList}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'tenantCount', type: 'string', required: false },
      { name: 'horizonDays', type: 'string', required: false },
      { name: 'tenantList', type: 'list', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.subscriptions_expiring',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{tenantCount}} subscription(s) expiring',
    bodyTemplate: 'Within {{horizonDays}} days as of {{occurredAt}}: {{tenantList}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'tenantCount', type: 'string', required: false },
      { name: 'horizonDays', type: 'string', required: false },
      { name: 'tenantList', type: 'list', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },

  {
    categoryId: 'tenant.mail_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}}',
      '{{objectLabel}} on {{tenantName}} — {{severityLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.mail_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },

  // ── tenant.mailbox_migration ───────────────────────────────────────
  //
  // Its own templates, not the generic `{{subsystem}}: {{objectLabel}}`
  // bucket, so the subject can say the one thing a tenant wants to see:
  // WHICH mailbox, and whether it worked. The old shared line rendered
  // "IMAPSync migration: job (unnamed)".
  //
  // `mailboxAddress` is REQUIRED. A missing value must fail loudly at render
  // rather than produce a subject with a hole in it — which is how the
  // original defect stayed invisible.
  // ── certificate checks / recovery ───────────────────────────────────────
  //
  // Wording rules learned from a burst of false "Cert renewal failed" alarms:
  // say what the platform could not DO, never what it believes about a
  // certificate it failed to read; name the dependency; and give the count of
  // what is unknown rather than implying a per-domain verdict.
  {
    categoryId: 'admin.cert_check_unavailable',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate checks are not running',
    bodyTemplate: emailMjml(
      'Certificate checks are not running',
      'The platform could not reach {{dependency}}, so it cannot currently tell whether TLS '
      + 'certificates are renewing. {{uncheckedCount}} certificate(s) were left unchecked as of '
      + '{{occurredAt}}. Existing certificates keep serving traffic while this lasts — nothing '
      + 'expires because of it. {{detail}} {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dependency', type: 'string', required: true },
      { name: 'uncheckedCount', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_check_unavailable',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Certificate checks are not running',
    bodyTemplate:
      'Could not reach {{dependency}}, so certificate renewal status is unknown. '
      + '{{uncheckedCount}} certificate(s) unchecked as of {{occurredAt}}. Existing certificates '
      + 'keep serving. {{detail}} {{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dependency', type: 'string', required: true },
      { name: 'uncheckedCount', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_check_resumed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate checks are running again',
    bodyTemplate: emailMjml(
      'Certificate checks are running again',
      'The platform can reach {{dependency}} again and has resumed checking TLS certificate '
      + 'status. Checks were interrupted for {{outageLabel}}, ending {{occurredAt}}. '
      + '{{certificateSummary}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dependency', type: 'string', required: true },
      { name: 'outageLabel', type: 'string', required: true },
      { name: 'certificateSummary', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_check_resumed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Certificate checks are running again',
    bodyTemplate:
      'Reached {{dependency}} again; certificate status checks resumed after {{outageLabel}}, '
      + 'ending {{occurredAt}}. {{certificateSummary}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dependency', type: 'string', required: true },
      { name: 'outageLabel', type: 'string', required: true },
      { name: 'certificateSummary', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate for {{certSubject}} is valid again',
    bodyTemplate: emailMjml(
      'Certificate for {{certSubject}} is valid again',
      'The certificate for {{certSubject}} was {{previousState}} and has now been issued '
      + 'successfully. It is valid until {{expiresAt}}, as of {{occurredAt}}. No action is '
      + 'needed — this closes the earlier failure notice.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'expiresAt', type: 'string', required: true },
      { name: 'previousState', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.cert_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Certificate for {{certSubject}} is valid again',
    bodyTemplate:
      '{{certSubject}} was {{previousState}} and has now been issued. Valid until {{expiresAt}}, '
      + 'as of {{occurredAt}}. This closes the earlier failure notice.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'expiresAt', type: 'string', required: true },
      { name: 'previousState', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.mailbox_migration',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Mailbox migration of {{mailboxAddress}} {{outcomeLabel}}',
    bodyTemplate: emailMjml(
      'Mailbox migration of {{mailboxAddress}}',
      'The migration {{outcomeLabel}}{{#if sourceLabel}} (copying from {{sourceLabel}}){{/if}}. {{detail}} '
      + 'As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxAddress', type: 'string', required: true },
      { name: 'outcomeLabel', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'sourceLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.mailbox_migration',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Mailbox migration of {{mailboxAddress}} {{outcomeLabel}}',
    bodyTemplate:
      'The migration {{outcomeLabel}}{{#if sourceLabel}} (copying from {{sourceLabel}}){{/if}}. {{detail}} '
      + 'As of {{occurredAt}}. {{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxAddress', type: 'string', required: true },
      { name: 'outcomeLabel', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'sourceLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },

  // ── admin.notification_escalated ───────────────────────────────────
  {
    categoryId: 'admin.notification_escalated',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{count}} notification(s) unread for over {{ageHours}}h',
    bodyTemplate: emailMjml(
      'Unacknowledged notifications',
      // Only the admins' own notifications escalate (tenants' never do), so
      // reading the original — or "mark all as read" — is what clears it.
      '{{count}} notification(s) asking for action have not been read by any platform admin for '
      + 'more than {{ageHours}} hours, as of {{occurredAt}}. Each is listed once, with what it said. '
      + '{{summary}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'count', type: 'string', required: false },
      { name: 'ageHours', type: 'string', required: false },
      { name: 'summary', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.notification_escalated',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{count}} notification(s) unread for over {{ageHours}}h',
    bodyTemplate: '{{count}} notification(s) asking for action not read by any platform admin for more than '
      + '{{ageHours}}h as of {{occurredAt}}. Each is listed once. {{summary}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'count', type: 'string', required: false },
      { name: 'ageHours', type: 'string', required: false },
      { name: 'summary', type: 'list', required: false },
    ],
  },

  // ── platform.digest ────────────────────────────────────────────────
  {
    categoryId: 'platform.digest',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{itemCount}} notifications — {{summary}}',
    bodyTemplate: emailMjml(
      'Your notification digest',
      // The sentence DESCRIBES; the list below IS the content. Running the
      // items into this paragraph is what produced a wall of text.
      '{{itemCount}} notification(s) since your last digest, as of {{occurredAt}}:',
      undefined,
      undefined,
      { list: true },
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'itemCount', type: 'string', required: false },
      { name: 'summary', type: 'string', required: false },
      // `items` stays for the plaintext channels, which want line breaks, not
      // list markup. `itemList` feeds the HTML list.
      { name: 'items', type: 'string', required: false },
      { name: 'itemsHtml', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'platform.digest',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{itemCount}} notifications',
    // Plaintext channel: line breaks, not list markup. `{{items}}` already
    // arrives newline-separated, and the blank line keeps the description off
    // the content.
    bodyTemplate: '{{itemCount}} notification(s) as of {{occurredAt}}:\n\n{{items}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'itemCount', type: 'string', required: false },
      { name: 'summary', type: 'string', required: false },
      { name: 'items', type: 'string', required: false },
    ],
  },

  // ── Operational events ─────────────────────────────────────────────
  //
  // One category per subsystem, sharing an envelope-shaped template. These
  // replace ~20 call sites that wrote rows straight into the notifications
  // table with a hand-built title and message and NO category — so they could
  // never be emailed, pushed, muted, rate-limited or audited, and could not be
  // listed in the admin Sources screen at all.
  //
  // The shared shape is deliberately identity-first: which subsystem, which
  // object, what happened, when, and what to do. That is strictly more than
  // the strings it replaces, which named the object only when the author
  // happened to interpolate it.
  {
    categoryId: 'admin.storage_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.storage_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.node_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.node_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.database_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.database_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.mail_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.mail_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.platform_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.platform_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.tenant_integrity',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.tenant_integrity',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.domain_verification',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.domain_verification',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.backup_event',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: emailMjml(
      '{{subsystem}} — {{severityLabel}}',
      '{{objectLabel}}: {{detail}} {{items}} As of {{occurredAt}}. {{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.backup_event',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{subsystem}}: {{objectLabel}}',
    bodyTemplate: '{{detail}} ({{objectLabel}}, {{severityLabel}}) as of {{occurredAt}}.{{items}}\n{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subsystem', type: 'string', required: false },
      { name: 'objectLabel', type: 'string', required: false },
      { name: 'detail', type: 'string', required: false },
      { name: 'severityLabel', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },

  // ── admin.cluster_storage_capacity ─────────────────────────────────
  //
  // The node first, the cluster second. The severity is the fullest node's;
  // a subject showing only the cluster figure read "warning — 48.7%" while a
  // node sat at 82%, and looked like a threshold set far too low.
  {
    categoryId: 'admin.cluster_storage_capacity',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Cluster storage {{level}} — {{nodeName}} is {{nodePct}}% committed (cluster {{clusterPct}}%)',
    bodyTemplate: emailMjml(
      'Cluster storage capacity',
      '{{clusterDetail}} As of {{occurredAt}}. '
      + 'Committed is the full size of the volume replicas placed on a disk, not what has been written '
      + 'to them. Longhorn places replicas disk by disk, so a node near its limit refuses new replicas '
      + 'and volume growth there however much room the rest of the cluster has. '
      + '{{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'level', type: 'string', required: false },
      { name: 'nodeName', type: 'string', required: false },
      { name: 'nodePct', type: 'string', required: false },
      { name: 'clusterPct', type: 'string', required: false },
      { name: 'clusterDetail', type: 'string', required: false },
      // `worstNode` is no longer sent (`nodeName` and `nodePct` replace it)
      // but stays declared: an operator-edited template that still uses it
      // keeps validating.
      { name: 'worstNode', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cluster_storage_capacity',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Cluster storage {{level}} — {{nodeName}} is {{nodePct}}% committed (cluster {{clusterPct}}%)',
    bodyTemplate: '{{clusterDetail}} As of {{occurredAt}}. {{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'level', type: 'string', required: false },
      { name: 'nodeName', type: 'string', required: false },
      { name: 'nodePct', type: 'string', required: false },
      { name: 'clusterPct', type: 'string', required: false },
      { name: 'clusterDetail', type: 'string', required: false },
      // `worstNode` is no longer sent (`nodeName` and `nodePct` replace it)
      // but stays declared: an operator-edited template that still uses it
      // keeps validating.
      { name: 'worstNode', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },

  // ── admin.cluster_cpu_reservation ──────────────────────────────────
  //
  // Both numbers in the subject, always. The whole reason this category
  // exists is that a panel showing one of them — reserved — and calling it
  // usage sent an operator looking for a memory problem that was not there.
  // Every variable is optional: a bare {{x}} with nothing bound THROWS at
  // render time and the delivery is dropped, so a missing value must degrade
  // to an empty string rather than to silence.
  {
    categoryId: 'admin.cluster_cpu_reservation',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'CPU on {{nodeName}} is {{reservedPct}}% reserved but {{usedPct}}% used',
    bodyTemplate: emailMjml(
      'CPU reserved but not used',
      '{{nodeName}} has {{reservedPct}}% of its schedulable CPU reserved while running at '
      + '{{usedPct}}%, leaving {{freeCores}} cores that can be scheduled onto. '
      + '{{slackSummary}} As of {{occurredAt}}. '
      + 'Kubernetes places work by what pods reserve, not by what they use, so a node in this '
      + 'state refuses new work while running almost idle — and the refusal usually surfaces as '
      + 'something else: a quota message, or a pod evicted to make room for a routine job. '
      + '{{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: false },
      { name: 'reservedPct', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'freeCores', type: 'string', required: false },
      { name: 'slackSummary', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cluster_cpu_reservation',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'CPU {{reservedPct}}% reserved, {{usedPct}}% used on {{nodeName}}',
    bodyTemplate: '{{freeCores}} cores schedulable. {{slackSummary}} As of {{occurredAt}}. '
      + 'Scheduling uses reservations, not usage — the node can refuse work while idle. '
      + '{{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: false },
      { name: 'reservedPct', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'freeCores', type: 'string', required: false },
      { name: 'slackSummary', type: 'string', required: false },
      { name: 'recommendedAction', type: 'string', required: false },
    ],
  },

  // ── tenant.resource_saturation_* ───────────────────────────────────
  {
    categoryId: 'tenant.resource_saturation_warning',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{resource}} for {{tenantName}} is {{usedPct}}% used',
    bodyTemplate: emailMjml(
      'Resource nearing its limit',
      '{{tenantName}} has used {{used}}{{unit}} of its {{limit}}{{unit}} {{resource}} limit ({{usedPct}}%), '
      + 'as of {{occurredAt}}. Free some up or upgrade the plan before it is refused.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'resource', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'unit', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.resource_saturation_warning',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{resource}} is {{usedPct}}% used',
    bodyTemplate: '{{tenantName}}: {{resource}} at {{used}}{{unit}} of {{limit}}{{unit}} ({{usedPct}}%) as of {{occurredAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'resource', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'unit', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.resource_saturation_critical',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{resource}} limit reached for {{tenantName}}',
    bodyTemplate: emailMjml(
      'Resource limit reached',
      '{{tenantName}} has reached its {{resource}} limit — {{used}}{{unit}} of {{limit}}{{unit}} ({{usedPct}}%) '
      + 'as of {{occurredAt}}. Further use is being refused until space is freed or the plan is upgraded.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'resource', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'unit', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.resource_saturation_critical',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{resource}} limit reached',
    bodyTemplate: '{{tenantName}}: {{resource}} at {{used}}{{unit}} of {{limit}}{{unit}} ({{usedPct}}%) as of {{occurredAt}} — further use is refused.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'resource', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'unit', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.resource_saturation_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{resource}} for {{tenantName}} is back to normal ({{usedPct}}%)',
    bodyTemplate: emailMjml(
      'Resource back to normal',
      '{{tenantName}} is using {{used}}{{unit}} of its {{limit}}{{unit}} {{resource}} limit '
      + '({{usedPct}}%), as of {{occurredAt}}. The earlier warning is closed — it ran for '
      + '{{durationText}}. Nothing further is needed.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'resource', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'unit', type: 'string', required: false },
      { name: 'durationText', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.resource_saturation_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{resource}} back to normal ({{usedPct}}%)',
    bodyTemplate: '{{tenantName}}: {{resource}} at {{used}}{{unit}} of {{limit}}{{unit}} ({{usedPct}}%) as of {{occurredAt}} — warning closed after {{durationText}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'resource', type: 'string', required: false },
      { name: 'usedPct', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'unit', type: 'string', required: false },
      { name: 'durationText', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  // ── admin.email_quota_exceeded ─────────────────────────────────────
  {
    categoryId: 'admin.email_quota_exceeded',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{tenantLabel}}: {{domain}} reached its {{window}} sending limit',
    bodyTemplate: emailMjml(
      'Tenant sending limit saturated',
      '{{tenantLabel}}\'s domain {{domain}} sent {{used}} of {{limit}} messages ({{percent}}%) in the current '
      + '{{window}} window, as of {{occurredAt}}. The limit is per mail domain. Mail over it is accepted and '
      + 'held in the queue until {{releasesAt}}, then delivered; once the domain has as many messages '
      + 'waiting as its daily limit, new submissions are refused with a temporary error. The mail server '
      + 'counts every delivery attempt, retries included, so holding can start before this count reaches '
      + 'the limit.<br /><br />'
      + 'A saturated sender is the shape of both a compromised account and a deliverability risk to the '
      + 'whole platform.<br /><br />'
      + '<strong>Sending accounts:</strong> {{topSenders}}<br /><br />'
      + 'Which account is responsible decides the response: one unfamiliar address suggests a '
      + 'compromise, a single service address suggests a runaway integration, and traffic spread '
      + 'across the tenant\'s real mailboxes suggests they have simply outgrown the limit.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: false },
      { name: 'domain', type: 'string', required: false },
      { name: 'releasesAt', type: 'string', required: false },
      { name: 'window', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'percent', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
      { name: 'topSenders', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.email_quota_exceeded',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{tenantLabel}}: {{domain}} at its {{window}} sending limit',
    bodyTemplate: '{{tenantLabel}}: {{domain}} sent {{used}}/{{limit}} messages ({{percent}}%) this {{window}} as of {{occurredAt}}; mail over the limit is held until {{releasesAt}}. Sending accounts: {{topSenders}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: false },
      { name: 'domain', type: 'string', required: false },
      { name: 'releasesAt', type: 'string', required: false },
      { name: 'window', type: 'string', required: false },
      { name: 'used', type: 'string', required: false },
      { name: 'limit', type: 'string', required: false },
      { name: 'percent', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
      { name: 'topSenders', type: 'list', required: false },
    ],
  },

  // ── mailbox.quota_threshold / _exceeded ────────────────────────────
  //
  // Answers which tenant, which mailbox, what and when — the four things the
  // retired `mail-mailbox-over-quota` SLO alert could not say, because it read
  // a single global counter with no subject labels.
  {
    categoryId: 'mailbox.quota_threshold',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Mailbox {{mailboxAddress}} is {{percent}}% full',
    bodyTemplate: emailMjml(
      'Mailbox nearly full',
      'Mailbox {{mailboxAddress}} on {{tenantName}} has used {{usedMb}} MB of its {{quotaMb}} MB quota '
      + '({{percent}}%), as of {{occurredAt}}. Delete messages you no longer need, or increase the quota, '
      + 'before new mail starts being rejected.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxAddress', type: 'string', required: false },
      { name: 'percent', type: 'string', required: false },
      { name: 'usedMb', type: 'string', required: false },
      { name: 'quotaMb', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'mailbox.quota_threshold',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Mailbox {{mailboxAddress}} is {{percent}}% full',
    bodyTemplate: '{{mailboxAddress}} on {{tenantName}} has used {{usedMb}} of {{quotaMb}} MB ({{percent}}%) as of {{occurredAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxAddress', type: 'string', required: false },
      { name: 'percent', type: 'string', required: false },
      { name: 'usedMb', type: 'string', required: false },
      { name: 'quotaMb', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'mailbox.quota_exceeded',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Mailbox {{mailboxAddress}} is full — mail is being rejected',
    bodyTemplate: emailMjml(
      'Mailbox full',
      'Mailbox {{mailboxAddress}} on {{tenantName}} has reached its {{quotaMb}} MB quota ({{usedMb}} MB used, {{percent}}%) '
      + 'as of {{occurredAt}}. New mail addressed to it is being REJECTED. Delete messages or increase the '
      + 'quota to start receiving again.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxAddress', type: 'string', required: false },
      { name: 'percent', type: 'string', required: false },
      { name: 'usedMb', type: 'string', required: false },
      { name: 'quotaMb', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'mailbox.quota_exceeded',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Mailbox {{mailboxAddress}} is full',
    bodyTemplate: '{{mailboxAddress}} on {{tenantName}} is at {{percent}}% of its {{quotaMb}} MB quota ({{usedMb}} MB) as of {{occurredAt}} — new mail is being rejected.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxAddress', type: 'string', required: false },
      { name: 'percent', type: 'string', required: false },
      { name: 'usedMb', type: 'string', required: false },
      { name: 'quotaMb', type: 'string', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  // ── admin.mailbox_quota_fleet ──────────────────────────────────────
  {
    categoryId: 'admin.mailbox_quota_fleet',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{mailboxCount}} mailbox(es) over quota across {{tenantCount}} tenant(s)',
    bodyTemplate: emailMjml(
      'Mailboxes over storage quota',
      '{{mailboxCount}} mailbox(es) across {{tenantCount}} tenant(s) are at 100% of quota as of '
      + '{{occurredAt}} and are rejecting mail: {{mailboxList}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxCount', type: 'string', required: false },
      { name: 'tenantCount', type: 'string', required: false },
      { name: 'mailboxList', type: 'list', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.mailbox_quota_fleet',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{mailboxCount}} mailbox(es) over quota',
    bodyTemplate: '{{mailboxCount}} mailbox(es) across {{tenantCount}} tenant(s) at 100% of quota as of {{occurredAt}}: {{mailboxList}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxCount', type: 'string', required: false },
      { name: 'tenantCount', type: 'string', required: false },
      { name: 'mailboxList', type: 'list', required: false },
      { name: 'occurredAt', type: 'string', required: false },
    ],
  },

  // ── subscription.renewed ───────────────────────────────────────────
  {
    categoryId: 'subscription.renewed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Subscription renewed',
    bodyTemplate: emailMjml(
      'Subscription renewed',
      'The subscription for {{tenantName}} was renewed and now runs until {{newExpiresAt}}.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'newExpiresAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'subscription.renewed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Subscription renewed',
    bodyTemplate: 'Your subscription for {{tenantName}} was renewed. It now runs until {{newExpiresAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'newExpiresAt', type: 'string', required: false },
    ],
  },

  // ── subscription.changed ───────────────────────────────────────────
  {
    categoryId: 'subscription.changed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Subscription changed',
    bodyTemplate: emailMjml(
      'Subscription changed',
      'The subscription for {{tenantName}} changed from the {{oldPlanName}} plan to the {{newPlanName}} plan.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'oldPlanName', type: 'string', required: false },
      { name: 'newPlanName', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'subscription.changed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Subscription changed',
    bodyTemplate: '{{tenantName}}: plan changed from {{oldPlanName}} to {{newPlanName}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'oldPlanName', type: 'string', required: false },
      { name: 'newPlanName', type: 'string', required: false },
    ],
  },

  // ── account.sub_account_added ──────────────────────────────────────
  {
    categoryId: 'account.sub_account_added',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Sub-account added',
    bodyTemplate: emailMjml(
      'New sub-account added',
      'A new sub-account {{subAccountEmail}} was added to {{tenantName}}.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subAccountEmail', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'account.sub_account_added',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Sub-account added',
    bodyTemplate: 'A new sub-account ({{subAccountEmail}}) was added.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'subAccountEmail', type: 'string', required: true },
    ],
  },

  // ── tasks.scheduled_failure ────────────────────────────────────────
  {
    // Also mailed to the addresses a cron job opted into (its failure
    // contacts), who may have no platform account — so the body names the
    // account, the schedule and the reason itself rather than assuming the
    // reader can open the panel, and says why they are getting it.
    categoryId: 'tasks.scheduled_failure',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Scheduled task failed: {{taskName}}{{#if tenantName}} ({{tenantName}}){{/if}}',
    bodyTemplate: emailMjml(
      'Scheduled task failed',
      'The scheduled task <strong>{{taskName}}</strong>'
      + '{{#if tenantName}} of {{tenantName}}{{/if}} failed'
      + '{{#if failedRuns}} on {{failedRuns}} runs in a row{{/if}}.<br /><br />'
      + '{{#if schedule}}<strong>Schedule:</strong> {{schedule}}<br />{{/if}}'
      + '{{#if errorMessage}}<strong>Reason:</strong> {{errorMessage}}<br />{{/if}}'
      + '<br />{{#if failedRuns}}It runs again within the hour, so it is reported only once two runs '
      + 'in a row have failed: a single interrupted run sends nothing. {{/if}}'
      + 'While the task keeps failing you get at most one email about it per day. '
      + 'Who is emailed is set on the task under Cron Jobs in the control panel.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'taskName', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'schedule', type: 'string', required: false },
      { name: 'failedRuns', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tasks.scheduled_failure',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Scheduled task failed: {{taskName}}',
    bodyTemplate: 'The scheduled task "{{taskName}}" failed{{#if failedRuns}} on {{failedRuns}} runs in a row{{/if}}.'
      + '{{#if errorMessage}} {{errorMessage}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'errorMessage', type: 'string', required: false },
      ...COMMON_VARS,
      { name: 'taskName', type: 'string', required: true },
      { name: 'failedRuns', type: 'string', required: false },
    ],
  },

  // ── tenant.suspended ───────────────────────────────────────────────
  {
    categoryId: 'tenant.suspended',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your account has been suspended',
    bodyTemplate: emailMjml(
      'Account suspended',
      'Your account {{tenantName}} has been suspended. Contact support to restore access.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: COMMON_VARS,
  },
  {
    categoryId: 'tenant.suspended',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Account suspended',
    bodyTemplate: '{{tenantName}} was suspended on {{occurredAt}}. Contact support to restore access.',
    bodyFormat: 'plaintext',
    variablesSchema: COMMON_VARS,
  },

  // ── tenant.restored ────────────────────────────────────────────────
  {
    categoryId: 'tenant.restored',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your account has been restored',
    bodyTemplate: emailMjml(
      'Account restored',
      'Your account {{tenantName}} has been restored from its archive: its websites, applications, databases, mailboxes and domains are back, and you can sign in again. It stays suspended until it is reactivated, so its websites and mail are offline until then. Contact support to have it reactivated.{{#if mailboxNote}} {{mailboxNote}}{{/if}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxNote', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.restored',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Account restored',
    bodyTemplate: '{{tenantName}} was restored from its archive on {{occurredAt}}. It stays suspended until it is reactivated.{{#if mailboxNote}} {{mailboxNote}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'mailboxNote', type: 'string', required: false },
    ],
  },

  // ── tenant.archive_scheduled ───────────────────────────────────────
  {
    categoryId: 'tenant.archive_scheduled',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your account will be archived on {{dueDate}}',
    bodyTemplate: emailMjml(
      'Account will be archived',
      'Your account {{tenantName}} is suspended. On {{dueDate}} it will be archived: nobody can sign in to it any more, and its websites, applications, mailboxes and domains are removed. A full backup is kept for a limited time, from which it can be restored. Contact support before that date to keep the account.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dueDate', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.archive_scheduled',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Account will be archived on {{dueDate}}',
    bodyTemplate: '{{tenantName}} is suspended and will be archived on {{dueDate}}: sign-in stops and its websites, applications, mailboxes and domains are removed. Contact support before then to keep the account.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dueDate', type: 'string', required: true },
    ],
  },

  // ── tenant.archived ────────────────────────────────────────────────
  {
    categoryId: 'tenant.archived',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your account has been archived',
    bodyTemplate: emailMjml(
      'Account archived',
      'Your account {{tenantName}} has been archived and is no longer active. Nobody can sign in to it, and its websites, applications, mailboxes and domains have been removed. Your hosting provider keeps a full backup of it {{keptUntil}} and can restore the account from it. Contact them if you need it back.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'keptUntil', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.archived',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Account archived',
    bodyTemplate: '{{tenantName}} was archived on {{occurredAt}}: sign-in is closed and its websites, applications, mailboxes and domains are removed. Its backup is kept {{keptUntil}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'keptUntil', type: 'string', required: true },
    ],
  },

  // ── tenant.deleted ─────────────────────────────────────────────────
  {
    categoryId: 'tenant.deleted',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your account is being deleted',
    bodyTemplate: emailMjml(
      'Account deletion in progress',
      'Your account {{tenantName}} is being permanently deleted. This action cannot be undone.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: COMMON_VARS,
  },
  {
    categoryId: 'tenant.deleted',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Account deletion in progress',
    bodyTemplate: '{{tenantName}} is being permanently deleted, effective {{occurredAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: COMMON_VARS,
  },
  // ── tenant.deletion_scheduled ──────────────────────────────────────
  {
    categoryId: 'tenant.deletion_scheduled',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your account will be deleted on {{dueDate}}',
    bodyTemplate: emailMjml(
      'Account will be deleted',
      'Your account {{tenantName}} is archived. On {{dueDate}} it will be permanently deleted. Contact support before that date to keep the account.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dueDate', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.deletion_scheduled',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Account will be deleted on {{dueDate}}',
    bodyTemplate: '{{tenantName}} is archived and will be permanently deleted on {{dueDate}}. Contact support before then to keep the account.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'dueDate', type: 'string', required: true },
    ],
  },
  // ── R4/R6 PR 4: send-quota notifications ──
  {
    categoryId: 'tenant.email_quota_warning',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{domain}}: email sending at {{percent}}% of the {{window}} limit',
    bodyTemplate: emailMjml(
      'Email usage at {{percent}}%',
      '{{domain}} has sent {{used}} of {{limit}} messages ({{percent}}%) in the current '
      + '{{window}} window, as of {{occurredAt}}. The limit applies to each of your mail domains on its '
      + 'own. Messages beyond it are accepted and held until the window resets ({{releasesAt}}), then '
      + 'delivered. Every delivery attempt counts, retries included, so holding can start a little '
      + 'before this count reaches the limit.<br /><br />'
      + '<strong>Sending accounts:</strong> {{topSenders}}<br /><br />'
      + 'This is the point at which an unexpected address is still worth checking — after the '
      + 'limit is reached, mail is already being held.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'domain', type: 'string', required: false },
      { name: 'releasesAt', type: 'string', required: false },
      { name: 'window', type: 'string', required: true },
      { name: 'percent', type: 'string', required: true },
      { name: 'used', type: 'string', required: true },
      { name: 'limit', type: 'string', required: true },
      { name: 'topSenders', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.email_quota_warning',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{domain}}: email sending at {{percent}}% of the {{window}} limit',
    bodyTemplate: '{{domain}}: {{used}} of {{limit}} messages sent this {{window}} as of {{occurredAt}}. Sending accounts: {{topSenders}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'domain', type: 'string', required: false },
      { name: 'window', type: 'string', required: true },
      { name: 'percent', type: 'string', required: true },
      { name: 'used', type: 'string', required: true },
      { name: 'limit', type: 'string', required: true },
      { name: 'topSenders', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.email_quota_exceeded',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{domain}}: email sending limit reached ({{window}})',
    bodyTemplate: emailMjml(
      'Sending limit reached',
      '{{domain}} has sent {{used}} of {{limit}} messages in the current {{window}} window, '
      + 'as of {{occurredAt}}. Further messages from this domain are accepted and held until '
      + '{{releasesAt}}, then delivered — nothing is discarded. Once the domain has as many messages '
      + 'waiting as its daily limit, new messages are refused with a temporary error and your mail '
      + 'program keeps them to send again. The limit applies to each of your mail domains on its own, '
      + 'and every delivery attempt counts, retries included.<br /><br />'
      + '<strong>Sending accounts:</strong> {{topSenders}}<br /><br />'
      + 'If an address here is not one you expect to be sending, change its password — that is '
      + 'the usual sign of a compromised mailbox. If this is your normal volume, contact support '
      + 'to raise the limit.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'domain', type: 'string', required: false },
      { name: 'releasesAt', type: 'string', required: false },
      { name: 'window', type: 'string', required: true },
      { name: 'used', type: 'string', required: true },
      { name: 'limit', type: 'string', required: true },
      { name: 'topSenders', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'tenant.email_quota_exceeded',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{domain}}: email sending limit reached ({{window}})',
    bodyTemplate: '{{domain}}: {{used}} of {{limit}} messages sent ({{percent}}%) this {{window}} as of {{occurredAt}} — further messages are held until {{releasesAt}}, then delivered. Sending accounts: {{topSenders}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'domain', type: 'string', required: false },
      { name: 'releasesAt', type: 'string', required: false },
      { name: 'window', type: 'string', required: true },
      { name: 'used', type: 'string', required: true },
      { name: 'limit', type: 'string', required: true },
      { name: 'percent', type: 'string', required: false },
      { name: 'topSenders', type: 'list', required: false },
    ],
  },

  {
    categoryId: 'tls.certificate_failed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate could not be issued for {{hostname}}',
    bodyTemplate: emailMjml(
      'Certificate could not be issued',
      'We could not obtain a TLS certificate for {{hostname}}: {{errorMessage}} ' +
        'The current certificate expires {{expiresAt}}. ' +
        'Visitors will see a security warning until this is resolved. ' +
        'The most common cause is DNS for the domain not yet pointing at the platform.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'hostname', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'expiresAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tls.certificate_failed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Certificate failed for {{hostname}}',
    bodyTemplate: 'TLS certificate for {{hostname}} could not be issued: {{errorMessage}}'
      + ' The current certificate expires {{expiresAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'hostname', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'expiresAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tls.certificate_issued',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate active for {{hostname}}',
    bodyTemplate: emailMjml(
      'Certificate active',
      'A TLS certificate for {{hostname}} is active until {{expiresAt}}. '
        + 'Renewal is automatic — no action is needed.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'hostname', type: 'string', required: true },
      { name: 'expiresAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tls.certificate_issued',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Certificate active for {{hostname}}',
    bodyTemplate: 'A TLS certificate for {{hostname}} is active until {{expiresAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'hostname', type: 'string', required: true },
      { name: 'expiresAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tls.certificate_fallback',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Using per-hostname certificates for {{hostname}}',
    bodyTemplate: emailMjml(
      'Wildcard certificate unavailable',
      'The wildcard certificate for {{hostname}} could not be issued ({{errorMessage}}, current certificate expires ' +
        '{{expiresAt}}), so each hostname is being ' +
        'secured with its own certificate instead. Your sites stay reachable over HTTPS; new subdomains just need ' +
        'their own certificate until the wildcard succeeds. We keep retrying it in the background.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'hostname', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'expiresAt', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tls.certificate_fallback',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Wildcard unavailable for {{hostname}}',
    bodyTemplate:
      'Using per-hostname certificates for {{hostname}} while the wildcard is retried: {{errorMessage}}'
      + ' (current certificate expires {{expiresAt}})',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'hostname', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'expiresAt', type: 'string', required: false },
    ],
  },
];

const ADMIN_TEMPLATES: readonly SeedTemplate[] = [
  {
    categoryId: 'admin.cert_issuance_failed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate issuance failed for {{certSubject}}',
    bodyTemplate: emailMjml(
      'Certificate issuance failed',
      'The certificate for {{certSubject}} (tenant {{tenantName}}) could not be issued: {{errorMessage}}. ' +
        'The hostname has no valid certificate until this is resolved.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'tenantName', type: 'string', required: false },
      { name: 'errorMessage', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_issuance_failed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Cert issuance failed',
    bodyTemplate: 'Certificate for {{certSubject}} could not be issued: {{errorMessage}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
    ],
  },

  {
    categoryId: 'admin.cert_expiring',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'TLS certificate expiring',
    bodyTemplate: emailMjml(
      'Certificate expiring soon',
      'The certificate for {{certSubject}} expires on {{expiresAt}}.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'expiresAt', type: 'string', required: true },
      { name: 'daysUntilExpiry', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_expiring',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Certificate expiring',
    bodyTemplate: 'Certificate for {{certSubject}} expires on {{expiresAt}}.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'expiresAt', type: 'string', required: true },
      { name: 'daysUntilExpiry', type: 'string', required: false },
    ],
  },

  {
    categoryId: 'admin.cert_renewal_failed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Certificate renewal failed',
    bodyTemplate: emailMjml(
      'Certificate renewal failed',
      'Renewal of certificate {{certSubject}} failed: {{errorMessage}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.cert_renewal_failed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Cert renewal failed',
    bodyTemplate: 'Renewal of {{certSubject}} failed.{{#if errorMessage}} {{errorMessage}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'errorMessage', type: 'string', required: false },
      ...COMMON_VARS,
      { name: 'certSubject', type: 'string', required: true },
    ],
  },

  {
    categoryId: 'admin.backup_failed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Backup failed: {{backupName}}',
    bodyTemplate: emailMjml(
      'Backup failed',
      'Backup "{{backupName}}" failed: {{errorMessage}} {{items}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'backupName', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
    ],
  },
  {
    categoryId: 'admin.backup_failed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Backup failed: {{backupName}}',
    bodyTemplate: 'Backup "{{backupName}}" failed.{{#if errorMessage}} {{errorMessage}}{{/if}}{{items}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'errorMessage', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
      ...COMMON_VARS,
      { name: 'backupName', type: 'string', required: true },
    ],
  },

  // ── Freshness: backups that STOPPED, and backups that never started ──
  //
  // Every variable below is `required: true` and appears unconditionally in the
  // body. No {{#if}}: a Handlebars conditional whose variable is missing renders
  // EMPTY, which would silently turn "3 runs missed" into a blank — the exact
  // shape of silent loss these two categories exist to detect.
  {
    categoryId: 'admin.backup_stale',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Backups have stopped: {{backupName}}',
    bodyTemplate: emailMjml(
      'Backups have stopped running',
      '"{{backupName}}" has missed {{missedFires}} scheduled run(s). Its last successful '
      + 'backup was {{lastSuccessAge}} ago, on schedule {{schedule}}. {{detail}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'backupName', type: 'string', required: true },
      { name: 'missedFires', type: 'string', required: true },
      { name: 'lastSuccessAge', type: 'string', required: true },
      { name: 'schedule', type: 'string', required: true },
      { name: 'detail', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.backup_stale',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Backups have stopped: {{backupName}}',
    bodyTemplate: '"{{backupName}}" has missed {{missedFires}} scheduled run(s) on {{schedule}}. '
      + 'Last success {{lastSuccessAge}} ago. {{detail}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'backupName', type: 'string', required: true },
      { name: 'missedFires', type: 'string', required: true },
      { name: 'lastSuccessAge', type: 'string', required: true },
      { name: 'schedule', type: 'string', required: true },
      { name: 'detail', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.backup_never_run',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Backup has never run: {{backupName}}',
    bodyTemplate: emailMjml(
      'A backup schedule has never succeeded',
      '"{{backupName}}" has been scheduled on {{schedule}} for {{configuredAge}} and has '
      + 'never recorded a successful run. This is setup rather than a regression — check the '
      + 'destination, its credentials, and that the schedule is not suspended. {{detail}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'backupName', type: 'string', required: true },
      { name: 'schedule', type: 'string', required: true },
      { name: 'configuredAge', type: 'string', required: true },
      { name: 'detail', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.backup_never_run',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Backup has never run: {{backupName}}',
    bodyTemplate: '"{{backupName}}" ({{schedule}}) has existed {{configuredAge}} and has never '
      + 'succeeded. Setup problem, not a regression. {{detail}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'backupName', type: 'string', required: true },
      { name: 'schedule', type: 'string', required: true },
      { name: 'configuredAge', type: 'string', required: true },
      { name: 'detail', type: 'string', required: true },
    ],
  },

  {
    categoryId: 'admin.backup_target_unreachable',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Backup target unreachable',
    bodyTemplate: emailMjml(
      'Backup target unreachable',
      'The backup target {{targetName}} cannot be reached: {{errorMessage}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'targetName', type: 'string', required: true },
      { name: 'errorMessage', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.backup_target_unreachable',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Backup target unreachable',
    bodyTemplate: 'Backup target {{targetName}} is unreachable.{{#if errorMessage}} {{errorMessage}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'errorMessage', type: 'string', required: false },
      ...COMMON_VARS,
      { name: 'targetName', type: 'string', required: true },
    ],
  },

  {
    categoryId: 'admin.node_down',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[NODE] {{nodeName}} is down',
    bodyTemplate: emailMjml(
      'Cluster node down',
      'Node {{nodeName}} is reporting NotReady.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.node_down',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[NODE] {{nodeName}} is down',
    bodyTemplate: 'Node {{nodeName}} is NotReady.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
    ],
  },

  // Node memory events = kernel SystemOOM + kubelet evictions ONLY. The
  // subject is the event's own {{headline}} ("Tenant pods evicted (node disk
  // pressure)", "Node ran out of memory (kernel OOM killer)"): a fixed
  // "Tenant evictions (memory pressure)" subject used to sit on container OOM
  // kills, which are neither. Container kills: admin.tenant_pod_oom /
  // admin.system_pod_oom.
  ...((['admin.node_memory_event_critical', 'admin.node_memory_event_warning'] as const).flatMap(
    (categoryId): SeedTemplate[] => {
      const vars: readonly NotificationTemplateVariable[] = [
        ...COMMON_VARS,
        { name: 'nodeName', type: 'string', required: true },
        { name: 'headline', type: 'string', required: true },
        { name: 'summary', type: 'list', required: true },
        { name: 'advice', type: 'string', required: true },
      ];
      return [
        {
          categoryId,
          channel: 'email',
          locale: 'en',
          subjectTemplate: '{{headline}} on {{nodeName}}',
          bodyTemplate: emailMjml('{{headline}}', 'Node {{nodeName}}: {{summary}} {{advice}}'),
          bodyFormat: 'mjml',
          variablesSchema: vars,
        },
        {
          categoryId,
          channel: 'in_app',
          locale: 'en',
          subjectTemplate: '{{headline}}',
          bodyTemplate: 'Node {{nodeName}}: {{summary}}\n{{advice}}',
          bodyFormat: 'plaintext',
          variablesSchema: vars,
        },
      ];
    },
  )),

  {
    categoryId: 'admin.custom_deployment_failed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Custom deployment failed: {{deploymentName}} ({{tenantLabel}})',
    bodyTemplate: emailMjml(
      'Custom deployment failed',
      'Tenant {{tenantLabel}} — deployment {{deploymentName}} entered a failed state: {{reason}} '
      + 'The container keeps restarting until the image/config is fixed or the deployment is stopped. '
      + 'Investigate in the tenant’s Custom Containers tab.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: true },
      { name: 'deploymentName', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.custom_deployment_failed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Custom deployment failed: {{deploymentName}}',
    bodyTemplate: 'Tenant {{tenantLabel}} — {{deploymentName}} failed: {{reason}} It keeps restarting until fixed or stopped (Custom Containers tab).',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: true },
      { name: 'deploymentName', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.security_hardening_drift',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Security hardening drift detected',
    bodyTemplate: emailMjml(
      'Security hardening drift',
      'Node {{nodeName}} has drifted from baseline: {{driftSummary}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
      { name: 'driftSummary', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.security_hardening_drift',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Hardening drift',
    bodyTemplate: 'Hardening drift on {{nodeName}}.{{#if driftSummary}} {{driftSummary}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'driftSummary', type: 'string', required: false },
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.slo_alert_critical',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[SLO CRITICAL] {{ruleName}}{{#if subject}} — {{subject}}{{/if}}',
    bodyTemplate: emailMjml(
      'SLO alert firing: {{ruleName}}',
      '{{#if subject}}Affected: {{subject}}. {{/if}}{{description}}'
      + '{{#if value}} Current value: {{value}}.{{/if}}'
      + ' (rule {{ruleId}}, severity {{severity}})',
    ),
    bodyFormat: 'mjml',
    variablesSchema: SLO_ALERT_VARS,
  },
  {
    categoryId: 'admin.slo_alert_critical',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[SLO CRITICAL] {{ruleName}}{{#if subject}} — {{subject}}{{/if}}',
    bodyTemplate: '{{#if subject}}Affected: {{subject}}. {{/if}}{{description}}'
      + '{{#if value}} Current value: {{value}}.{{/if}}'
      + ' (rule {{ruleId}}, severity {{severity}})',
    bodyFormat: 'plaintext',
    variablesSchema: SLO_ALERT_VARS,
  },
  {
    categoryId: 'admin.slo_alert_resolved',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[SLO RESOLVED] {{ruleName}}{{#if subject}} — {{subject}}{{/if}}',
    bodyTemplate: emailMjml(
      'SLO alert resolved: {{ruleName}}',
      '{{ruleName}} recovered{{#if subject}} for {{subject}}{{/if}} at {{occurredAt}}. '
      + '{{description}}{{#if value}} Last value: {{value}}.{{/if}} '
      + '(rule {{ruleId}}, severity {{severity}}). No further action required.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: SLO_ALERT_VARS,
  },
  {
    categoryId: 'admin.slo_alert_resolved',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[SLO RESOLVED] {{ruleName}}{{#if subject}} — {{subject}}{{/if}}',
    bodyTemplate: '{{ruleName}} recovered{{#if subject}} for {{subject}}{{/if}} at {{occurredAt}}'
      + ' (rule {{ruleId}}, severity {{severity}}).',
    bodyFormat: 'plaintext',
    variablesSchema: SLO_ALERT_VARS,
  },
  {
    categoryId: 'admin.slo_alert_warning',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[SLO WARNING] {{ruleName}}{{#if subject}} — {{subject}}{{/if}}',
    bodyTemplate: emailMjml(
      'SLO alert firing: {{ruleName}}',
      '{{#if subject}}Affected: {{subject}}. {{/if}}{{description}}'
      + '{{#if value}} Current value: {{value}}.{{/if}}'
      + ' (rule {{ruleId}}, severity {{severity}})',
    ),
    bodyFormat: 'mjml',
    variablesSchema: SLO_ALERT_VARS,
  },
  {
    categoryId: 'admin.slo_alert_warning',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[SLO WARNING] {{ruleName}}{{#if subject}} — {{subject}}{{/if}}',
    bodyTemplate: '{{#if subject}}Affected: {{subject}}. {{/if}}{{description}}'
      + '{{#if value}} Current value: {{value}}.{{/if}}'
      + ' (rule {{ruleId}}, severity {{severity}})',
    bodyFormat: 'plaintext',
    variablesSchema: SLO_ALERT_VARS,
  },
  // ── tenant workloads down / auto-heal failed ──────────────────────
  // `detail` and `lastHealError` are referenced ONLY inside {{#if}}. A bare
  // {{x}} for a variable the dispatcher did not pass THROWS under Handlebars
  // strict mode and the send is dropped silently, so an optional variable that
  // is not guarded turns a delivered alert into no alert at all.
  {
    categoryId: 'admin.tenant_workloads_down',
    channel: 'email',
    locale: 'en',
    // One per tenant, its workloads as a list — or one per node when the
    // tenants' pinned node being down is the cause (`tenantName` then reads
    // "Tenants pinned to <node>"). `healSummary` says whether auto-heal ran.
    subjectTemplate: '{{tenantName}}: workloads down',
    bodyTemplate: emailMjml(
      'Tenant workloads down',
      'Down since {{downSince}} ({{downMinutes}} minutes){{#if namespace}} in namespace {{namespace}}{{/if}}: {{workloads}} '
        + 'Cause: {{reasonLabel}} [{{reason}}]. {{healSummary}}'
        + '{{#if lastHealError}} Last recovery error: {{lastHealError}}{{/if}}'
        + '{{#if detail}} Cluster reported: {{detail}}{{/if}} '
        + '{{recommendedAction}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'namespace', type: 'string', required: false },
      // `workload` and `healAttempts` are no longer sent (`workloads` and
      // `healSummary` replace them) but stay declared: an operator-edited
      // template that still uses them keeps validating.
      { name: 'workload', type: 'string', required: false },
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
      { name: 'downMinutes', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
      { name: 'reasonLabel', type: 'string', required: true },
      { name: 'healAttempts', type: 'string', required: false },
      { name: 'healSummary', type: 'string', required: true },
      { name: 'recommendedAction', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'lastHealError', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.tenant_workloads_down',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{tenantName}}: workloads down',
    bodyTemplate: 'Down for {{downMinutes}} min: {{workloads}} Cause: {{reasonLabel}}. {{healSummary}}'
      + '{{#if lastHealError}} {{lastHealError}}{{/if}} {{recommendedAction}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'namespace', type: 'string', required: false },
      // `workload` and `healAttempts` are no longer sent (`workloads` and
      // `healSummary` replace them) but stay declared: an operator-edited
      // template that still uses them keeps validating.
      { name: 'workload', type: 'string', required: false },
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
      { name: 'downMinutes', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
      { name: 'reasonLabel', type: 'string', required: true },
      { name: 'healAttempts', type: 'string', required: false },
      { name: 'healSummary', type: 'string', required: true },
      { name: 'recommendedAction', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'lastHealError', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.workloads_down',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Not running: {{workloads}}',
    bodyTemplate: emailMjml(
      'Your applications are not running',
      'Not running since {{downSince}}: {{workloads}} Cause: {{reasonLabel}}. '
        + 'We could not restart them automatically, so your site or database may be unreachable. '
        + 'Our operators have been alerted at the same time as you and are already on it — '
        + 'you do not need to report it.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      // No longer sent (`workloads` replaces it); declared for edited templates.
      { name: 'workload', type: 'string', required: false },
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
      { name: 'reasonLabel', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.workloads_down',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Not running: {{workloads}}',
    bodyTemplate: 'Not running since {{downSince}} ({{reasonLabel}}): {{workloads}} '
      + 'Automatic restart did not succeed. Our operators are alerted and working on it.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      // No longer sent (`workloads` replaces it); declared for edited templates.
      { name: 'workload', type: 'string', required: false },
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
      { name: 'reasonLabel', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.tenant_database_access_lost',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'The platform cannot log in to {{count}} tenant database instance(s)',
    bodyTemplate: emailMjml(
      'Tenant database login lost',
      'The platform can no longer log in as administrator to these database instances, so their SQL '
        + 'Manager, logical backups and restores fail. Each entry says why. Where the login was refused, '
        + 'open the instance and choose Repair database access: the database restarts once and comes back '
        + 'with the platform\'s login. Where the database has not answered for an hour, check its pod — a '
        + 'repair does not help there. The instances and what failed: {{tenantList}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'count', type: 'string', required: true },
      { name: 'tenantList', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'admin.tenant_database_access_lost',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Platform cannot log in to {{count}} tenant database(s)',
    bodyTemplate: 'A refused login: Repair database access (restarts the database once). No answer for an hour: check the pod. {{tenantList}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'count', type: 'string', required: true },
      { name: 'tenantList', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'admin.tenant_database_access_restored',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'The platform can log in to {{count}} tenant database instance(s) again',
    bodyTemplate: emailMjml(
      'Tenant database login restored',
      'The platform can log in as administrator to these database instances again; their SQL Manager, '
        + 'backups and restores work again: {{tenantList}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'count', type: 'string', required: true },
      { name: 'tenantList', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'admin.tenant_database_access_restored',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Platform login to {{count}} tenant database(s) restored',
    bodyTemplate: 'Backups and the SQL Manager work again: {{tenantList}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'count', type: 'string', required: true },
      { name: 'tenantList', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'admin.tenant_workloads_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '{{tenantName}}: workloads running again',
    bodyTemplate: emailMjml(
      'Tenant workloads running again',
      'Running again after {{downMinutes}} minutes (down since {{downSince}}): {{workloads}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
      { name: 'downMinutes', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.tenant_workloads_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '{{tenantName}}: workloads running again',
    bodyTemplate: 'Running again after {{downMinutes}} min: {{workloads}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
      { name: 'downMinutes', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.workloads_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Running again: {{workloads}}',
    bodyTemplate: emailMjml(
      'Your applications are running again',
      'Running again (not running since {{downSince}}): {{workloads}} You do not need to do anything.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.workloads_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Running again: {{workloads}}',
    bodyTemplate: 'Running again (not running since {{downSince}}): {{workloads}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'workloads', type: 'list', required: true },
      { name: 'downSince', type: 'string', required: true },
    ],
  },
  // Database backups overdue / working again. `databases` is one item per
  // database — tenant (admin copy only), instance, database, last good backup
  // or "never", and the last attempt's error — as a list on every channel.
  {
    categoryId: 'admin.database_backup_stale',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Database backups overdue: {{databaseCount}} database(s){{#if tenantName}} of "{{tenantName}}"{{/if}}',
    bodyTemplate: emailMjml(
      'Tenant database backups overdue',
      'These databases had no good backup in the scheduled backup run of {{missedRun}} '
        + '({{databaseCount}} database(s) in {{tenantCount}} tenant(s)): {{databases}} '
        + 'The files snapshot still copies each database\'s own files, but from the running server, '
        + 'so those copies are not guaranteed to restore. Fix the reason given for each database, '
        + 'then run a backup of the tenant.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
      { name: 'databaseCount', type: 'string', required: true },
      { name: 'tenantCount', type: 'string', required: true },
      { name: 'missedRun', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.database_backup_stale',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Database backups overdue: {{databaseCount}} database(s){{#if tenantName}} of "{{tenantName}}"{{/if}}',
    bodyTemplate: 'No good backup in the scheduled run of {{missedRun}}: {{databases}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
      { name: 'databaseCount', type: 'string', required: true },
      { name: 'tenantCount', type: 'string', required: true },
      { name: 'missedRun', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.database_backup_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Database backups working again: {{databaseCount}} database(s){{#if tenantName}} of "{{tenantName}}"{{/if}}',
    bodyTemplate: emailMjml(
      'Tenant database backups working again',
      'These databases that were reported overdue have been backed up again: {{databases}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
      { name: 'databaseCount', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.database_backup_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Database backups working again: {{databaseCount}} database(s){{#if tenantName}} of "{{tenantName}}"{{/if}}',
    bodyTemplate: 'Backed up again: {{databases}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
      { name: 'databaseCount', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.database_backup_stale',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your database backups are overdue',
    bodyTemplate: emailMjml(
      'Your database backups are overdue',
      'These databases were not backed up successfully in the scheduled backup run of {{missedRun}}: {{databases}} '
        + 'Our operators have been alerted at the same time. If the reason given is one you can fix '
        + 'in your database, fixing it lets the next nightly backup succeed.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
      { name: 'missedRun', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.database_backup_stale',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Your database backups are overdue',
    bodyTemplate: 'Not backed up successfully in the scheduled run of {{missedRun}}: {{databases}} Our operators are alerted.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
      { name: 'missedRun', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.database_backup_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Your database backups are working again',
    bodyTemplate: emailMjml(
      'Your database backups are working again',
      'These databases have been backed up again: {{databases}} You do not need to do anything.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'tenant.database_backup_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Your database backups are working again',
    bodyTemplate: 'Backed up again: {{databases}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'databases', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'tenant.workload_disk_limit',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Restarted after reaching its disk limit: {{workloads}}',
    bodyTemplate: emailMjml(
      'An application was restarted',
      'These applications wrote more to their own container filesystem than the per-application '
        + 'limit allows, so the platform restarted them on a clean filesystem: {{workloads}} '
        + 'Your files and databases on your storage were not touched. Temporary files, caches and '
        + 'logs written outside your storage count towards this limit. If it happens again, move '
        + 'that data to your storage, or ask your platform operator to raise the limit.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'workloads', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'tenant.workload_disk_limit',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'Restarted after reaching its disk limit: {{workloads}}',
    bodyTemplate: 'Restarted on a clean filesystem after writing more than its local disk limit:{{workloads}}\n'
      + 'Files and databases on your storage were not touched. Move temporary data to your storage, '
      + 'or ask your platform operator to raise the limit.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'workloads', type: 'list', required: true },
    ],
  },
  {
    categoryId: 'admin.wal_archive_failing',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Database WAL archiving is failing ({{clusterName}})',
    bodyTemplate: emailMjml(
      'WAL archiving failing',
      'Continuous WAL archiving for database {{clusterName}} is failing and pg_wal is at '
        + '{{pressurePercent}}% of the data volume. Fix the backup target sink — if it keeps failing, '
        + 'archiving will be auto-disabled to prevent a full volume. {{reason}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'clusterName', type: 'string', required: true },
      { name: 'pressurePercent', type: 'string', required: true },
      { name: 'reason', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.wal_archive_failing',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'WAL archiving failing',
    bodyTemplate: 'WAL archiving for {{clusterName}} is failing (pg_wal at {{pressurePercent}}%). Fix the backup target.{{#if reason}} {{reason}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'reason', type: 'string', required: false },
      ...COMMON_VARS,
      { name: 'clusterName', type: 'string', required: true },
      { name: 'pressurePercent', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.wal_archive_auto_disabled',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'WAL archiving AUTO-DISABLED on {{clusterName}} — backups are off',
    bodyTemplate: emailMjml(
      'WAL archiving auto-disabled',
      'WAL archiving for database {{clusterName}} was automatically DISABLED because it kept failing '
        + 'and pg_wal was filling the data volume. The database is protected from a full-disk outage, '
        + 'but there is NO point-in-time recovery until you fix the backup target and re-enable '
        + 'archiving (Settings → Backups). {{reason}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'clusterName', type: 'string', required: true },
      { name: 'reason', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.wal_archive_auto_disabled',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'WAL archiving auto-disabled',
    bodyTemplate: 'WAL archiving for {{clusterName}} was auto-disabled (kept failing + filling disk). No PITR until you fix the target + re-enable.{{#if reason}} {{reason}}{{/if}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      { name: 'reason', type: 'string', required: false },
      ...COMMON_VARS,
      { name: 'clusterName', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.wal_archive_recovered',
    channel: 'email',
    locale: 'en',
    subjectTemplate: 'Database WAL archiving is working again ({{clusterName}})',
    bodyTemplate: emailMjml(
      'WAL archiving is working again',
      'WAL archiving for database {{clusterName}} reaches the backup target again, after failing for '
        + '{{failedFor}}, as of {{occurredAt}}. No action is needed — this closes the earlier failure notice.',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'clusterName', type: 'string', required: true },
      { name: 'failedFor', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'admin.wal_archive_recovered',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: 'WAL archiving working again',
    bodyTemplate: 'WAL archiving for {{clusterName}} works again after failing for {{failedFor}}, as of {{occurredAt}}. This closes the earlier failure notice.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'clusterName', type: 'string', required: true },
      { name: 'failedFor', type: 'string', required: true },
    ],
  },
  // ── admin.email_abuse_warning / _critical (send-limit saturation) ──
  ...(['admin.email_abuse_warning', 'admin.email_abuse_critical'] as const).flatMap((categoryId): SeedTemplate[] => {
    const crit = categoryId.endsWith('critical');
    const tag = crit ? '[MAIL CRITICAL]' : '[MAIL]';
    const abuseVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: true },
      { name: 'domain', type: 'string', required: true },
      { name: 'rateLimited', type: 'string', required: true },
      { name: 'quotaRejected', type: 'string', required: true },
      { name: 'total', type: 'string', required: true },
      { name: 'window', type: 'string', required: true },
      { name: 'recommendedAction', type: 'string', required: true },
    ];
    return [
      {
        categoryId,
        channel: 'email',
        locale: 'en',
        subjectTemplate: `${tag} Outbound send-limit saturation: {{tenantLabel}}`,
        bodyTemplate: emailMjml(
          'Outbound send-limit saturation: {{tenantLabel}}',
          'Tenant {{tenantLabel}} (domain {{domain}}) generated {{total}} rate-limited / quota-rejected '
          + 'outbound messages in the last {{window}} ({{rateLimited}} rate-limited, {{quotaRejected}} '
          + 'quota-rejected). This is a runaway sender or early abuse. Recommended action: {{recommendedAction}}.',
        ),
        bodyFormat: 'mjml',
        variablesSchema: abuseVars,
      },
      {
        categoryId,
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: `${tag} Send-limit saturation: {{tenantLabel}}`,
        bodyTemplate: '{{tenantLabel}} ({{domain}}): {{total}} rate-limited/quota-rejected in {{window}} '
          + '({{rateLimited}} RL / {{quotaRejected}} QR). {{recommendedAction}}.',
        bodyFormat: 'plaintext',
        variablesSchema: abuseVars,
      },
    ];
  }),

  // ── admin.mail_blocklisted (DNSBL listing) ──
  {
    categoryId: 'admin.mail_blocklisted',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[MAIL] Sending IP {{ip}} listed on {{list}}',
    bodyTemplate: emailMjml(
      'Mail IP blocklisted: {{ip}}',
      'Server-role node IP {{ip}} is listed on the {{list}} DNS blocklist ({{severity}}). Outbound mail '
      + 'to some providers will be rejected or junked until the IP is delisted. Check the listing and '
      + 'request delisting: {{lookupUrl}}',
      'Open listing',
      '{{lookupUrl}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'ip', type: 'string', required: true },
      { name: 'list', type: 'string', required: true },
      { name: 'severity', type: 'string', required: true },
      { name: 'lookupUrl', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.mail_blocklisted',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[MAIL] {{ip}} listed on {{list}}',
    bodyTemplate: 'Sending IP {{ip}} is listed on {{list}} ({{severity}}). Outbound deliverability is '
      + 'degraded — request delisting. {{lookupUrl}}',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'ip', type: 'string', required: true },
      { name: 'list', type: 'string', required: true },
      { name: 'severity', type: 'string', required: true },
      { name: 'lookupUrl', type: 'string', required: false },
    ],
  },

  // ── tenant.custom_deployment_failed (the tenant's half of admin.custom_deployment_failed) ──
  {
    categoryId: 'tenant.custom_deployment_failed',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[CONTAINER] {{deploymentName}} failed to start',
    bodyTemplate: emailMjml(
      '{{deploymentName}} failed to start',
      'Your container {{deploymentName}} could not start: {{reason}} It keeps retrying until '
      + 'the cause is fixed or you stop it.',
      // No CTA of its own: the dispatcher's action buttons are absolute URLs
      // to the Custom Containers tab (action-path.ts); a `{{panelUrl}}` here
      // would be a relative, dead link in an email.
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'deploymentName', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
    ],
  },
  {
    categoryId: 'tenant.custom_deployment_failed',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[CONTAINER] {{deploymentName}} failed to start',
    bodyTemplate: 'Your container {{deploymentName}} could not start: {{reason}} It keeps retrying '
      + 'until the cause is fixed or you stop it.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'deploymentName', type: 'string', required: true },
      { name: 'reason', type: 'string', required: true },
    ],
  },

  // ── tenant.custom_deployment_rolled_back (auto-update failed) ──
  {
    categoryId: 'tenant.custom_deployment_rolled_back',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[CONTAINER] Auto-update rolled back: {{deploymentName}}',
    bodyTemplate: emailMjml(
      'Auto-update rolled back: {{deploymentName}}',
      'A new image was published for {{deploymentName}} and pulled automatically, but the container '
      + 'did not start. The previous image ({{restoredDigest}}) has been restored and auto-update has '
      + 'been switched OFF for this container so it cannot happen again unattended. The image that '
      + 'failed was {{failedDigest}}. Re-enable auto-update once the upstream image is fixed.',
      'Open containers',
      '{{panelUrl}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'deploymentName', type: 'string', required: true },
      { name: 'failedDigest', type: 'string', required: true },
      { name: 'restoredDigest', type: 'string', required: true },
      { name: 'panelUrl', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'tenant.custom_deployment_rolled_back',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[CONTAINER] Auto-update rolled back: {{deploymentName}}',
    bodyTemplate: 'A new image for {{deploymentName}} failed to start. The previous image '
      + '({{restoredDigest}}) was restored and auto-update is now OFF for this container.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'deploymentName', type: 'string', required: true },
      { name: 'failedDigest', type: 'string', required: true },
      { name: 'restoredDigest', type: 'string', required: true },
      { name: 'panelUrl', type: 'string', required: false },
    ],
  },

  // ── admin.mail_health_degraded (a health component is FAILING) ──
  {
    categoryId: 'admin.mail_health_degraded',
    channel: 'email',
    locale: 'en',
    subjectTemplate: '[MAIL] Health check failing: {{component}}',
    bodyTemplate: emailMjml(
      'Mail health degraded: {{component}}',
      'The mail-server {{component}} check is FAILING on {{mailHostname}}.{{detail}} {{items}} '
      + '{{impact}} Open Monitoring → Mail for the full component '
      + 'breakdown and per-probe remediation.',
      'Open mail monitoring',
      '{{panelUrl}}',
    ),
    bodyFormat: 'mjml',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'component', type: 'string', required: true },
      { name: 'mailHostname', type: 'string', required: true },
      // Pre-rendered, already leading-space-padded, or empty. Templates cannot
      // do conditionals, so an absent detail must render as nothing at all
      // rather than as a stray separator.
      { name: 'detail', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
      // What it means for mail (componentImpact): the standby copy and the disk
      // headroom do not stop delivery, the other components do.
      { name: 'impact', type: 'string', required: false },
      { name: 'panelUrl', type: 'string', required: false },
    ],
  },
  {
    categoryId: 'admin.mail_health_degraded',
    channel: 'in_app',
    locale: 'en',
    subjectTemplate: '[MAIL] {{component}} check failing',
    bodyTemplate: 'The mail-server {{component}} check is FAILING on {{mailHostname}}.{{detail}}{{items}}\n'
      + '{{impact}} See Monitoring → Mail.',
    bodyFormat: 'plaintext',
    variablesSchema: [
      ...COMMON_VARS,
      { name: 'component', type: 'string', required: true },
      { name: 'mailHostname', type: 'string', required: true },
      { name: 'detail', type: 'string', required: false },
      { name: 'items', type: 'list', required: false },
      { name: 'impact', type: 'string', required: false },
      { name: 'panelUrl', type: 'string', required: false },
    ],
  },

  // ── admin.tenant_resource_saturation_warning / _critical ──
  ...(['admin.tenant_resource_saturation_warning', 'admin.tenant_resource_saturation_critical'] as const).flatMap((categoryId): SeedTemplate[] => {
    const crit = categoryId.endsWith('critical');
    const tag = crit ? '[RESOURCE]' : '[RESOURCE]';
    const satVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: true },
      { name: 'resource', type: 'string', required: true },
      { name: 'usedPct', type: 'string', required: true },
      { name: 'used', type: 'string', required: true },
      { name: 'limit', type: 'string', required: true },
      { name: 'unit', type: 'string', required: true },
    ];
    const verb = crit ? 'reached its' : 'is approaching its';
    return [
      {
        categoryId,
        channel: 'email',
        locale: 'en',
        subjectTemplate: `${tag} ${crit ? 'Tenant at resource limit' : 'Tenant resource usage high'}: {{tenantLabel}} ({{resource}})`,
        bodyTemplate: emailMjml(
          `${crit ? 'Tenant at resource limit' : 'Tenant resource usage high'}: {{tenantLabel}}`,
          `Tenant {{tenantLabel}} ${verb} {{resource}} limit — {{used}}{{unit}} of {{limit}}{{unit}} ({{usedPct}}%). `
          + `${crit ? 'Workloads may be throttled, OOM-killed, or unable to write. Raise the limit/plan or investigate the workload.' : 'Consider raising the limit/plan or checking for a runaway workload.'}`,
        ),
        bodyFormat: 'mjml',
        variablesSchema: satVars,
      },
      {
        categoryId,
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: `${tag} {{tenantLabel}} {{resource}} {{usedPct}}%`,
        bodyTemplate: `{{tenantLabel}} ${verb} {{resource}} limit: {{used}}{{unit}} / {{limit}}{{unit}} ({{usedPct}}%).`,
        bodyFormat: 'plaintext',
        variablesSchema: satVars,
      },
    ];
  }),

  // ── admin.tenant_resource_saturation_recovered ──
  ...((): SeedTemplate[] => {
    const okVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: true },
      { name: 'resource', type: 'string', required: true },
      { name: 'usedPct', type: 'string', required: true },
      { name: 'used', type: 'string', required: true },
      { name: 'limit', type: 'string', required: true },
      { name: 'unit', type: 'string', required: true },
      { name: 'durationText', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.tenant_resource_saturation_recovered',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[RESOURCE] Back to normal: {{tenantLabel}} ({{resource}})',
        bodyTemplate: emailMjml(
          'Tenant resource back to normal: {{tenantLabel}}',
          'Tenant {{tenantLabel}} is back under its {{resource}} warning threshold — '
          + '{{used}}{{unit}} of {{limit}}{{unit}} ({{usedPct}}%). The episode ran for '
          + '{{durationText}}. No action required.',
        ),
        bodyFormat: 'mjml',
        variablesSchema: okVars,
      },
      {
        categoryId: 'admin.tenant_resource_saturation_recovered',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[RESOURCE] {{tenantLabel}} {{resource}} back to normal ({{usedPct}}%)',
        bodyTemplate: '{{tenantLabel}} {{resource}} at {{used}}{{unit}} / {{limit}}{{unit}} ({{usedPct}}%) — closed after {{durationText}}.',
        bodyFormat: 'plaintext',
        variablesSchema: okVars,
      },
    ];
  })(),

  // ── Node reboot lifecycle ──
  ...((): SeedTemplate[] => {
    const rebootVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
    ];
    const startupVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
      { name: 'downtimeText', type: 'string', required: true },
      { name: 'bootedAtText', type: 'string', required: true },
      { name: 'announcementNote', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.tenant_auto_repinned',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[TENANT] {{tenantName}} was re-pinned off offline node {{strandedOn}}',
        bodyTemplate: emailMjml(
          '{{tenantName}} was automatically re-pinned',
          'Tenant {{tenantName}} was pinned to {{strandedOn}}, which went offline. Because the '
          + 'tenant is on the HA storage tier its data has a replica on a healthy node, so the '
          + 'pin was cleared and the workloads can reschedule. No data was moved or lost. '
          + 'Re-pin it deliberately once {{strandedOn}} is back if you want it to live there.',
        ),
        bodyFormat: 'mjml',
        variablesSchema: [
          ...COMMON_VARS,
          { name: 'tenantName', type: 'string', required: true },
          { name: 'strandedOn', type: 'string', required: true },
        ],
      },
      {
        categoryId: 'admin.tenant_auto_repinned',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[TENANT] {{tenantName}} re-pinned off {{strandedOn}}',
        bodyTemplate: 'HA-tier tenant {{tenantName}} was pinned to offline node {{strandedOn}}. '
          + 'Its data has a live replica elsewhere, so the pin was cleared and it can reschedule.',
        bodyFormat: 'plaintext',
        variablesSchema: [
          { name: 'tenantName', type: 'string', required: true },
          { name: 'strandedOn', type: 'string', required: true },
        ],
      },
      {
        categoryId: 'admin.node_rebooting',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} is shutting down',
        bodyTemplate: emailMjml(
          'Node {{nodeName}} is shutting down',
          'Cluster node {{nodeName}} reported a graceful shutdown and has left Ready. Workloads '
          + 'on it are being drained. You will get a "startup complete" notification when it is '
          + 'back, with the downtime.',
        ),
        bodyFormat: 'mjml',
        variablesSchema: rebootVars,
      },
      {
        categoryId: 'admin.node_rebooting',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} is shutting down',
        bodyTemplate: 'Cluster node {{nodeName}} reported a graceful shutdown and has left Ready. Workloads are being drained.',
        bodyFormat: 'plaintext',
        variablesSchema: rebootVars,
      },
      {
        categoryId: 'admin.node_startup_complete',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} startup complete ({{downtimeText}} down)',
        bodyTemplate: emailMjml(
          'Node {{nodeName}} is back',
          'Cluster node {{nodeName}} has started again and is Ready{{bootedAtText}}. Approximate '
          + 'downtime: {{downtimeText}}. {{announcementNote}}',
        ),
        bodyFormat: 'mjml',
        variablesSchema: startupVars,
      },
      {
        categoryId: 'admin.node_startup_complete',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} startup complete',
        bodyTemplate: '{{nodeName}} has started again and is Ready{{bootedAtText}}. Approximate downtime: {{downtimeText}}. {{announcementNote}}',
        bodyFormat: 'plaintext',
        variablesSchema: startupVars,
      },
    ];
  })(),

  // ── Node back online: the all-clear for a "down" that ended without a reboot ──
  ...((): SeedTemplate[] => {
    const backVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
      { name: 'downtimeText', type: 'string', required: true },
      { name: 'downAtText', type: 'string', required: true },
      { name: 'backAtText', type: 'string', required: true },
      { name: 'bootNote', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.node_back_online',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} is back ({{downtimeText}} down)',
        bodyTemplate: emailMjml(
          'Node {{nodeName}} is back',
          'Cluster node {{nodeName}} is Ready again. It was NotReady for about {{downtimeText}}, '
          + 'from {{downAtText}} to {{backAtText}}. {{bootNote}}',
        ),
        bodyFormat: 'mjml',
        variablesSchema: backVars,
      },
      {
        categoryId: 'admin.node_back_online',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} is back',
        bodyTemplate: '{{nodeName}} is Ready again after about {{downtimeText}} NotReady ({{downAtText}} to {{backAtText}}). {{bootNote}}',
        bodyFormat: 'plaintext',
        variablesSchema: backVars,
      },
    ];
  })(),

  // ── Node membership: joined / removed ──
  ...((): SeedTemplate[] => {
    const joinedVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
      { name: 'nodeRole', type: 'string', required: true },
      { name: 'addresses', type: 'string', required: true },
      { name: 'k8sVersion', type: 'string', required: true },
      { name: 'graceNote', type: 'string', required: true },
    ];
    const removedVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'nodeName', type: 'string', required: true },
      { name: 'nodeRole', type: 'string', required: true },
      { name: 'addresses', type: 'string', required: true },
      { name: 'removalDetail', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.node_joined',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} joined the cluster as a {{nodeRole}}',
        bodyTemplate: emailMjml(
          'Node {{nodeName}} joined the cluster',
          'Cluster node {{nodeName}} registered with Kubernetes as a {{nodeRole}} at {{occurredAt}}. '
          + 'Addresses: {{addresses}}. Kubernetes version: {{k8sVersion}}. {{graceNote}}',
        ),
        bodyFormat: 'mjml',
        variablesSchema: joinedVars,
      },
      {
        categoryId: 'admin.node_joined',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} joined the cluster',
        bodyTemplate: '{{nodeName}} joined as a {{nodeRole}}. Addresses: {{addresses}}. Kubernetes {{k8sVersion}}. {{graceNote}}',
        bodyFormat: 'plaintext',
        variablesSchema: joinedVars,
      },
      {
        categoryId: 'admin.node_removed',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} was removed from the cluster',
        bodyTemplate: emailMjml(
          'Node {{nodeName}} was removed from the cluster',
          'Cluster node {{nodeName}} ({{nodeRole}}, {{addresses}}) is no longer part of the cluster, '
          + 'as of {{occurredAt}}. {{removalDetail}}',
        ),
        bodyFormat: 'mjml',
        variablesSchema: removedVars,
      },
      {
        categoryId: 'admin.node_removed',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[NODE] {{nodeName}} was removed from the cluster',
        bodyTemplate: '{{nodeName}} ({{nodeRole}}, {{addresses}}) is no longer part of the cluster. {{removalDetail}}',
        bodyFormat: 'plaintext',
        variablesSchema: removedVars,
      },
    ];
  })(),

  // ── Tenant placement: storage failover / not on its primary node ──
  // One notification per reconciler pass, listing every tenant it concerns:
  // a node-wide storage stall salvages many volumes at once, and one message
  // per tenant would bury the one fact that matters (it was the node).
  ...((): SeedTemplate[] => {
    const placementVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'summary', type: 'string', required: true },
      { name: 'details', type: 'list', required: true },
      { name: 'guidance', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.tenant_storage_failover',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[STORAGE] Storage failover: {{summary}}',
        bodyTemplate: emailMjml(
          'Storage failover: {{summary}}',
          'Longhorn lost every replica of the volume(s) below, salvaged them and restarted the '
          + 'workloads. Each filesystem was shut down and remounted, and databases ran crash '
          + 'recovery. {{details}} {{guidance}}',
        ),
        bodyFormat: 'mjml',
        variablesSchema: placementVars,
      },
      {
        categoryId: 'admin.tenant_storage_failover',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[STORAGE] Storage failover: {{summary}}',
        bodyTemplate: '{{details}}\n{{guidance}}',
        bodyFormat: 'plaintext',
        variablesSchema: placementVars,
      },
      {
        categoryId: 'admin.tenant_misplaced',
        channel: 'email',
        locale: 'en',
        subjectTemplate: '[PLACEMENT] Not on its primary node: {{summary}}',
        bodyTemplate: emailMjml(
          'Not on its primary node: {{summary}}',
          '{{details}} {{guidance}}',
        ),
        bodyFormat: 'mjml',
        variablesSchema: placementVars,
      },
      {
        categoryId: 'admin.tenant_misplaced',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '[PLACEMENT] Not on its primary node: {{summary}}',
        bodyTemplate: '{{details}}\n{{guidance}}',
        bodyFormat: 'plaintext',
        variablesSchema: placementVars,
      },
    ];
  })(),

  // ── admin.tenant_pod_oom (Phase 1d) ──
  ...((): SeedTemplate[] => {
    const oomVars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'tenantLabel', type: 'string', required: true },
      { name: 'podName', type: 'string', required: true },
      { name: 'containerName', type: 'string', required: true },
      { name: 'restartCount', type: 'string', required: true },
      { name: 'killSummary', type: 'string', required: true },
      { name: 'killDetail', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.tenant_pod_oom',
        channel: 'email',
        locale: 'en',
        // No "[OOM]" tag: killSummary says what the evidence supports, and
        // for an unconfirmed SIGKILL that is explicitly NOT an OOM claim.
        subjectTemplate: 'Tenant workload {{killSummary}}: {{tenantLabel}} ({{containerName}})',
        bodyTemplate: emailMjml(
          'Tenant workload {{killSummary}}: {{tenantLabel}}',
          'Container {{containerName}} in pod {{podName}} (tenant {{tenantLabel}}) {{killDetail}} '
          + 'The container has restarted {{restartCount}} time(s).',
        ),
        bodyFormat: 'mjml',
        variablesSchema: oomVars,
      },
      {
        categoryId: 'admin.tenant_pod_oom',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: '{{tenantLabel}}: {{containerName}} {{killSummary}}',
        bodyTemplate: '{{tenantLabel}} — {{containerName}} in {{podName}} {{killDetail}}'
          + ' ({{restartCount}} restart(s))',
        bodyFormat: 'plaintext',
        variablesSchema: oomVars,
      },
    ];
  })(),

  // ── admin.system_pod_oom: a PLATFORM container OOM-killed / SIGKILLed ──
  ...((): SeedTemplate[] => {
    const vars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      { name: 'component', type: 'string', required: true },
      { name: 'podName', type: 'string', required: true },
      { name: 'containerName', type: 'string', required: true },
      { name: 'nodeName', type: 'string', required: true },
      { name: 'restartCount', type: 'string', required: true },
      { name: 'killSummary', type: 'string', required: true },
      { name: 'killDetail', type: 'string', required: true },
    ];
    return [
      {
        categoryId: 'admin.system_pod_oom',
        channel: 'email',
        locale: 'en',
        subjectTemplate: 'Platform workload {{killSummary}}: {{component}} ({{containerName}}) on {{nodeName}}',
        bodyTemplate: emailMjml(
          'Platform workload {{killSummary}}: {{component}}',
          'Container {{containerName}} in pod {{podName}} ({{component}}) {{killDetail}} '
          + 'The container has restarted {{restartCount}} time(s).',
        ),
        bodyFormat: 'mjml',
        variablesSchema: vars,
      },
      {
        categoryId: 'admin.system_pod_oom',
        channel: 'in_app',
        locale: 'en',
        subjectTemplate: 'Platform workload {{killSummary}}: {{component}} ({{containerName}})',
        bodyTemplate: '{{component}} — {{containerName}} in {{podName}} {{killDetail}} ({{restartCount}} restart(s))',
        bodyFormat: 'plaintext',
        variablesSchema: vars,
      },
    ];
  })(),

  // ── Monthly bandwidth (BW-3): admin (with tenantLabel) + tenant variants ──
  ...([
    { categoryId: 'admin.tenant_bandwidth_warning', admin: true, crit: false },
    { categoryId: 'admin.tenant_bandwidth_critical', admin: true, crit: true },
    { categoryId: 'tenant.bandwidth_warning', admin: false, crit: false },
    { categoryId: 'tenant.bandwidth_exceeded', admin: false, crit: true },
  ] as const).flatMap(({ categoryId, admin, crit }): SeedTemplate[] => {
    const vars: readonly NotificationTemplateVariable[] = [
      ...COMMON_VARS,
      ...(admin ? [{ name: 'tenantLabel', type: 'string' as const, required: true }] : []),
      { name: 'usedPct', type: 'string' as const, required: true },
      { name: 'used', type: 'string' as const, required: true },
      { name: 'limit', type: 'string' as const, required: true },
    ];
    const who = admin ? 'Tenant {{tenantLabel}} has' : 'You have';
    const subj = admin
      ? (crit ? '[BANDWIDTH] Cap active: {{tenantLabel}}' : '[BANDWIDTH] Usage high: {{tenantLabel}}')
      : (crit ? 'Your sites are paused — bandwidth limit reached' : 'Bandwidth usage at {{usedPct}}%');
    const body = crit
      ? `${who} reached the monthly bandwidth limit ({{used}} of {{limit}} GB, {{usedPct}}%). `
        + `${admin ? 'The tenant\'s sites are capped (HTTP 509) until the month resets — raise the limit/plan to restore serving now.' : 'Your sites are temporarily unavailable (HTTP 509) until the month resets. Upgrade your plan to restore them now.'}`
      : `${who} used {{usedPct}}% of the monthly bandwidth allowance ({{used}} of {{limit}} GB). `
        + `${admin ? 'At 100% the tenant is capped until the month resets.' : 'At 100% your sites will be temporarily unavailable until the month resets — upgrade your plan to avoid interruption.'}`;
    return [
      { categoryId, channel: 'email', locale: 'en', subjectTemplate: subj, bodyTemplate: emailMjml(subj.replace(/^\[BANDWIDTH\] /, ''), body), bodyFormat: 'mjml', variablesSchema: vars },
      { categoryId, channel: 'in_app', locale: 'en', subjectTemplate: subj, bodyTemplate: body, bodyFormat: 'plaintext', variablesSchema: vars },
    ];
  }),
];


/**
 * Rows written by hand, one per (category, channel) for the two channels
 * whose bodies genuinely differ: MJML for email, short plaintext for the
 * in-app feed.
 */
const HAND_AUTHORED_TEMPLATES: readonly SeedTemplate[] = [
  ...TENANT_TEMPLATES,
  ...ADMIN_TEMPLATES,
];

/**
 * ── Channel seed strategy ──────────────────────────────────────────────
 *
 * EVERY delivery channel needs a seed template for EVERY category. A
 * channel with no template is not "unconfigured" — the dispatcher looks
 * one up, finds nothing, and drops the message with `no_template`. The
 * operator sees an enabled channel producing silence, and the only trace
 * is a row in the delivery log.
 *
 * That is exactly what shipped with the ntfy channel: `ntfy` joined
 * `NOTIFICATION_CHANNEL_ID` and `notification_providers` with zero
 * template rows behind it, and the dispatcher quietly borrowed the
 * `in_app` body instead — so ntfy messages could never be edited,
 * previewed, versioned or restored like every other channel's.
 *
 * This Record is `Record<NotificationChannelId, …>` on purpose: it is
 * TOTAL over the contract enum, so adding a channel to
 * `NOTIFICATION_CHANNEL_ID` in @insula/api-contracts is a **compile
 * error here** until that channel declares how its templates are
 * produced. `npm run typecheck` fails before any test runs.
 *
 * The companion runtime guard (notifications/seed-consistency.test.ts)
 * then asserts the strategy actually yielded one row per category — a
 * `hand-authored` declaration alone proves nothing.
 */
type ChannelSeedStrategy =
  /** Bodies are written out per category in the arrays above. */
  | { readonly kind: 'hand-authored' }
  /**
   * Bodies are generated from another channel's rows. Derivation — not a
   * second hand-written set — is what keeps `variablesSchema` identical
   * to the source: Handlebars runs in strict mode, so a body referencing
   * a variable the dispatcher does not pass throws, and the send is
   * silently skipped. A hand-maintained copy drifts; a derived one cannot.
   */
  | {
      readonly kind: 'derived';
      readonly from: NotificationChannelId;
      readonly transform: (source: SeedTemplate) => SeedTemplate;
    };

/**
 * ntfy is a phone push: a title, a short plaintext line, and a tap
 * target. The in-app feed entry is already written to that shape (median
 * body 80 chars, longest 215), so it is the right source — the push says
 * what the bell says. Click-through, priority and severity tags are added
 * by the publisher from the category, not by the template.
 */
function toNtfyTemplate(source: SeedTemplate): SeedTemplate {
  return {
    categoryId: source.categoryId,
    channel: 'ntfy',
    locale: source.locale,
    // ntfy clamps titles around 250 bytes; the publisher slices at 200.
    subjectTemplate: source.subjectTemplate,
    bodyTemplate: source.bodyTemplate,
    // Never markdown: ntfy renders markdown only for clients that opted in
    // via the X-Markdown header, which the publisher does not send.
    bodyFormat: 'plaintext',
    variablesSchema: source.variablesSchema,
  };
}

const CHANNEL_SEED_STRATEGY: Record<NotificationChannelId, ChannelSeedStrategy> = {
  in_app: { kind: 'hand-authored' },
  email: { kind: 'hand-authored' },
  ntfy: { kind: 'derived', from: 'in_app', transform: toNtfyTemplate },
};

function buildSeedTemplates(): readonly SeedTemplate[] {
  const derived: SeedTemplate[] = [];
  for (const [channel, strategy] of Object.entries(CHANNEL_SEED_STRATEGY)) {
    if (strategy.kind !== 'derived') continue;
    for (const source of HAND_AUTHORED_TEMPLATES) {
      if (source.channel !== strategy.from) continue;
      const row = strategy.transform(source);
      if (row.channel !== channel) {
        // A transform that mislabels its output would silently produce a
        // duplicate of the source channel instead of the derived one.
        throw new Error(
          `notification seed: '${channel}' transform emitted channel '${row.channel}'`,
        );
      }
      derived.push(row);
    }
  }
  return [...HAND_AUTHORED_TEMPLATES, ...derived];
}

export const ALL_SEED_TEMPLATES: readonly SeedTemplate[] = buildSeedTemplates();
