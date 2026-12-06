/**
 * One outage of a custom container, one notice.
 *
 * Two monitors watch a custom container and both used to report the same
 * outage: this module's "Custom deployment failed" (reconcile.ts, on entering
 * `failed`: at once for a crash or a bad image, after three minutes for a quota
 * refusal) and workload-health's "workloads down" (after its eight-minute
 * window), each to the operator and to the tenant. Lab DEV: a quota refusal
 * sent both, five minutes apart.
 *
 * The first to REACH its readers during the current break is the notice for it:
 *   - workload-health does not send its first "workloads down" for a workload
 *     whose container's failure notice reached both the operator and the
 *     tenant since the break began. It records the outage as announced, so the
 *     hourly, six-hourly and daily reminders and the "running again" notice
 *     follow as for any announced outage;
 *   - a container entering `failed` does not send the copy (operator, tenant)
 *     that workload-health's own "workloads down" already delivered during the
 *     break.
 * "Reached" is a delivery sent — or queued in the last two minutes, after which
 * a queued copy is taken for stuck — never one muted, rate-limited, failed, or
 * held back by a dedupe key (a failure notice for the same reason within 30
 * days sends nothing). workload-health's own copies count when dispatched
 * sent or queued (dispatchReporting's `told`). An earlier break of the same episode does not
 * count: a relapse within the hour continues the episode, but the container's
 * notice for it is deduplicated. Every doubt — a read that fails, a copy that
 * reached nobody — sends the notice: a second notice beats none.
 */
import { sql } from 'drizzle-orm';
import type { Database } from '../../db/index.js';
import { serviceResourceName } from './k8s-deployer.js';

export const ADMIN_FAILURE_CATEGORY = 'admin.custom_deployment_failed';
export const TENANT_FAILURE_CATEGORY = 'tenant.custom_deployment_failed';

/** Delivery states that reached a person. */
export const TOLD_STATUSES = ['sent', 'delivered'] as const;
/** On their way: they count while young, never once stuck (a bounce reaches nobody). */
export const PENDING_STATUSES = ['queued', 'sending'] as const;
export const PENDING_COUNTS_MS = 2 * 60_000;

/**
 * How long before an episode opened a failure notice still counts as the
 * same outage: this module reconciles every 15 s, workload-health ticks every
 * minute, so a crash is reported before workload-health has opened anything.
 * Only for the episode's FIRST break: a relapse within it would otherwise
 * count the notice of the break before.
 */
export const FAILURE_NOTICE_LEAD_MS = 5 * 60_000;

/** Which readers a notice reached. */
export interface Told {
  readonly admin: boolean;
  readonly tenant: boolean;
}

/**
 * The k8s Deployment names of a custom row: the stack name for one service,
 * `<stack>-<service>` for each of several (k8s-deployer serviceResourceName).
 * Reading only `row.name` never found a multi-service stack, so it sat at
 * `deploying` and was failed at 60 minutes as "not created". Pure.
 */
export function stackWorkloadNames(row: { readonly name: string; readonly customSpec: unknown }): string[] {
  const services = Object.keys((row.customSpec as { services?: Record<string, unknown> } | null)?.services ?? {});
  if (services.length <= 1) return [row.name];
  return services.map((svc) => serviceResourceName(row.name, svc, services.length));
}

/** The operator copy's dedupe key: the deployment and a hash of the reason. */
export function customFailureDedupeKey(deploymentId: string, reasonHash: string): string {
  return `cdfail:${deploymentId}:${reasonHash}`;
}

/** The tenant copy's dedupe key. */
export function tenantFailureDedupeKey(deploymentId: string, reasonHash: string): string {
  return `cdfail-t:${deploymentId}:${reasonHash}`;
}

/** One SQL value per string, comma-joined (never a bound array: drizzle makes that a row constructor). */
const values = (xs: readonly string[]) => xs.map((x) => sql`${x}`);

/**
 * Which readers a failure notice of this deployment reached since `since`
 * (less the lead, when `lead` — the episode's first break).
 */
export async function customFailureToldSince(db: Database, deploymentId: string, since: Date, lead = true): Promise<Told> {
  const from = new Date(since.getTime() - (lead ? FAILURE_NOTICE_LEAD_MS : 0)).toISOString();
  const res = await db.execute<{ category_id: string }>(sql`
    SELECT DISTINCT category_id FROM notification_deliveries
     WHERE ((category_id = ${ADMIN_FAILURE_CATEGORY} AND starts_with(dedupe_key, ${customFailureDedupeKey(deploymentId, '')}))
         OR (category_id = ${TENANT_FAILURE_CATEGORY} AND starts_with(dedupe_key, ${tenantFailureDedupeKey(deploymentId, '')})))
       AND (status IN (${sql.join(values(TOLD_STATUSES), sql`, `)})
            OR (status IN (${sql.join(values(PENDING_STATUSES), sql`, `)})
                AND queued_at > now() - make_interval(secs => ${PENDING_COUNTS_MS / 1000})))
       AND queued_at >= ${from}::timestamptz`);
  const categories = new Set((res.rows ?? []).map((r) => r.category_id));
  return { admin: categories.has(ADMIN_FAILURE_CATEGORY), tenant: categories.has(TENANT_FAILURE_CATEGORY) };
}

/** The custom deployment of this tenant that runs `workload`, or null. */
export async function customDeploymentRunning(
  db: Database,
  tenantId: string,
  workload: string,
): Promise<{ readonly id: string } | null> {
  const res = await db.execute<{ id: string; name: string; custom_spec: unknown }>(sql`
    SELECT id, name, custom_spec FROM deployments
     WHERE tenant_id = ${tenantId} AND source = 'custom'`);
  const owner = (res.rows ?? []).find((r) => stackWorkloadNames({ name: r.name, customSpec: r.custom_spec }).includes(workload));
  return owner ? { id: owner.id } : null;
}

/**
 * workload-health's side: the break of `workload` that began at `downSince`
 * was already reported as its custom container's failure, to the operator
 * and to the tenant.
 */
export async function reportedAsCustomFailure(
  db: Database,
  tenantId: string,
  workload: string,
  downSince: Date,
  firstBreak = true,
): Promise<boolean> {
  const owner = await customDeploymentRunning(db, tenantId, workload);
  if (owner === null) return false;
  const told = await customFailureToldSince(db, owner.id, downSince, firstBreak);
  return told.admin && told.tenant;
}

/**
 * This module's side: which readers workload-health's own "workloads down"
 * reached about one of the container's workloads, during its current break.
 */
export async function reportedByWorkloadHealth(
  db: Database,
  row: { readonly tenantId: string; readonly name: string; readonly customSpec: unknown },
): Promise<Told> {
  const names = stackWorkloadNames(row);
  const res = await db.execute<{ admin: boolean; tenant: boolean }>(sql`
    SELECT COALESCE(bool_or(told_admin_at >= COALESCE(down_since, first_seen_at)), false) AS admin,
           COALESCE(bool_or(told_tenant_at >= COALESCE(down_since, first_seen_at)), false) AS tenant
      FROM tenant_workload_health_events
     WHERE tenant_id = ${row.tenantId}
       AND workload IN (${sql.join(names.map((n) => sql`${n}`), sql`, `)})
       AND cleared_at IS NULL`);
  const r = (res.rows ?? [])[0];
  return { admin: r?.admin === true, tenant: r?.tenant === true };
}
