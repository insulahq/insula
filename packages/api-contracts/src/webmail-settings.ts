import { z } from 'zod';
import { webmailEngineSchema } from './mailboxes.js';

// RFC-1123 DNS hostname, shared by the URL-host check below and the
// mailServerHostname field. Dot-separated labels, ≥2 labels (FQDN).
const DNS_HOSTNAME_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

// Accept an http(s) URL with a valid DNS hostname. We don't force a
// particular TLD so corporate intranets can use internal FQDNs, but the
// host MUST be a clean DNS name: the webmail-router reconciler interpolates
// it into a Traefik `Host(`<host>`)` match rule AND the stalwart-jmap-cors
// Access-Control-Allow-Origin, so a crafted value with backticks/parens
// (match-rule injection) must be rejected here. The reconciler
// (resolveWebmailHostOrigin) re-validates as defence-in-depth.
const webmailUrlSchema = z
  .string()
  .min(1)
  .max(255)
  .url()
  .refine((v) => {
    try {
      const u = new URL(v);
      return (
        (u.protocol === 'http:' || u.protocol === 'https:') &&
        DNS_HOSTNAME_RE.test(u.hostname)
      );
    } catch {
      return false;
    }
  }, 'must be an http(s) URL with a valid DNS hostname');

/** Default lifetime of an automatic mail-server ban (see `mailBanExpiryHours`). */
export const MAIL_BAN_EXPIRY_HOURS_DEFAULT = 24;
export const MAIL_BAN_EXPIRY_HOURS_MIN = 1;
/** One year — beyond that, "never" says what is meant. */
export const MAIL_BAN_EXPIRY_HOURS_MAX = 8760;

/**
 * The mail server's spam thresholds (see `spamJunkScore` / `spamRejectScore`).
 * The defaults are Stalwart's own: Junk at a score of 5, nothing refused.
 */
export const MAIL_SPAM_JUNK_SCORE_DEFAULT = 5;
export const MAIL_SPAM_JUNK_SCORE_MIN = 1;
export const MAIL_SPAM_JUNK_SCORE_MAX = 20;
/** Above this, "do not refuse" says what is meant. */
export const MAIL_SPAM_REJECT_SCORE_MAX = 50;

export const updateWebmailSettingsSchema = z.object({
  defaultWebmailUrl: webmailUrlSchema.optional(),
  // Phase 3.A.1: the platform-wide mail server hostname Stalwart
  // advertises on SMTP/IMAP banners and in its TLS certificate.
  // All customer `mail.<domain>` records CNAME to this hostname.
  mailServerHostname: z
    .string()
    .trim()
    .min(1)
    .max(253)
    // RFC-1123 DNS hostname. This value is interpolated into a Traefik
    // match rule `Host(`<host>`) && …` by the mail-acme-override-route
    // reconciler, so it MUST be constrained here so a crafted value with
    // backticks/parentheses can never reach the reconciler (match-rule
    // injection). See backend/src/modules/mail-admin/mail-acme-override-route.ts.
    .regex(
      /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i,
      'must be a valid DNS hostname',
    )
    .optional(),
  // (R6 PR 1) the old `emailSendRateLimitDefault` field is retired —
  // send limits resolve through hosting_plans now.
  // (R4 PR 4) sending-protection enforcement mode: off = evaluator
  // disabled; notify (default) = threshold notifications only; auto =
  // notifications + automatic throttle/suspend on complaint thresholds.
  // 'auto' retired 2026-09-15 with FBL — it only ever acted on complaint rates.
  mailEnforcementMode: z.enum(['off', 'notify']).optional(),
  // ADR-039 Phase 10: which webmail UI the platform mints handoff
  // tokens for. The backend already maps `roundcube` → `?_task=login&_jwt=`
  // and `bulwark` → `/_impersonate?token=` in generateWebmailToken.
  defaultWebmailEngine: webmailEngineSchema.optional(),
  // 2026-05-18: Webmail feature visibility — three independent flags
  // that hide the matching tab/icon in the webmail UI via CSS. The
  // underlying Stalwart DAV endpoints stay reachable (DAV clients
  // like Thunderbird and iOS continue working) — this is UI-only.
  // All default to false (hidden) so the fresh-install experience
  // is mail-only.
  webmailShowContacts: z.boolean().optional(),
  webmailShowCalendar: z.boolean().optional(),
  webmailShowFiles: z.boolean().optional(),
  /**
   * Outbound DMARC aggregate reporting: the `postmaster@` address reports are
   * sent FROM, or `null` to stop sending them.
   *
   * There is no separate enable flag — the address IS the switch. Two settings
   * could disagree with each other, and Stalwart's own default is the reason
   * this exists: an unset sender does NOT mean off, it means "derive one from
   * the server hostname", which on this platform is a domain nobody owns and
   * no mailbox accepts, so every DSN for a report bounces.
   *
   * Only an eligible address is accepted (a platform-maintained postmaster@ on
   * an email-enabled domain of an active tenant) — validated server-side
   * against the live list, because a free-text field would just move the
   * original bug behind a text box.
   */
  dmarcReportSender: z.string().email().max(320).nullable().optional(),
  /**
   * How long the mail server keeps an AUTOMATIC ban — an address it blocked for
   * repeated failed logins, port scanning, loitering or hammering unknown
   * recipients — in hours, or `null` to keep such bans forever.
   *
   * Stalwart's own default is forever, and a permanent ban of a shared or
   * reassigned address (a NAT, a monitoring probe, the operator's own office)
   * locks it out for good with no visible trace in the panel. The platform
   * default is 24 hours. Manual bans are not affected.
   */
  mailBanExpiryHours: z
    .number()
    .int()
    .min(MAIL_BAN_EXPIRY_HOURS_MIN)
    .max(MAIL_BAN_EXPIRY_HOURS_MAX)
    .nullable()
    .optional(),
  /**
   * Spam score at or above which the mail server files a message in Junk.
   * ONE value for the whole server: Stalwart has a single threshold, not one
   * per domain. Up to one decimal place; finer input is rounded.
   */
  spamJunkScore: z
    .number()
    .min(MAIL_SPAM_JUNK_SCORE_MIN)
    .max(MAIL_SPAM_JUNK_SCORE_MAX)
    .optional(),
  /**
   * Spam score at or above which the mail server refuses a message during the
   * SMTP session (the sender gets the bounce), or `null` to refuse nothing on
   * score — Stalwart's default. Must be above the Junk threshold; checked
   * server-side against the stored value when only one of the two is sent.
   */
  spamRejectScore: z
    .number()
    .min(MAIL_SPAM_JUNK_SCORE_MIN)
    .max(MAIL_SPAM_REJECT_SCORE_MAX)
    .nullable()
    .optional(),
});

export type UpdateWebmailSettingsInput = z.infer<typeof updateWebmailSettingsSchema>;

// ─── Request (wire) types ────────────────────────────────────────────────────
//
// `z.infer` is the OUTPUT type: a field declared `.default(x)` is REQUIRED
// there, because after parsing it always has a value. On the wire it is
// optional — the client may omit it and the backend fills it in.
//
// Typing a request body with the output type therefore marks every defaulted
// field as mandatory. Doing that surfaced three "missing required field"
// compile errors in working forms (catalog-repo sync interval, cron http_method,
// plan features) — all three fields have defaults, and all three forms were
// correct. A migration that trusted those errors would have changed working
// code to satisfy a type that was wrong.
//
// So: frontends type request bodies with `…Request` (= z.input), and the
// backend keeps using the `…Input` (= z.infer) type for `parsed.data`.
export type UpdateWebmailSettingsRequest = z.input<typeof updateWebmailSettingsSchema>;


/**
 * One selectable DMARC report sender.
 *
 * Carries the readable labels alongside the address because the dropdown must
 * be searchable by tenant and domain, not only by the local part — every
 * option's local part is the same word.
 */
export const dmarcReportSenderOptionSchema = z.object({
  address: z.string(),
  domainName: z.string(),
  tenantName: z.string(),
  isSystemTenant: z.boolean(),
});

export type DmarcReportSenderOption = z.infer<typeof dmarcReportSenderOptionSchema>;

export const webmailSettingsResponseSchema = z.object({
  defaultWebmailUrl: z.string(),
  mailServerHostname: z.string(),
  mailEnforcementMode: z.enum(['off', 'notify']),
  defaultWebmailEngine: webmailEngineSchema,
  // 2026-05-18 (see updateWebmailSettingsSchema). Always present in
  // the response so the admin UI can render the toggle state
  // deterministically; backend coerces unset keys to false.
  webmailShowContacts: z.boolean(),
  webmailShowCalendar: z.boolean(),
  webmailShowFiles: z.boolean(),
  /** The configured report sender, or null when reporting is off. */
  dmarcReportSender: z.string().nullable(),
  /**
   * Every address the operator may choose right now. Sent with the settings so
   * the panel cannot render a selection that is no longer selectable.
   */
  dmarcReportSenderOptions: z.array(dmarcReportSenderOptionSchema),
  /** Automatic-ban lifetime in hours, or null = bans never expire. See the update schema. */
  mailBanExpiryHours: z.number().int().nullable(),
  /** Junk threshold in effect (an unset setting reads as the default). See the update schema. */
  spamJunkScore: z.number(),
  /** Refuse threshold, or null = nothing is refused on score. See the update schema. */
  spamRejectScore: z.number().nullable(),
});

export type WebmailSettingsResponse = z.infer<typeof webmailSettingsResponseSchema>;

/** `taskId`: a change of the default engine runs as a task whose progress can be followed. */
export const updateWebmailSettingsResponseSchema = webmailSettingsResponseSchema.extend({
  taskId: z.string().optional(),
});
export type UpdateWebmailSettingsResponse = z.infer<typeof updateWebmailSettingsResponseSchema>;
