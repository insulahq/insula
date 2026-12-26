/**
 * Platform mail / webmail settings.
 *
 * Phase 2c.5 introduced this module for a single setting —
 * `default_webmail_url`. Phase 3.A.1 extends it with the mail server
 * hostname setting that drives Stalwart's certificate provisioning
 * and the Stalwart TOML config's `hostname = ...` line.
 *
 * Both settings live in the key-value `platform_settings` table. No
 * schema changes required for new keys — they're just rows.
 *
 * mail server hostname is editable post-bootstrap via
 * `SystemSettings.defaultHostname` (verified empirically — Bootstrap
 * is a transient install-only object that's gone post-install, but
 * SystemSettings is the runtime singleton that drives banners +
 * outbound EHLO uniformly). `applyMailServerHostnameToStalwart()`
 * pushes a name change through the JMAP API.
 */

import type { WebmailSettingsResponse } from '@insula/api-contracts';
import { eq, sql } from 'drizzle-orm';
import { ApiError } from '../../shared/errors.js';
import {
  eligibleReportSenders,
  ensureDmarcReportSender,
  DMARC_REPORT_SENDER_KEY,
  DMARC_REPORT_SENDER_DISABLED,
  type OutboundReconcileLogger,
} from '../mail-events/dmarc-report-sender.js';
import { platformSettings } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import { getPlatformApex } from '../system-settings/platform-domain.js';
import {
  MAIL_BAN_EXPIRY_KEY,
  ensureMailBanExpiry,
  getMailBanExpiryHours,
  serializeMailBanExpiry,
} from '../mail-admin/mail-ban-expiry.js';
import {
  SPAM_JUNK_SCORE_KEY,
  SPAM_REJECT_SCORE_KEY,
  ensureSpamPolicy,
  getSpamThresholds,
  serializeSpamScore,
} from '../mail-admin/spam-policy.js';
import { readStalwartCredentials } from '../mail-admin/credentials.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';

// In-cluster URL of Stalwart's management HTTP API. We call this
// directly (NOT through the K8s apiserver-proxy) because the proxy's
// `services/proxy` verb consumes the Authorization header for its own
// SA-token authentication — and we need to send Basic auth to
// Stalwart on the SAME header. The two collide and K8s returns 401.
// Direct in-cluster DNS sidesteps that: platform-api pod can reach
// stalwart-mgmt.mail.svc.cluster.local on port 8080 with a single
// Authorization header that goes straight to Stalwart untouched.
const STALWART_MGMT_URL = 'http://stalwart-mgmt.mail.svc.cluster.local:8080';
const STALWART_JMAP_TIMEOUT_MS = 10_000;

// Stalwart's built-in admin/superuser principal account id. Same value
// the mail-admin reconcilers use (mail-admin/stalwart-domain-reconciler.ts,
// imap-concurrency.ts, etc.). Required on `x:Domain/set` create calls.
const ADMIN_ACCOUNT_ID = 'd333333';

// JMAP method-response envelope. Each entry is a 3-tuple:
// [methodName, payload, callId]. We only consume `payload`; the call
// id and method name are echoed back as-is.
type JmapMethodResponse = readonly [string, Record<string, unknown>, string];

interface JmapResponse {
  readonly methodResponses: readonly JmapMethodResponse[];
}

/**
 * POST a JMAP request body to Stalwart's mgmt API. Authenticates via
 * the mounted Stalwart admin Secret (file or env via the canonical
 * readStalwartCredentials helper). Returns { status, body } so the
 * caller can do its own JSON validation.
 */
async function postJmap(body: string): Promise<{ status: number; body: string }> {
  const { username, password } = readStalwartCredentials(process.env);
  const auth = Buffer.from(`${username}:${password}`).toString('base64');
  const url = new URL(`${STALWART_MGMT_URL}/jmap`);
  const { default: http } = await import('node:http');
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port || 8080,
        path: url.pathname,
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body, 'utf8')),
          Accept: 'application/json',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 500,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.setTimeout(STALWART_JMAP_TIMEOUT_MS, () => {
      req.destroy(new Error(`Stalwart JMAP timed out after ${STALWART_JMAP_TIMEOUT_MS}ms`));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Parse a JMAP response body, validating the shape we rely on
 * (`methodResponses[0][1]` exists and is an object). Throws an
 * Error with a truncated body excerpt when the response is not
 * valid JSON or doesn't match the expected envelope — kept short
 * so it doesn't leak entire HTML error pages from k8s apiserver
 * proxy failures into operator-visible messages.
 */
function parseJmapBody(body: string, ctx: string): JmapResponse {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new Error(
      `${ctx}: Stalwart returned non-JSON body (excerpt: ${body.slice(0, 80).replace(/\s+/g, ' ')}…)`,
    );
  }
  if (
    !raw
    || typeof raw !== 'object'
    || !('methodResponses' in raw)
    || !Array.isArray((raw as JmapResponse).methodResponses)
  ) {
    throw new Error(`${ctx}: Stalwart response missing methodResponses array`);
  }
  const responses = (raw as JmapResponse).methodResponses;
  if (responses.length === 0 || !Array.isArray(responses[0]) || responses[0].length < 2) {
    throw new Error(`${ctx}: Stalwart response had no method responses`);
  }
  const payload = responses[0][1];
  if (!payload || typeof payload !== 'object') {
    throw new Error(`${ctx}: Stalwart response payload was not an object`);
  }
  // If Stalwart returned a method-level error envelope, surface it
  // with its declared type so the operator sees the real reason.
  const maybeErr = payload as { type?: string; description?: string };
  if (maybeErr.type && typeof maybeErr.type === 'string') {
    const detail = typeof maybeErr.description === 'string' ? `: ${maybeErr.description}` : '';
    throw new Error(`${ctx}: Stalwart returned ${maybeErr.type}${detail}`);
  }
  return raw as JmapResponse;
}

async function getSetting(db: Database, key: string): Promise<string | null> {
  const [row] = await db
    .select()
    .from(platformSettings)
    .where(eq(platformSettings.key, key));
  return row?.value ?? null;
}

async function setSetting(db: Database, key: string, value: string): Promise<void> {
  await db
    .insert(platformSettings)
    .values({ key, value })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value } });
}

// Apex-derived defaults.
//
// Precedence:
//   1. explicit DB row (operator edited via admin panel)
//   2. legacy env var (WEBMAIL_URL / STALWART_HOSTNAME / MAIL_SERVER_HOSTNAME)
//   3. webmail.<apex> / mail.<apex> derived from the platform apex
//      (platform_domain, falling back to ingress_base_domain — R16)
//   4. placeholder literal — only reached on a fresh install before the
//      apex has been configured
async function defaultWebmailUrl(db: Database): Promise<string> {
  if (process.env.WEBMAIL_URL) return process.env.WEBMAIL_URL;
  const apex = await getPlatformApex(db);
  return apex ? `https://webmail.${apex}/` : 'https://webmail.example.com';
}

async function defaultMailHostname(db: Database): Promise<string> {
  if (process.env.STALWART_HOSTNAME) return process.env.STALWART_HOSTNAME;
  if (process.env.MAIL_SERVER_HOSTNAME) return process.env.MAIL_SERVER_HOSTNAME;
  const apex = await getPlatformApex(db);
  return apex ? `mail.${apex}` : 'mail.example.com';
}

export type WebmailEngine = 'roundcube' | 'bulwark';

/**
 * Read the platform-wide default webmail engine.
 *
 * **Fresh-install default: bulwark.** Bulwark
 * v1.6.7 stable ships native master-user impersonation (upstream
 * issue #296). New clusters land on Bulwark out of the box —
 * JMAP-native, calendar/contacts/files in one SPA, single shared
 * Deployment.
 *
 * Existing clusters that explicitly stored `default_webmail_engine`
 * keep their explicit setting — only the unset/never-touched case
 * changed.
 *
 * Operators can flip to Roundcube via the admin UI
 * (PATCH /admin/webmail-settings). The mutex reconciler swaps
 * Ingress + Pod replicas in one transaction.
 *
 * Per-tenant override is out of scope for v1 — all tenants share the
 * platform default. The setting is super_admin only.
 */
export async function getDefaultWebmailEngine(db: Database): Promise<WebmailEngine> {
  const raw = (await getSetting(db, 'default_webmail_engine'))?.trim().toLowerCase();
  if (raw === 'roundcube') return 'roundcube';
  // 'bulwark' OR unset (fresh install) OR any unknown value → bulwark
  return 'bulwark';
}

// webmail feature visibility — three independent toggles
// (Contacts / Calendar / Files). All default to **hidden** (false) so
// the fresh-install UX is mail-only. The webmail-feature-css
// reconciler reads these and renders a CSS file into the
// `mail/webmail-feature-overrides` ConfigMap which Roundcube +
// Bulwark mount + apply at startup. DAV endpoints are NOT affected —
// this is purely the webmail-UI surface.
const WEBMAIL_SHOW_CONTACTS_KEY = 'webmail_show_contacts';
const WEBMAIL_SHOW_CALENDAR_KEY = 'webmail_show_calendar';
const WEBMAIL_SHOW_FILES_KEY = 'webmail_show_files';

export interface WebmailFeatureVisibility {
  readonly webmailShowContacts: boolean;
  readonly webmailShowCalendar: boolean;
  readonly webmailShowFiles: boolean;
}

function parseBoolSetting(value: string | null): boolean {
  // Unset / empty / anything that isn't literal "true" → false. The
  // strict comparison guards against accidental "True" / "1" / "yes"
  // drift between admin-panel writes (always "true"/"false") and any
  // future migration script. Default is "feature hidden".
  return value === 'true';
}

export async function getWebmailFeatureVisibility(
  db: Database,
): Promise<WebmailFeatureVisibility> {
  const [c, cal, f] = await Promise.all([
    getSetting(db, WEBMAIL_SHOW_CONTACTS_KEY),
    getSetting(db, WEBMAIL_SHOW_CALENDAR_KEY),
    getSetting(db, WEBMAIL_SHOW_FILES_KEY),
  ]);
  return {
    webmailShowContacts: parseBoolSetting(c),
    webmailShowCalendar: parseBoolSetting(cal),
    webmailShowFiles: parseBoolSetting(f),
  };
}

export async function getWebmailSettings(db: Database): Promise<WebmailSettingsResponse> {
  const defaultWebmailUrlStored = await getSetting(db, 'default_webmail_url');
  const mailServerHostnameStored = await getSetting(db, 'mail_server_hostname');
  const visibility = await getWebmailFeatureVisibility(db);
  const enforcementRaw = await getSetting(db, 'mail_enforcement_mode');
  // Outbound DMARC reporting. Absent or 'disabled' both mean off — there is no
  // separate enable flag, because two settings can disagree and a control that
  // disagrees with reality is the bug this whole area just spent a day on.
  const dmarcReportSender = await getSetting(db, DMARC_REPORT_SENDER_KEY);
  // A stored 'auto' from before the FBL retirement reads as 'notify', which is
  // what it would now do anyway. Migration 0119 rewrites the row as well.
  const mailEnforcementMode = enforcementRaw === 'off' ? 'off' : 'notify';
  return {
    defaultWebmailUrl: defaultWebmailUrlStored ?? (await defaultWebmailUrl(db)),
    mailServerHostname: mailServerHostnameStored ?? (await defaultMailHostname(db)),
    mailEnforcementMode,
    dmarcReportSender: dmarcReportSender && dmarcReportSender !== DMARC_REPORT_SENDER_DISABLED
      ? dmarcReportSender
      : null,
    // The dropdown's options ride along with the settings read rather than
    // needing their own endpoint: the panel always needs both together, and a
    // separate call is a second chance for the two to disagree about what is
    // selectable.
    dmarcReportSenderOptions: await eligibleReportSenders(db),
    defaultWebmailEngine: await getDefaultWebmailEngine(db),
    // The EFFECTIVE lifetime: an unset row reads as the 24 h default, so the
    // panel shows what the mail server is actually told.
    mailBanExpiryHours: await getMailBanExpiryHours(db),
    // The EFFECTIVE thresholds, like the ban lifetime: unset reads as the
    // default, so the panel shows what the mail server is told.
    ...(await spamThresholdsResponse(db)),
    ...visibility,
  };
}

export async function updateWebmailSettings(
  db: Database,
  input: {
    defaultWebmailUrl?: string;
    mailServerHostname?: string;
    mailEnforcementMode?: 'off' | 'notify';
    defaultWebmailEngine?: WebmailEngine;
    /** An eligible postmaster@ address, or null to stop sending reports. */
    dmarcReportSender?: string | null;
    /** Automatic-ban lifetime in whole hours, or null = bans never expire. */
    mailBanExpiryHours?: number | null;
    /** Spam score that files a message in Junk (server-wide). */
    spamJunkScore?: number;
    /** Spam score that refuses a message, or null = nothing refused on score. */
    spamRejectScore?: number | null;
    webmailShowContacts?: boolean;
    webmailShowCalendar?: boolean;
    webmailShowFiles?: boolean;
  },
  /**
   * Passed through to the DMARC reconcile below so its outcome lands in the
   * request log rather than on stdout. Optional because two internal callers
   * (platform-domain rename) have no request context.
   */
  logger?: OutboundReconcileLogger,
) {
  // Checked before anything is written, so a refused pair does not leave the
  // other settings of the same request half-saved.
  const spamWrites = input.spamJunkScore !== undefined || input.spamRejectScore !== undefined
    ? await planSpamThresholds(db, input.spamJunkScore, input.spamRejectScore)
    : null;
  if (input.defaultWebmailUrl !== undefined) {
    await setSetting(db, 'default_webmail_url', input.defaultWebmailUrl);
  }
  if (input.mailServerHostname !== undefined) {
    await setSetting(db, 'mail_server_hostname', input.mailServerHostname);
  }
  // R6 PR 1: the platform-wide `email_send_rate_limit_default` setting
  // is retired — send limits resolve through hosting_plans now.
  // R4 PR 4: sending-protection enforcement mode (off|notify|auto);
  // consumed by the mail-events threshold evaluator each 5-min tick.
  if (input.mailEnforcementMode !== undefined) {
    await setSetting(db, 'mail_enforcement_mode', input.mailEnforcementMode);
  }
  if (input.dmarcReportSender !== undefined) {
    // Validated against the live eligible list, not just a format check: the
    // point of the dropdown is that a chosen address definitely exists as a
    // platform-maintained postmaster@ on an active tenant's enabled domain.
    // A free-text address would move the original bug behind a text box.
    if (input.dmarcReportSender === null) {
      await setSetting(db, DMARC_REPORT_SENDER_KEY, DMARC_REPORT_SENDER_DISABLED);
    } else {
      const eligible = await eligibleReportSenders(db);
      if (!eligible.some((e) => e.address === input.dmarcReportSender)) {
        throw new ApiError(
          'INVALID_FIELD_VALUE',
          'dmarcReportSender must be a postmaster@ address on an email-enabled domain of an active tenant',
          400,
          { field: 'dmarcReportSender', value: input.dmarcReportSender },
          'Pick an address from the dropdown, or choose "Disabled" to stop sending reports',
        );
      }
      await setSetting(db, DMARC_REPORT_SENDER_KEY, input.dmarcReportSender);
    }
    // Push it to Stalwart NOW rather than on the next 5-minute self-heal tick.
    // Without this the operator clicks Save, the panel shows the new address,
    // and reporting stays in its old state for up to five minutes with nothing
    // saying so — the gap between "configured" and "in effect" is exactly the
    // confusion this control was added to remove. The reconciler owns the
    // write, never throws, and logs its own outcome, so awaiting it here makes
    // the response describe reality without being able to fail the save.
    await ensureDmarcReportSender(db, logger ?? console);
  }
  if (input.mailBanExpiryHours !== undefined) {
    // Range-checked by the contract schema. "never" is stored explicitly so an
    // operator's choice of permanent bans is distinguishable from an untouched
    // setting (which reads as the default).
    await setSetting(db, MAIL_BAN_EXPIRY_KEY, serializeMailBanExpiry(input.mailBanExpiryHours));
    // Applied now, not on the next 5-minute tick — same reasoning as the DMARC
    // sender above. Never throws; logs its own outcome. Existing bans are
    // given the new lifetime in the background: that lists every ban, and the
    // save need not wait for it.
    await ensureMailBanExpiry(db, logger ?? console, { detachBackfill: true });
  }
  if (spamWrites) {
    for (const [key, value] of spamWrites) await setSetting(db, key, value);
    // Applied now, not on the next 5-minute tick — same reasoning as the
    // ban lifetime above. Never throws; logs its own outcome.
    await ensureSpamPolicy(db, logger ?? console);
  }
  if (input.defaultWebmailEngine !== undefined) {
    if (input.defaultWebmailEngine !== 'roundcube' && input.defaultWebmailEngine !== 'bulwark') {
      throw new Error(`Invalid webmail engine: ${input.defaultWebmailEngine}`);
    }
    await setSetting(db, 'default_webmail_engine', input.defaultWebmailEngine);
  }
  // webmail feature visibility writes. Each flag is
  // stored as the literal string "true" / "false" so getSetting +
  // parseBoolSetting round-trip cleanly. The webmail-feature-css
  // reconciler picks up the change on the next tick (or immediately
  // via the PATCH route's task-center hook).
  if (input.webmailShowContacts !== undefined) {
    await setSetting(db, WEBMAIL_SHOW_CONTACTS_KEY, input.webmailShowContacts ? 'true' : 'false');
  }
  if (input.webmailShowCalendar !== undefined) {
    await setSetting(db, WEBMAIL_SHOW_CALENDAR_KEY, input.webmailShowCalendar ? 'true' : 'false');
  }
  if (input.webmailShowFiles !== undefined) {
    await setSetting(db, WEBMAIL_SHOW_FILES_KEY, input.webmailShowFiles ? 'true' : 'false');
  }
  return getWebmailSettings(db);
}

async function spamThresholdsResponse(db: Database): Promise<{ spamJunkScore: number; spamRejectScore: number | null }> {
  const { junk, reject } = await getSpamThresholds(db);
  return { spamJunkScore: junk, spamRejectScore: reject };
}

/**
 * The platform_settings writes for the spam thresholds, or a 400. Either may
 * be sent alone, so the refuse threshold is checked against the Junk threshold
 * that will be in effect: a refuse line at or below the Junk line would refuse
 * mail that should have gone to Junk.
 *
 * Two saves at once can each pass against the other's old value and leave
 * refuse ≤ Junk stored. parseSpamThresholds reads that pair as "refuse
 * nothing", the safe side, and the panel shows it so.
 */
async function planSpamThresholds(
  db: Database,
  junkInput: number | undefined,
  rejectInput: number | null | undefined,
): Promise<Array<readonly [string, string]>> {
  const stored = await getSpamThresholds(db);
  const junk = Number(serializeSpamScore(junkInput ?? stored.junk));
  const reject = rejectInput === undefined ? stored.reject : rejectInput;
  if (reject !== null && Number(serializeSpamScore(reject)) <= junk) {
    throw new ApiError(
      'INVALID_FIELD_VALUE',
      `The refuse threshold (${reject}) must be above the Junk threshold (${junk})`,
      400,
      { field: rejectInput === undefined ? 'spamJunkScore' : 'spamRejectScore', junk, reject },
      'Raise the refuse threshold, lower the Junk threshold, or turn refusing off',
    );
  }
  return [
    ...(junkInput !== undefined ? [[SPAM_JUNK_SCORE_KEY, serializeSpamScore(junkInput)] as const] : []),
    ...(rejectInput !== undefined ? [[SPAM_REJECT_SCORE_KEY, serializeSpamScore(rejectInput)] as const] : []),
  ];
}

export async function getDefaultWebmailUrl(db: Database): Promise<string> {
  const settings = await getWebmailSettings(db);
  return settings.defaultWebmailUrl;
}


export async function getMailServerHostname(db: Database): Promise<string> {
  const settings = await getWebmailSettings(db);
  return settings.mailServerHostname;
}

/**
 * Push a hostname change to Stalwart via JMAP.
 *
 * Stalwart 0.16's `SystemSettings.defaultHostname` field drives:
 *   - Inbound listener banners (SMTP `220 <hostname>` greeting,
 *     `250-<hostname>` EHLO ack, IMAP greeting, etc.) for every
 *     listener that doesn't carry its own per-protocol override.
 *   - Outbound EHLO when an `MtaConnectionStrategy` doesn't
 *     override it (the default strategy ships with `ehloHostname=null`
 *     and `sourceIps={}`, which means it falls through to
 *     defaultHostname).
 *   - MTA report generators ("hostname needed but not specified"
 *     surface, per the Stalwart docs).
 *
 * The field requires `defaultDomainId` to be set alongside (JMAP
 * validation rejects the partial update otherwise), so we look up
 * the platform's primary Domain row by name and pass both fields.
 *
 * NOTE: this updates the *config* hostname only. It does NOT
 * automatically:
 *   - Re-issue the TLS cert with the new hostname as a SAN — Stalwart
 *     keeps serving the existing cert until the operator updates the
 *     Domain row's `subjectAlternativeNames` and the ACME loop fires.
 *   - Update DNS MX/A records — that's the operator's responsibility.
 *   - Update reverse DNS at the IP-provider level.
 *
 * Returns nothing on success; throws ApiError-shaped errors on JMAP
 * validation rejection or transport failure so the calling route can
 * surface them to the operator without leaking the entire stalwart
 * response into the API envelope.
 */
// Stable hash for the pg_advisory_xact_lock key. We pick a constant so
// every instance/replica of platform-api takes the same lock when
// updating the mail hostname — the lock ensures only one PATCH at a
// time can step through the (Stalwart apply → DB write) sequence,
// closing the TOCTOU window where two concurrent renames could
// commit out of order. The number is arbitrary; just needs to be
// distinct from other advisory-lock keys in the codebase. Picked
// from sha256('mail-server-hostname-rename')[0..7].
const MAIL_HOSTNAME_LOCK_KEY = 0x7e3a4109;

/**
 * Run `fn` with the mail-hostname rename advisory lock held. Two
 * concurrent PATCH /admin/webmail-settings (or /admin/platform-urls)
 * requests now serialize through this lock — only one steps through
 * the (Stalwart apply → DB write) sequence at a time. Cross-replica
 * safe because pg_advisory_xact_lock is database-scoped, not
 * connection-scoped. Lock auto-releases at transaction end so a
 * crashing handler can't pin it.
 */
export async function withMailHostnameLock<T>(
  db: Database,
  fn: () => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${MAIL_HOSTNAME_LOCK_KEY})`);
    return fn();
  });
}

/**
 * Roll the stalwart-mail Deployment by patching the pod-template's
 * `kubectl.kubernetes.io/restartedAt` annotation — same trick
 * `kubectl rollout restart` uses. K8s sees the spec change, builds a
 * new ReplicaSet, and rolling-replaces the pods. The new pods read
 * the live SystemSettings row at boot, so the banner reflects the
 * new hostname within ~30s.
 *
 * The new ReplicaSet inherits the existing image so this is just a
 * pod cycle, not a code change. RBAC required: patch verb on
 * deployments in the mail namespace (granted via the platform-api-
 * mail-rollout ClusterRoleBinding).
 *
 * Failure here is non-fatal — Stalwart's SystemSettings was already
 * persisted in the prior step, so the next natural pod restart (or
 * any future cycle) will pick up the new hostname. Logging gives the
 * operator a hint to roll manually if this returned an error.
 */
async function rolloutStalwartMail(k8s: K8sClients): Promise<void> {
  const restartedAt = new Date().toISOString();
  await k8s.apps.patchNamespacedDeployment({
    namespace: 'mail',
    name: 'stalwart-mail',
    body: {
      spec: {
        template: {
          metadata: {
            annotations: {
              'kubectl.kubernetes.io/restartedAt': restartedAt,
            },
          },
        },
      },
    },
  } as unknown as Parameters<typeof k8s.apps.patchNamespacedDeployment>[0], MERGE_PATCH);
}

/**
 * Add the new hostname's prefix to the platform Domain's
 * subjectAlternativeNames so Stalwart's ACME loop re-issues the
 * cert covering it. Idempotent: existing entries are preserved
 * (we MERGE the new key in rather than replacing the map).
 *
 * Stalwart 0.16's SAN map is keyed by host-prefix relative to the
 * Domain.name (the canonical entry `{mail: true}` means `mail.<domain>`).
 * For hostname `<prefix>.<domain.name>`, we add `{<prefix>: true}`.
 * If the hostname IS the Domain.name (no prefix), we add `{'@': true}`
 * which is Stalwart's apex sentinel.
 */
async function addHostnameToDomainSANs(
  domainId: string,
  domainName: string,
  hostname: string,
): Promise<void> {
  const lower = hostname.toLowerCase();
  const domainLower = domainName.toLowerCase();
  let sanKey: string;
  if (lower === domainLower) {
    sanKey = '@';
  } else if (lower.endsWith(`.${domainLower}`)) {
    sanKey = lower.slice(0, -1 - domainLower.length);
  } else {
    throw new Error(
      `Cannot derive SAN key: hostname '${hostname}' is not under Domain '${domainName}'`,
    );
  }

  // Read current SANs so we don't clobber.
  const getBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      [
        'x:Domain/get',
        {
          ids: [domainId],
          properties: ['certificateManagement'],
        },
        'g',
      ],
    ],
  });
  const getRes = await postJmap(getBody);
  if (getRes.status >= 400) {
    throw new Error(`Domain/get failed (${getRes.status}): ${getRes.body.slice(0, 200)}`);
  }
  const getParsed = parseJmapBody(getRes.body, 'Domain/get (SAN)');
  const list = (getParsed.methodResponses[0][1] as { list?: unknown }).list;
  const row = Array.isArray(list) && list[0] && typeof list[0] === 'object' ? list[0] : null;
  const cm = row && (row as { certificateManagement?: unknown }).certificateManagement;
  const cmObj = cm && typeof cm === 'object' ? (cm as { subjectAlternativeNames?: unknown }) : null;
  const existing =
    cmObj && cmObj.subjectAlternativeNames && typeof cmObj.subjectAlternativeNames === 'object'
      ? (cmObj.subjectAlternativeNames as Record<string, boolean>)
      : {};

  // Idempotency — if the entry is already there, no write.
  if (existing[sanKey]) return;

  const merged: Record<string, boolean> = { ...existing, [sanKey]: true };

  // certificateManagement is a discriminated union (@type: Automatic
  // | Manual | Disabled). We MERGE_PATCH only the SANs by submitting
  // the full sub-object with the same @type. Stalwart accepts this
  // as an in-place update.
  const cmType =
    cmObj && '@type' in cmObj && typeof (cmObj as { '@type'?: unknown })['@type'] === 'string'
      ? (cmObj as { '@type': string })['@type']
      : 'Automatic';
  const acmeProviderId =
    cmObj
    && 'acmeProviderId' in cmObj
    && typeof (cmObj as { acmeProviderId?: unknown }).acmeProviderId === 'string'
      ? (cmObj as { acmeProviderId: string }).acmeProviderId
      : undefined;

  const setBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      [
        'x:Domain/set',
        {
          update: {
            [domainId]: {
              certificateManagement: {
                '@type': cmType,
                ...(acmeProviderId ? { acmeProviderId } : {}),
                subjectAlternativeNames: merged,
              },
            },
          },
        },
        's',
      ],
    ],
  });
  const setRes = await postJmap(setBody);
  if (setRes.status >= 400) {
    throw new Error(`Domain/set SAN failed (${setRes.status}): ${setRes.body.slice(0, 200)}`);
  }
  const parsed = parseJmapBody(setRes.body, 'Domain/set (SAN)');
  const payload = parsed.methodResponses[0][1] as {
    updated?: Record<string, unknown>;
    notUpdated?: Record<string, { type?: unknown; description?: unknown }>;
  };
  if (payload.notUpdated && payload.notUpdated[domainId]) {
    const err = payload.notUpdated[domainId];
    const errType = typeof err.type === 'string' ? err.type : 'unknown';
    const errDesc =
      typeof err.description === 'string' ? err.description.slice(0, 200) : 'no detail';
    throw new Error(`Stalwart rejected SAN update: ${errType} — ${errDesc}`);
  }
}

/**
 * Create the cert-anchor Domain row whose `name` is EXACTLY the full
 * trimmed mail hostname (e.g. `mail.foo.com`), then resolve it to an
 * `{ id, name }` pair the caller can use as `domainRow`.
 *
 * WHY full hostname (not the stripped apex) — this MUST match the
 * reconciler's cert-anchor convention: stalwart-domain-reconciler.ts
 * both creates AND matches (`findExactDomain`/`createCertAnchorDomain`)
 * on the FULL hostname (`trimmedHost`). If we created the Domain named
 * with the apex (`foo.com`) instead, the post-apply reconciler tick's
 * `findExactDomain('mail.foo.com')` would miss it and create a SECOND,
 * duplicate Domain. Creating with the full hostname keeps a single
 * cert-anchor Domain. Downstream `addHostnameToDomainSANs` then sees
 * Domain.name === hostname and derives SAN key `@` (root SAN), which is
 * the CORRECT key for a cert covering `mail.foo.com` — do not "fix" it
 * to `mail`. Concurrent renames can't race this create: the PATCH
 * handler holds `withMailHostnameLock` (advisory xact lock) end-to-end.
 *
 * This is the inline self-heal for the rename-to-fresh-host flow: when
 * the operator points the mail hostname at a value whose Stalwart
 * Domain doesn't exist yet, we create it rather than failing with
 * `No Domain row matches`. Mirrors `createCertAnchorDomain` in
 * mail-admin/stalwart-domain-reconciler.ts (`x:Domain/set` create with
 * `{ accountId, create: { <key>: { name: <hostname> } } }`), built
 * inline on the same `postJmap` + `parseJmapBody` helpers this module
 * already uses (matching `addHostnameToDomainSANs`'s `x:Domain/set`
 * idiom).
 *
 * The new Domain's id comes straight from the create response when
 * present; some Stalwart releases omit `id` in the `created` shape, so
 * we fall back to a fresh `x:Domain/query`+`x:Domain/get` resolution.
 */
async function createCertAnchorDomainInline(
  hostname: string,
): Promise<{ id: string; name: string }> {
  const createKey = 'newcertanchor';
  const createBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      [
        'x:Domain/set',
        {
          accountId: ADMIN_ACCOUNT_ID,
          create: { [createKey]: { name: hostname } },
        },
        'c0',
      ],
    ],
  });
  const createRes = await postJmap(createBody);
  if (createRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP Domain/set (cert-anchor) failed (${createRes.status}): ${createRes.body.slice(0, 200)}`,
    );
  }
  const createParsed = parseJmapBody(createRes.body, 'Domain/set (cert-anchor)');
  const createPayload = createParsed.methodResponses[0][1] as {
    created?: Record<string, { id?: unknown }>;
    notCreated?: Record<string, { type?: unknown; description?: unknown }>;
  };
  if (createPayload.notCreated && createPayload.notCreated[createKey]) {
    const err = createPayload.notCreated[createKey];
    const errType = typeof err.type === 'string' ? err.type : 'unknown';
    const errDesc =
      typeof err.description === 'string' ? err.description.slice(0, 200) : 'no detail';
    throw new Error(`Stalwart rejected cert-anchor Domain create: ${errType} — ${errDesc}`);
  }

  const newId = createPayload.created?.[createKey]?.id;
  if (typeof newId === 'string' && newId.length > 0) {
    return { id: newId, name: hostname };
  }

  // Defensive read-back — some Stalwart releases omit `id` in the
  // created shape. Re-resolve the new Domain by exact name.
  const queryBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [['x:Domain/query', { accountId: ADMIN_ACCOUNT_ID }, 'q']],
  });
  const queryRes = await postJmap(queryBody);
  if (queryRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP Domain/query (cert-anchor read-back) failed (${queryRes.status}): ${queryRes.body.slice(0, 200)}`,
    );
  }
  const queryParsed = parseJmapBody(queryRes.body, 'Domain/query (cert-anchor read-back)');
  const ids = (queryParsed.methodResponses[0][1] as { ids?: unknown }).ids;
  const domainIds = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
  if (domainIds.length === 0) {
    throw new Error('Cert-anchor Domain created but not found on read-back (empty Domain/query)');
  }
  const getBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      ['x:Domain/get', { accountId: ADMIN_ACCOUNT_ID, ids: domainIds, properties: ['id', 'name'] }, 'g'],
    ],
  });
  const getRes = await postJmap(getBody);
  if (getRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP Domain/get (cert-anchor read-back) failed (${getRes.status}): ${getRes.body.slice(0, 200)}`,
    );
  }
  const getParsed = parseJmapBody(getRes.body, 'Domain/get (cert-anchor read-back)');
  const getList = (getParsed.methodResponses[0][1] as { list?: unknown }).list;
  const lower = hostname.toLowerCase();
  const found = Array.isArray(getList)
    ? getList.find(
        (row) =>
          row && typeof row === 'object'
          && typeof (row as { id?: unknown }).id === 'string'
          && typeof (row as { name?: unknown }).name === 'string'
          && (row as { name: string }).name.toLowerCase() === lower,
      )
    : undefined;
  if (!found) {
    throw new Error('Cert-anchor Domain created but not found on read-back (name mismatch)');
  }
  return { id: (found as { id: string }).id, name: (found as { name: string }).name };
}

export async function applyMailServerHostnameToStalwart(
  hostname: string,
  k8s?: K8sClients,
): Promise<{
  defaultDomainId: string;
  previousHostname: string;
  rolloutTriggered: boolean;
  sanAdded: boolean;
}> {
  const trimmed = hostname.trim();
  if (!trimmed) {
    throw new Error('hostname is required');
  }

  // Step 1: resolve the Stalwart Domain row that owns this hostname.
  // We strip the `mail.` prefix (the canonical case) AND, if no
  // exact match is found, fall back to the longest Domain whose name
  // is a SUFFIX of the hostname. This lets E2E tests use temporary
  // hostnames like `mail-e2e-1234.staging.example.test` without
  // requiring a fresh Domain row — the existing
  // `staging.example.test` row covers them.
  const lower = trimmed.toLowerCase();
  const exactApex = lower.startsWith('mail.') ? lower.slice('mail.'.length) : lower;

  const queryBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [['x:Domain/query', {}, 'q']],
  });
  const queryRes = await postJmap(queryBody);
  if (queryRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP Domain/query failed (${queryRes.status}): ${queryRes.body.slice(0, 200)}`,
    );
  }
  const queryParsed = parseJmapBody(queryRes.body, 'Domain/query');
  const queryPayload = queryParsed.methodResponses[0][1] as { ids?: unknown };
  const domainIds = Array.isArray(queryPayload.ids) ? queryPayload.ids.filter((x): x is string => typeof x === 'string') : [];
  if (domainIds.length === 0) {
    throw new Error('No Domain rows found in Stalwart — was the cluster bootstrapped?');
  }

  const getBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      ['x:Domain/get', { ids: domainIds, properties: ['id', 'name'] }, 'g'],
    ],
  });
  const getRes = await postJmap(getBody);
  if (getRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP Domain/get failed (${getRes.status}): ${getRes.body.slice(0, 200)}`,
    );
  }
  const getParsed = parseJmapBody(getRes.body, 'Domain/get');
  const getList = (getParsed.methodResponses[0][1] as { list?: unknown }).list;
  const list: Array<{ id: string; name: string }> = Array.isArray(getList)
    ? getList.flatMap((row) => {
        if (
          row && typeof row === 'object'
          && typeof (row as { id?: unknown }).id === 'string'
          && typeof (row as { name?: unknown }).name === 'string'
        ) {
          return [{ id: (row as { id: string }).id, name: (row as { name: string }).name }];
        }
        return [];
      })
    : [];
  // Exact match first (canonical case: hostname `mail.<domain>`,
  // Domain row name `<domain>`). Fall back to longest-suffix match
  // for E2E test hostnames.
  let domainRow = list.find((d) => d.name === exactApex);
  if (!domainRow) {
    const suffixMatches = list
      .filter((d) => lower === d.name.toLowerCase() || lower.endsWith(`.${d.name.toLowerCase()}`))
      .sort((a, b) => b.name.length - a.name.length);
    domainRow = suffixMatches[0];
  }
  if (!domainRow) {
    // Self-heal: the rename target's cert-anchor Domain doesn't exist
    // yet (the legitimate rename-to-fresh-host flow). Create it inline
    // via JMAP — `name` is the FULL trimmed hostname (e.g.
    // `mail.foo.com`), NOT the stripped apex. This mirrors
    // `createCertAnchorDomain` in
    // mail-admin/stalwart-domain-reconciler.ts. After creation, the
    // suffix-fallback match below would match the new Domain via the
    // `lower === name` branch, so we can construct `domainRow` directly
    // from the create response's returned id (falling back to a
    // re-query if Stalwart omitted the id in the create shape).
    domainRow = await createCertAnchorDomainInline(trimmed);
  }

  // Step 2: read existing SystemSettings.defaultHostname so we can
  // return it for audit/log purposes, AND so we can short-circuit a
  // no-op (caller may want to suppress the rolling restart in that
  // case).
  const beforeBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      [
        'x:SystemSettings/get',
        { ids: ['singleton'], properties: ['defaultHostname'] },
        'a',
      ],
    ],
  });
  const beforeRes = await postJmap(beforeBody);
  if (beforeRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP SystemSettings/get failed (${beforeRes.status}): ${beforeRes.body.slice(0, 200)}`,
    );
  }
  const beforeParsed = parseJmapBody(beforeRes.body, 'SystemSettings/get');
  const beforeList = (beforeParsed.methodResponses[0][1] as { list?: unknown }).list;
  const beforeRow =
    Array.isArray(beforeList) && beforeList[0] && typeof beforeList[0] === 'object'
      ? (beforeList[0] as { defaultHostname?: unknown })
      : undefined;
  const previousHostname =
    typeof beforeRow?.defaultHostname === 'string' ? beforeRow.defaultHostname : '';

  // Step 3: apply the update. Both fields are required by the
  // singleton's validation — passing only defaultHostname produces
  // "validationFailed: Required: defaultDomainId" even when the
  // existing row already holds a valid value.
  const setBody = JSON.stringify({
    using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    methodCalls: [
      [
        'x:SystemSettings/set',
        {
          update: {
            singleton: {
              defaultHostname: trimmed,
              defaultDomainId: domainRow.id,
            },
          },
        },
        'set',
      ],
    ],
  });
  const setRes = await postJmap(setBody);
  if (setRes.status >= 400) {
    throw new Error(
      `Stalwart JMAP SystemSettings/set failed (${setRes.status}): ${setRes.body.slice(0, 300)}`,
    );
  }
  const setParsed = parseJmapBody(setRes.body, 'SystemSettings/set');
  const setPayload = setParsed.methodResponses[0][1] as {
    updated?: Record<string, unknown>;
    notUpdated?: Record<string, { type?: unknown; description?: unknown }>;
  };
  if (setPayload.notUpdated && setPayload.notUpdated.singleton) {
    const err = setPayload.notUpdated.singleton;
    const errType = typeof err.type === 'string' ? err.type : 'unknown';
    // Cap the description at 200 chars before interpolating into the
    // operator-facing ApiError. Stalwart descriptions are normally
    // terse, but this enforces the same truncation as the other
    // body-excerpt paths in this module so a future verbose error
    // can't leak unbounded internal detail.
    const errDescRaw = typeof err.description === 'string' ? err.description : 'no detail';
    const errDesc = errDescRaw.slice(0, 200);
    throw new Error(`Stalwart rejected hostname update: ${errType} — ${errDesc}`);
  }
  if (!setPayload.updated || !('singleton' in setPayload.updated)) {
    throw new Error(`Stalwart JMAP set returned an unexpected shape: ${setRes.body.slice(0, 200)}`);
  }

  // Step 4: ensure the new hostname is in the Domain's
  // subjectAlternativeNames so Stalwart's ACME loop re-issues a cert
  // that covers it. Failure here doesn't roll back the SystemSettings
  // write — operators can re-issue manually if ACME is misbehaving.
  let sanAdded = false;
  if (previousHostname !== trimmed) {
    try {
      await addHostnameToDomainSANs(domainRow.id, domainRow.name, trimmed);
      sanAdded = true;
    } catch (err) {
      // Surface the error in the response so the operator can
      // intervene, but don't throw — the hostname rename itself
      // succeeded (banners will reflect the new name); only the
      // cert reissue is delayed.
      throw new Error(
        `Hostname updated but cert SAN sync failed: ${
          err instanceof Error ? err.message : String(err)
        }. The cert will not auto-reissue until the Domain row's subjectAlternativeNames is updated manually.`,
      );
    }
  }

  // Step 5: cycle the Stalwart pods so the new defaultHostname takes
  // effect immediately on the running listeners. Stalwart reads
  // SystemSettings on startup and caches; without a roll, the
  // running pods keep announcing the old hostname until their next
  // natural restart. Failure is non-fatal — caller may not have
  // passed a k8s tenant (unit tests, or platform-api degraded mode).
  let rolloutTriggered = false;
  if (k8s && previousHostname !== trimmed) {
    try {
      await rolloutStalwartMail(k8s);
      rolloutTriggered = true;
    } catch {
      // Swallow — operator can `kubectl rollout restart` manually.
      // We log at the call site (route handler) where the request
      // logger is available.
    }
  }

  return { defaultDomainId: domainRow.id, previousHostname, rolloutTriggered, sanAdded };
}
