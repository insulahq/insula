/**
 * SLO alert evaluator (ADR-051 phase 3).
 *
 * One tick (claimed by exactly one HA replica via the scheduler's DB
 * lease): for every enabled rule, query vmsingle, compare against the
 * persisted alert_state, and on transitions notify admins through the
 * standard notification system. Pure in-process — no vmalert, no
 * Alertmanager (ADR-051).
 *
 * State machine per rule:
 *   violated & previously resolved/absent
 *     → record violationSince; fire once `forSeconds` elapsed
 *   violated & firing      → re-notify only after the 24h throttle
 *   healthy  & firing      → resolve + notify
 *   healthy  & resolved    → touch lastEvaluatedAt
 *
 * Joining nodes (node-health/join-grace.ts): a series whose `node` label names
 * a node still inside its join grace window is evaluated and persisted like
 * any other — the panel shows it firing — but NOT announced. Its row keeps
 * `lastNotifiedAt` NULL, so if it is still firing when the window closes the
 * next tick announces it, and if it clears inside the window nothing is sent
 * (a resolution is only announced for an alert that was). A node that is down
 * or just back from an outage (node-health/outage-hold.ts) is held the same
 * way — except by rules that report events (`reportsEvents`), which may be
 * the outage's cause.
 *
 * Who-watches-the-watcher: VM_FAILURE_THRESHOLD consecutive ticks where
 * vmsingle is unreachable raise the synthetic `monitoring-unreachable`
 * critical THROUGH THE SAME alert_state/notification path — which is
 * deliberately independent of VictoriaMetrics (platform DB + SMTP).
 */
import { and, eq } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { alertState, monitoringRuleOverrides } from '../../db/schema.js';
import { notifyAdminSloAlertFiring, notifyAdminSloAlertResolved } from '../notifications/events.js';
import { queryInstant, type VmClientOptions } from './vm-client.js';
import { describeSuppression, type JoinGraceVerdict } from '../node-health/join-grace.js';
import { isOutageHold } from '../node-health/outage-hold.js';
import {
  SLO_RULES, MONITORING_UNREACHABLE_RULE_ID, EXCLUDED_SERVICES, renderExpr, describeSubject, subjectKey, formatSloValue,
  sloValueIsInformative,
  type SloRule,
} from './rules.js';

export const VM_FAILURE_THRESHOLD = 3;
const RENOTIFY_THROTTLE_MS = 24 * 60 * 60 * 1000; // node-health parity

export interface EvaluatorLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

/**
 * Module-level violation timers ("for" handling). In-memory is correct
 * here: only the lease-holding replica evaluates, and a failover resets
 * the pending window at worst — an alert fires `forSeconds` later, it
 * never fires spuriously. (Persisting pendings would buy little and
 * cost a write per rule per tick.)
 */
const violationSince = new Map<string, number>();
/** Consecutive vm-client failures (same in-memory rationale). */
let vmFailureStreak = 0;
/** The transfer-route set last logged (noteTransferRoutes). */
let lastTransferRoutes: string | null = null;

/** Test-only reset. */
export function __resetEvaluatorStateForTest(): void {
  violationSince.clear();
  vmFailureStreak = 0;
  lastTransferRoutes = null;
}

/**
 * Logged when the set changes rather than every tick. An empty set is a warn:
 * the latency rule then counts every route, so the transfer noise is back —
 * a carve-out whose rule no predicate recognises any more, or a list the API
 * returned empty, would otherwise be silent.
 */
function noteTransferRoutes(labels: readonly string[], log: EvaluatorLogger): void {
  const key = labels.join(',');
  if (key === lastTransferRoutes) return;
  lastTransferRoutes = key;
  if (labels.length === 0) {
    log.warn('monitoring evaluator: no transfer routes found — the latency rule counts every platform route');
  } else {
    log.info(`monitoring evaluator: the latency rule leaves out ${labels.length} transfer route(s): ${key}`);
  }
}

export function vmReachable(): boolean {
  return vmFailureStreak < VM_FAILURE_THRESHOLD;
}

interface TransitionInput {
  readonly rule: Pick<SloRule, 'id' | 'name' | 'description' | 'severity' | 'unit'>;
  readonly violated: boolean;
  readonly value: number | null;
  readonly now: Date;
  readonly forSeconds: number;
  /**
   * Identifies WHICH object this transition is about. `key` is '' for
   * cluster-wide rules, which keeps their state in exactly one row and
   * preserves the pre-existing behaviour for those.
   */
  readonly subject: { key: string; labels: Record<string, string>; label: string | null };
  /**
   * Set when the subject's node is held — still joining, down, or just back
   * from an outage. Record, do not announce.
   */
  readonly joining?: { readonly node: string; readonly verdict: JoinGraceVerdict } | null;
}

/**
 * Per-tick source of per-node alert holds, keyed by node name: the join grace
 * window plus the outage hold (node-health/outage-hold.ts).
 */
export type JoinGraceLoader = () => Promise<ReadonlyMap<string, JoinGraceVerdict>>;

export interface EvaluateOptions {
  /**
   * Consulted only for violated series that carry a `node` label, so a
   * healthy tick never pays for it. Omitted → no node is held.
   */
  readonly joinGrace?: JoinGraceLoader;
  /**
   * The transfer routes' service labels (transfer-routes.ts), read at most
   * once per tick and only for a rule whose expr excludes them. Omitted or
   * failing → nothing is excluded: the rule counts those routes as it did
   * before, noisier but never blind.
   */
  readonly transferServices?: () => Promise<readonly string[]>;
  /**
   * The routes of tenants reported down in the last N seconds
   * (reported-down.ts), read once per window per tick and only for a rule
   * that leaves them out. Omitted or failing → nothing is left out.
   */
  readonly reportedDownServices?: (withinSeconds: number) => Promise<readonly string[]>;
}

const NO_SUBJECT = { key: '', labels: {}, label: null } as const;

/** In-memory "for" timers are per (rule, subject) now, not per rule. */
function timerKey(ruleId: string, subjectKeyValue: string): string {
  return `${ruleId}\u0000${subjectKeyValue}`;
}

/**
 * Drops the timers of a rule's subjects that are not violated this tick. The
 * recovery pass only visits stored rows, and a subject that recovered before
 * it ever fired has none, so its timer would otherwise keep running: the next
 * single missed scrape of that target, a day later, fired at once. A failed
 * query clears nothing: the subjects' state is unknown, not healthy, and
 * monitoring-unreachable covers a vmsingle that stays away.
 */
function clearRecoveredTimers(ruleId: string, violated: ReadonlyMap<string, unknown>): void {
  const prefix = timerKey(ruleId, '');
  for (const timer of violationSince.keys()) {
    if (timer.startsWith(prefix) && !violated.has(timer.slice(prefix.length))) violationSince.delete(timer);
  }
}

async function applyRuleState(
  db: Database,
  input: TransitionInput,
  log: EvaluatorLogger,
): Promise<void> {
  const { rule, violated, value, now, subject } = input;
  const rowFilter = and(eq(alertState.ruleId, rule.id), eq(alertState.subjectKey, subject.key));
  const [existing] = await db.select().from(alertState).where(rowFilter);
  const timer = timerKey(rule.id, subject.key);

  if (violated) {
    const since = violationSince.get(timer) ?? now.getTime();
    violationSince.set(timer, since);
    const heldLongEnough = now.getTime() - since >= input.forSeconds * 1000;
    if (!heldLongEnough) {
      // pending — don't flip state yet, but keep the heartbeat fresh.
      if (existing) {
        await db.update(alertState)
          .set({ lastEvaluatedAt: now, lastValue: value })
          .where(rowFilter);
      }
      return;
    }

    const wasFiring = existing?.state === 'firing';
    const throttleElapsed = !existing?.lastNotifiedAt
      || now.getTime() - existing.lastNotifiedAt.getTime() >= RENOTIFY_THROTTLE_MS;
    const joining = input.joining ?? null;
    const shouldNotify = !joining && (!wasFiring || throttleElapsed);
    // NULL on an episode that started while held, even when an EARLIER episode
    // was announced: a stale timestamp would make the post-window tick read the
    // alert as already sent (24h throttle) and the operator would never hear of it.
    const lastNotifiedAt = shouldNotify ? now : (wasFiring ? existing?.lastNotifiedAt ?? null : null);

    if (existing) {
      await db.update(alertState)
        .set({
          state: 'firing',
          severity: rule.severity,
          since: wasFiring ? existing.since : now,
          lastValue: value,
          lastEvaluatedAt: now,
          subjectLabels: subject.labels,
          lastNotifiedAt,
        })
        .where(rowFilter);
    } else {
      await db.insert(alertState).values({
        ruleId: rule.id,
        subjectKey: subject.key,
        subjectLabels: subject.labels,
        state: 'firing',
        severity: rule.severity,
        since: now,
        lastValue: value,
        lastNotifiedAt,
        lastEvaluatedAt: now,
      });
    }

    if (joining && !wasFiring) {
      log.info(`monitoring: ${describeSuppression(joining.node, joining.verdict, `SLO alert ${rule.id}`)}`);
    }

    if (shouldNotify) {
      // Categorised dispatch (admin.slo_alert_<severity>) — recipient
      // resolution, channel prefs, quiet hours, and templates are the
      // dispatcher's job; it never throws (fire-and-forget contract).
      await notifyAdminSloAlertFiring(db, {
        ruleId: rule.id,
        ruleName: rule.name,
        severity: rule.severity,
        description: rule.description,
        // Human-readable per the rule's unit — a raw `0.03865979381443299` is
        // useless in an alert; this renders it as `3.87%` / `620ms` / a count.
        // Omitted entirely for 'presence' rules, whose value is 1 whenever they
        // fire: "Current value: 1" is not information, and the template skips
        // the clause when the variable is absent.
        value: value != null && sloValueIsInformative(rule.unit)
          ? formatSloValue(value, rule.unit)
          : undefined,
        // Without this the admin gets "Certificate not Ready" and no way to
        // tell which certificate, in which namespace, for which tenant.
        subject: subject.label ?? undefined,
        subjectLabels: Object.keys(subject.labels).length > 0 ? subject.labels : undefined,
      });
      log.warn(
        `monitoring: alert FIRING — ${rule.id}`
        + `${subject.label ? ` [${subject.label}]` : ''} (value=${value ?? 'n/a'})`,
      );
    }
    return;
  }

  // healthy
  violationSince.delete(timer);
  if (existing?.state === 'firing') {
    await db.update(alertState)
      .set({ state: 'resolved', since: now, lastValue: value, lastEvaluatedAt: now })
      .where(rowFilter);
    if (!existing.lastNotifiedAt) {
      // Fired while its node was held (joining, down, just back) and cleared
      // before anyone was told —
      // a "resolved" for an alert nobody received would only be noise.
      log.info(`monitoring: alert cleared before it was announced — ${rule.id}${subject.label ? ` [${subject.label}]` : ''}`);
      return;
    }
    await notifyAdminSloAlertResolved(db, {
      ruleId: rule.id,
      ruleName: rule.name,
      severity: rule.severity,
      subject: subject.label ?? undefined,
      subjectLabels: Object.keys(subject.labels).length > 0 ? subject.labels : undefined,
    });
    log.info(`monitoring: alert RESOLVED — ${rule.id}${subject.label ? ` [${subject.label}]` : ''}`);
  } else if (existing) {
    await db.update(alertState)
      .set({ lastValue: value, lastEvaluatedAt: now })
      .where(rowFilter);
  }
}

/**
 * The hold verdict for a series, keyed by its `node` label — present on every
 * node-scoped rule (`by (node)`) and on the raw `up` series of every scrape
 * job (scrape-config.yaml names each pod's node). That label is what keeps a
 * down node's scrape targets, and the database replica on it, from announcing
 * the outage a second time. platform-api's targets say `pod_node`: its own
 * series already use `node` for something else.
 */
async function joiningNodeOf(
  rule: Pick<SloRule, 'reportsEvents'>,
  labels: Record<string, string>,
  loader: JoinGraceLoader | undefined,
): Promise<TransitionInput['joining']> {
  const node = labels.node ?? labels.pod_node;
  if (!node || !loader) return null;
  const verdict = (await loader()).get(node);
  if (!verdict) return null;
  // An event rule is never held for an outage — it may be the cause (rules.ts).
  if (rule.reportsEvents && isOutageHold(verdict)) return null;
  return { node, verdict };
}

/** Evaluate every enabled rule once. Exported for tests + the scheduler. */
export async function evaluateOnce(
  db: Database,
  log: EvaluatorLogger,
  vmOpts: VmClientOptions = {},
  now: Date = new Date(),
  opts: EvaluateOptions = {},
): Promise<void> {
  const overrides = await db.select().from(monitoringRuleOverrides);
  const overrideById = new Map(overrides.map((o) => [o.ruleId, o]));

  let anyQuerySucceeded = false;
  let anyQueryFailed = false;

  let transfers: Promise<readonly string[]> | null = null;
  const excludedFor = (rule: SloRule): Promise<readonly string[]> => {
    const load = opts.transferServices;
    if (!load || !rule.expr.includes(EXCLUDED_SERVICES)) return Promise.resolve([]);
    transfers ??= load().then(
      (labels) => {
        noteTransferRoutes(labels, log);
        return labels;
      },
      (err: unknown) => {
        log.warn(
          'monitoring evaluator: transfer routes unknown — this tick counts them:',
          err instanceof Error ? err.message : String(err),
        );
        return [];
      },
    );
    return transfers;
  };

  const reportedDown = new Map<number, Promise<readonly string[]>>();
  const reportedDownFor = (rule: SloRule): Promise<readonly string[]> => {
    const load = opts.reportedDownServices;
    const within = rule.reportedDownWindowSeconds;
    if (!load || within === undefined) return Promise.resolve([]);
    let loaded = reportedDown.get(within);
    if (!loaded) {
      loaded = load(within).then(
        (labels) => {
          if (labels.length > 0) log.info(`monitoring evaluator: ${labels.length} route(s) of tenants reported down left out of ${rule.id}`);
          return labels;
        },
        (err: unknown) => {
          log.warn(
            'monitoring evaluator: tenants reported down unknown — this tick counts their routes:',
            err instanceof Error ? err.message : String(err),
          );
          return [];
        },
      );
      reportedDown.set(within, loaded);
    }
    return loaded;
  };

  for (const rule of SLO_RULES) {
    const ov = overrideById.get(rule.id);
    if (ov && !ov.enabled) {
      // A disabled rule sees nothing, so nothing it was timing can count once
      // it is enabled again.
      clearRecoveredTimers(rule.id, new Map());
      continue;
    }
    const expr = renderExpr(rule, ov?.threshold ?? null, await excludedFor(rule), await reportedDownFor(rule));
    try {
      const samples = await queryInstant(expr, vmOpts);
      anyQuerySucceeded = true;
      // PromQL comparison semantics: `expr > $T` FILTERS — when the
      // condition holds, the sample survives carrying the LHS VALUE
      // (which can legitimately be 0, e.g. `(count(...) or vector(0))
      // > -1`). So violated = "any sample survived", full stop — an
      // additional value>0 check silently un-fires zero-valued passes
      // (caught live on the induced cnpg-down E2E).

      if (rule.subjectLabels.length === 0) {
        // Cluster-wide rule: one state row, keyed by the empty subject.
        const violated = samples.length > 0;
        const value = violated ? Math.max(...samples.map((s) => s.value)) : null;
        await applyRuleState(
          db,
          { rule, violated, value, now, forSeconds: rule.forSeconds, subject: { ...NO_SUBJECT } },
          log,
        );
        continue;
      }

      // Per-subject rule: EACH surviving series is its own alert. This is
      // the whole point — one row per certificate/node/target, so the
      // notification and the panel can name what is broken.
      const firingNow = new Map<string, { labels: Record<string, string>; value: number }>();
      for (const sample of samples) {
        const key = subjectKey(rule, sample.labels);
        const prev = firingNow.get(key);
        // Same subject can appear twice if the expr keeps extra labels;
        // keep the worst value.
        if (!prev || sample.value > prev.value) {
          firingNow.set(key, { labels: sample.labels, value: sample.value });
        }
      }

      for (const [key, hit] of firingNow) {
        await applyRuleState(db, {
          rule,
          violated: true,
          value: hit.value,
          now,
          forSeconds: rule.forSeconds,
          subject: { key, labels: hit.labels, label: describeSubject(rule, hit.labels) },
          joining: await joiningNodeOf(rule, hit.labels, opts.joinGrace),
        }, log);
      }

      // Subjects that were firing and are absent from this tick's result
      // have recovered. Without this pass a resolved certificate would stay
      // "firing" forever — nothing else would ever revisit its row.
      const known = await db.select().from(alertState).where(eq(alertState.ruleId, rule.id));
      for (const row of known) {
        if (firingNow.has(row.subjectKey)) continue;
        const labels = (row.subjectLabels ?? {}) as Record<string, string>;
        await applyRuleState(db, {
          rule,
          violated: false,
          value: null,
          now,
          forSeconds: rule.forSeconds,
          subject: { key: row.subjectKey, labels, label: describeSubject(rule, labels) },
        }, log);
      }
      clearRecoveredTimers(rule.id, firingNow);
    } catch (err) {
      anyQueryFailed = true;
      log.warn(`monitoring: query failed for ${rule.id}:`, err instanceof Error ? err.message : String(err));
    }
  }

  // Synthetic watcher-of-the-watcher.
  if (anyQueryFailed && !anyQuerySucceeded) {
    vmFailureStreak += 1;
  } else if (anyQuerySucceeded) {
    vmFailureStreak = 0;
  }
  await applyRuleState(db, {
    rule: {
      id: MONITORING_UNREACHABLE_RULE_ID,
      name: 'Monitoring unreachable',
      description: `vmsingle has been unreachable for ${VM_FAILURE_THRESHOLD}+ consecutive evaluation ticks — SLO alerting is blind.`,
      severity: 'critical',
    },
    violated: vmFailureStreak >= VM_FAILURE_THRESHOLD,
    value: vmFailureStreak,
    now,
    forSeconds: 0,
    subject: { ...NO_SUBJECT },
  }, log);
}
