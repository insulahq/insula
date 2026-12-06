import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';

/**
 * Longhorn's per-disk reserve (`spec.disks.<id>.storageReserved`): the space
 * Longhorn never commits to volumes.
 *
 * Longhorn reserves 30 % of every disk it creates. On a server the platform's
 * rule is 10 % of the disk (kubelet's eviction floor) plus 20 GiB (the OS,
 * container images and logs), never more than Longhorn's 30 %. bootstrap.sh
 * applies it at install time and host-migration 2026.8.2/0002 converged the
 * servers that existed then. A server that joins later gets neither: the
 * installer only sees the disks Longhorn already lists, and an install records
 * that migration as its baseline without running it. Two production servers
 * kept the 30 % default that way, 105 GiB more than the rule on one of them.
 * So the reconciler asserts the rule on every tick.
 *
 * On a server the reconciler replaces only Longhorn's untouched default (its
 * cluster-wide percentage of the disk, within 1 GiB), and only to lower it. A
 * reserve an operator set on the disk card, above the rule or below it, stays.
 * Workers keep their own rule, 10 % of the disk, in either direction.
 *
 * `serverReserveBytes` MUST stay numerically identical to bootstrap.sh's
 * `longhorn_reservation_bytes` and the migration (disk-reserve.test.ts runs
 * bootstrap.sh's function; scripts/test-longhorn-reservation.sh compares
 * bootstrap.sh with the migration), or the two would set different values.
 */

const GIB = 1024 ** 3;
/** The OS, container images and logs: near constant, hence absolute. */
export const SERVER_RESERVE_CONSTANT = 20 * GIB;
/** The migration's tolerance: never patch over a rounding difference. */
const SERVER_TOLERANCE = GIB;
export const WORKER_RESERVE_PCT = 10;
/** Longhorn's own default when its setting cannot be read. */
export const LONGHORN_DEFAULT_RESERVE_PCT = 30;
const NODE_ROLE_LABEL = 'insula.host/node-role';

export type NodeRole = 'server' | 'worker';

/** The reserve a server disk of `max` bytes should carry. */
export function serverReserveBytes(max: number): number {
  if (!Number.isSafeInteger(max) || max <= 0) return 0;
  const target = Math.floor(max / 10) + SERVER_RESERVE_CONSTANT;
  const ceiling = Math.floor((max * 30) / 100);
  return Math.min(target, ceiling);
}

export function workerReserveBytes(max: number): number {
  if (!Number.isSafeInteger(max) || max <= 0) return 0;
  return Math.floor((max * WORKER_RESERVE_PCT) / 100);
}

/**
 * The reserve a disk should be patched to, or null to leave it as it is.
 * `defaultPct` is Longhorn's storage-reserved-percentage-for-default-disk.
 */
export function reserveChange(role: NodeRole, max: number, current: number, defaultPct: number = LONGHORN_DEFAULT_RESERVE_PCT): number | null {
  if (!Number.isSafeInteger(max) || max <= 0) return null;
  if (role === 'server') {
    const longhornDefault = Math.floor((max * defaultPct) / 100);
    if (Math.abs(current - longhornDefault) > SERVER_TOLERANCE) return null;
    const desired = serverReserveBytes(max);
    return current - desired > SERVER_TOLERANCE ? desired : null;
  }
  const desired = workerReserveBytes(max);
  // 1 % slack: no patch over a rounding difference.
  return Math.abs(current - desired) > Math.max(1, Math.floor(max * 0.01)) ? desired : null;
}

interface RawLhNode {
  readonly metadata?: { readonly name?: string };
  readonly spec?: { readonly disks?: Record<string, { readonly storageReserved?: number }> };
  readonly status?: { readonly diskStatus?: Record<string, { readonly storageMaximum?: number }> };
}

interface DiskChange {
  readonly diskId: string;
  readonly max: number;
  readonly from: number;
  readonly to: number;
}

/** The disks of one Longhorn node whose reserve the rule changes. */
export function diskChanges(role: NodeRole, lh: RawLhNode, defaultPct: number = LONGHORN_DEFAULT_RESERVE_PCT): readonly DiskChange[] {
  const status = lh.status?.diskStatus ?? {};
  return Object.entries(lh.spec?.disks ?? {}).flatMap(([diskId, disk]) => {
    const max = status[diskId]?.storageMaximum ?? 0;
    const from = disk.storageReserved ?? 0;
    const to = reserveChange(role, max, from, defaultPct);
    return to === null ? [] : [{ diskId, max, from, to }];
  });
}

const gib = (bytes: number): number => Math.round(bytes / GIB);

let warnedUnreadablePct = false;

/** Forget the once-per-process warning (tests). */
export function resetDiskReserveMemory(): void {
  warnedUnreadablePct = false;
}

/**
 * Longhorn's storage-reserved-percentage-for-default-disk; its default when
 * unreadable. A read that fails for any reason other than a missing setting is
 * logged once: assuming 30 % on a cluster set otherwise leaves its disks alone.
 */
export async function longhornDefaultReservePct(k8s: K8sClients): Promise<number> {
  try {
    const setting = await (k8s.custom as unknown as {
      getNamespacedCustomObject: (a: { group: string; version: string; namespace: string; plural: string; name: string }) => Promise<unknown>;
    }).getNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2', namespace: 'longhorn-system',
      plural: 'settings', name: 'storage-reserved-percentage-for-default-disk',
    }) as { value?: unknown };
    const pct = Number(setting?.value);
    return Number.isInteger(pct) && pct >= 0 && pct <= 100 ? pct : LONGHORN_DEFAULT_RESERVE_PCT;
  } catch (err) {
    const status = (err as { code?: number; statusCode?: number }).code
      ?? (err as { statusCode?: number }).statusCode;
    if (status !== 404 && !warnedUnreadablePct) {
      warnedUnreadablePct = true;
      console.warn(`[system-pod-placement] cannot read Longhorn's storage-reserved-percentage-for-default-disk (${(err as Error).message}); assuming ${LONGHORN_DEFAULT_RESERVE_PCT} %`);
    }
    return LONGHORN_DEFAULT_RESERVE_PCT;
  }
}

export async function reconcileDiskReserve(k8s: K8sClients): Promise<{ readonly patched: number; readonly errors: readonly string[] }> {
  const errors: string[] = [];
  let patched = 0;
  const k8sNodesResp = await k8s.core.listNode({}) as { items?: ReadonlyArray<{ metadata?: { name?: string; labels?: Record<string, string> } }> };
  const roles = new Map<string, NodeRole>();
  for (const n of k8sNodesResp.items ?? []) {
    const name = n.metadata?.name;
    if (name) roles.set(name, n.metadata?.labels?.[NODE_ROLE_LABEL] === 'server' ? 'server' : 'worker');
  }
  if (roles.size === 0) return { patched, errors };

  let lhNodes: ReadonlyArray<RawLhNode> = [];
  try {
    const resp = await k8s.custom.listNamespacedCustomObject({
      group: 'longhorn.io', version: 'v1beta2',
      namespace: 'longhorn-system', plural: 'nodes',
    } as unknown as Parameters<typeof k8s.custom.listNamespacedCustomObject>[0]) as { items?: readonly RawLhNode[] };
    lhNodes = resp.items ?? [];
  } catch (err) {
    const status = (err as { code?: number; statusCode?: number }).code
      ?? (err as { statusCode?: number }).statusCode;
    if (status !== 404) errors.push(`list longhorn nodes: ${(err as Error).message}`);
    return { patched, errors };
  }

  const defaultPct = await longhornDefaultReservePct(k8s);
  for (const lh of lhNodes) {
    const name = lh.metadata?.name;
    const role = name ? roles.get(name) : undefined;
    if (!name || !role) continue;
    const changes = diskChanges(role, lh, defaultPct);
    if (changes.length === 0) continue;
    const disks = Object.fromEntries(changes.map((c) => [c.diskId, { storageReserved: c.to }]));
    try {
      await (k8s.custom as unknown as {
        patchNamespacedCustomObject: (
          a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
          mw: typeof MERGE_PATCH,
        ) => Promise<unknown>;
      }).patchNamespacedCustomObject(
        {
          group: 'longhorn.io', version: 'v1beta2',
          namespace: 'longhorn-system', plural: 'nodes',
          name,
          body: { spec: { disks } },
        },
        MERGE_PATCH,
      );
      patched++;
      for (const c of changes) {
        console.log(`[system-pod-placement] Longhorn disk reserve on ${role} ${name}: ${gib(c.from)} GiB → ${gib(c.to)} GiB of a ${gib(c.max)} GiB disk`);
      }
    } catch (err) {
      errors.push(`patch disk reserve on ${name}: ${(err as Error).message}`);
    }
  }
  return { patched, errors };
}
