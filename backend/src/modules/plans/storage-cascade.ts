import { and, eq, isNull } from 'drizzle-orm';
import { tenants } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';
import type { Database } from '../../db/index.js';
import type { PlanTenantStorage } from '@insula/api-contracts';

/**
 * A plan's storage limit is the volume size of every tenant that FOLLOWS the
 * plan: provisioned, with no storage limit of its own. Editing it used to
 * re-apply their namespace quota and leave the volumes as they were, so a
 * larger plan promised space the volume did not have, and a smaller one left
 * volumes over their own limit. The edit now does what a plan switch does
 * for one tenant: a larger size grows the volumes online. A smaller size never
 * shrinks them: it is refused while tenants follow the plan, unless the caller
 * keeps those tenants at their current size as a limit of their own.
 */

export const toMib = (gi: string | number): number => Math.round(Number(gi) * 1024);

export interface PlanStorageFollower {
  readonly id: string;
  readonly name: string;
  readonly status: string;
}

/** How many of the refused edit's tenants the error names. */
const NAMED_TENANTS = 20;

export async function planStorageFollowers(db: Database, planId: string): Promise<PlanStorageFollower[]> {
  return db.select({ id: tenants.id, name: tenants.name, status: tenants.status })
    .from(tenants)
    .where(and(
      eq(tenants.planId, planId),
      isNull(tenants.storageLimitOverride),
      eq(tenants.provisioningStatus, 'provisioned'),
    ));
}

/** Refuses a smaller plan storage while tenants follow the plan, unless they keep their size. */
export function assertStorageShrinkAllowed(
  fromGi: string | number,
  toGi: string | number,
  followers: ReadonlyArray<PlanStorageFollower>,
  keepTenantStorage: boolean,
): void {
  if (toMib(toGi) >= toMib(fromGi) || followers.length === 0 || keepTenantStorage) return;
  const n = followers.length;
  throw new ApiError(
    'PLAN_STORAGE_SHRINK_AFFECTS_TENANTS',
    `${n} tenant${n === 1 ? '' : 's'} on this plan ${n === 1 ? 'has' : 'have'} ${Number(fromGi)} GiB of storage, and changing a plan never shrinks a tenant's volume`,
    409,
    {
      tenantCount: n,
      tenants: followers.slice(0, NAMED_TENANTS).map((f) => ({ id: f.id, name: f.name })),
      currentGi: Number(fromGi),
      targetGi: Number(toGi),
    },
    `Send the change again with keep_tenant_storage: true to keep these tenants at ${Number(fromGi)} GiB as a limit of their own, or move them to another plan first.`,
  );
}

/**
 * Starts the online grow of every follower's volume. Archived tenants have no
 * volume; a restore sizes it from the plan. A volume already at least that
 * big comes back as a no-op and is not counted. A tenant whose grow cannot
 * start (another storage operation running, the volume missing) is reported,
 * not fatal: the plan is already saved.
 */
export async function growFollowerVolumes(
  followers: ReadonlyArray<PlanStorageFollower>,
  startGrow: (tenantId: string) => Promise<{ readonly noop?: boolean }>,
): Promise<Pick<PlanTenantStorage, 'grown' | 'failed'>> {
  let grown = 0;
  const failed: Array<PlanTenantStorage['failed'][number]> = [];
  for (const f of followers) {
    if (f.status === 'archived') continue;
    try {
      const started = await startGrow(f.id);
      if (!started.noop) grown += 1;
    } catch (err) {
      failed.push({ tenantId: f.id, name: f.name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { grown, failed };
}
