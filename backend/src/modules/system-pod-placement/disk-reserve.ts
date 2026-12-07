import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';
import { mailOnDisk, type MailOnDiskDeps, type MailOnNode } from './mail-on-disk.js';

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
 * Mail data is added on top (mail-on-disk.ts). It is not a Longhorn volume:
 * the live store on the active mail node and the copy on each standby sit on
 * the same filesystem as Longhorn's default disk, and on a production standby
 * took 60 GiB of a 150 GiB disk that the reserve did not count. So a disk on
 * that filesystem reserves the rule plus the mail data, rounded up to a whole
 * GiB. The node's other disks do not hold it.
 *
 * On a server the reconciler only changes a reserve it owns: Longhorn's
 * untouched default (its cluster-wide percentage of the disk), the rule
 * itself, or the value the reconciler last wrote (recorded in the
 * DISK_RESERVE_ANNOTATION on the Longhorn node), each within 1 GiB. A reserve
 * an operator set on the disk card, above the rule or below it, stays. Without
 * mail data the reserve never rises above Longhorn's default.
 * Workers keep their own rule, 10 % of the disk plus mail data, in either
 * direction.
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
/**
 * On the Longhorn node: `{"<diskId>":{"reserved":<bytes>,"mail":<bytes>}}`,
 * what the reconciler last wrote and how much of it is mail data. The disk
 * card reads the mail part; a reserve that no longer matches `reserved` was
 * changed by hand.
 */
export const DISK_RESERVE_ANNOTATION = 'insula.host/disk-reserve';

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

/** Mail bytes as reserved: rounded up to a whole GiB. */
export function mailReserveBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / GIB) * GIB;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= SERVER_TOLERANCE;

/**
 * The reserve a disk should be patched to, or null to leave it as it is.
 * `defaultPct` is Longhorn's storage-reserved-percentage-for-default-disk,
 * `mailBytes` the mail data on the disk's filesystem (mailReserveBytes), and
 * `lastApplied` the reserve this reconciler last wrote to the disk.
 */
export function reserveChange(
  role: NodeRole,
  max: number,
  current: number,
  defaultPct: number = LONGHORN_DEFAULT_RESERVE_PCT,
  mailBytes = 0,
  lastApplied?: number,
): number | null {
  if (!Number.isSafeInteger(max) || max <= 0) return null;
  const desired = desiredReserve(role, max, defaultPct, mailBytes);
  // The mail part moves with the mail data; 5 % of it is no reason to patch.
  const slack = Math.floor(mailBytes / 20);
  if (role === 'server') {
    const longhornDefault = Math.floor((max * defaultPct) / 100);
    const owned = near(current, longhornDefault) || near(current, serverRule(max, defaultPct)) || near(current, desired)
      || (lastApplied !== undefined && near(current, lastApplied));
    if (!owned) return null;
    return Math.abs(current - desired) > Math.max(SERVER_TOLERANCE, slack) ? desired : null;
  }
  // 1 % slack: no patch over a rounding difference.
  return Math.abs(current - desired) > Math.max(1, Math.floor(max * 0.01), slack) ? desired : null;
}

/** The server rule, never above Longhorn's configured default. */
function serverRule(max: number, defaultPct: number): number {
  return Math.min(serverReserveBytes(max), Math.floor((max * defaultPct) / 100));
}

/** The reserve the platform wants on a disk: its rule plus the mail data, at most the disk. */
export function desiredReserve(role: NodeRole, max: number, defaultPct: number = LONGHORN_DEFAULT_RESERVE_PCT, mailBytes = 0): number {
  const rule = role === 'server' ? serverRule(max, defaultPct) : workerReserveBytes(max);
  return Math.min(max, rule + mailBytes);
}

interface RawLhNode {
  readonly metadata?: { readonly name?: string; readonly annotations?: Record<string, string> };
  readonly spec?: { readonly disks?: Record<string, { readonly storageReserved?: number }> };
  readonly status?: { readonly diskStatus?: Record<string, { readonly storageMaximum?: number }> };
}

export interface AppliedReserve {
  readonly reserved: number;
  readonly mail: number;
}

/** The DISK_RESERVE_ANNOTATION, per disk; empty when absent or unreadable. */
export function appliedReserves(annotations: Record<string, string> | undefined): Readonly<Record<string, AppliedReserve>> {
  const raw = annotations?.[DISK_RESERVE_ANNOTATION];
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).flatMap(([diskId, v]) => {
      const e = v as { reserved?: unknown; mail?: unknown } | null;
      return e && Number.isSafeInteger(e.reserved) && Number.isSafeInteger(e.mail)
        ? [[diskId, { reserved: e.reserved as number, mail: e.mail as number }]]
        : [];
    }));
  } catch {
    return {};
  }
}

interface DiskChange {
  readonly diskId: string;
  readonly max: number;
  readonly from: number;
  readonly to: number;
  /** The mail part of `to`. */
  readonly mail: number;
}

/**
 * The disks of one Longhorn node whose reserve changes.
 *
 * `mail` is this node's mail data: undefined when it holds none, null when
 * the cluster's mail placement could not be read this tick. A disk whose mail
 * part cannot be told keeps its reserve: dropping it to the rule and raising it
 * again on the next tick would let Longhorn commit the mail data's space in
 * between. For the same reason an estimated mail size only ever raises one.
 *
 * A disk already at the platform's value with no record of it (the annotation
 * was lost) gets the record back, so the reserve keeps following the mail data;
 * `from` equals `to` for such a disk.
 */
export function diskChanges(
  role: NodeRole,
  lh: RawLhNode,
  defaultPct: number = LONGHORN_DEFAULT_RESERVE_PCT,
  mail?: MailOnNode | null,
): readonly DiskChange[] {
  const status = lh.status?.diskStatus ?? {};
  const applied = appliedReserves(lh.metadata?.annotations);
  return Object.entries(lh.spec?.disks ?? {}).flatMap(([diskId, disk]) => {
    const max = status[diskId]?.storageMaximum ?? 0;
    const from = disk.storageReserved ?? 0;
    const last = applied[diskId];
    let mailBytes = 0;
    if (mail === null) {
      if (last && last.mail > 0) return [];
    } else if (mail) {
      if (mail.fsCapacity === null) return [];
      if (max === mail.fsCapacity) {
        if (mail.bytes === null) return [];
        mailBytes = mailReserveBytes(mail.bytes);
      }
    }
    const to = reserveChange(role, max, from, defaultPct, mailBytes, last?.reserved);
    if (to !== null) {
      if (mail?.estimate && mailBytes > 0 && to < from) return [];
      return [{ diskId, max, from, to, mail: mailBytes }];
    }
    const unrecorded = !last || !near(last.reserved, from) || (last.mail === 0) !== (mailBytes === 0);
    if (mailBytes > 0 && unrecorded && near(from, desiredReserve(role, max, defaultPct, mailBytes))) {
      return [{ diskId, max, from, to: from, mail: mailBytes }];
    }
    return [];
  });
}

/**
 * Why the mail data on a node goes uncounted, if it does: nothing tells which
 * disk shares its filesystem.
 */
export function mailNotCounted(lh: RawLhNode, mail: MailOnNode | undefined): string | null {
  if (!mail || mail.bytes === null || mail.bytes === 0) return null;
  if (mail.fsCapacity === null) return 'its filesystem size cannot be read, so its disk reserves are left as they are';
  const maxima = Object.values(lh.status?.diskStatus ?? {}).map((d) => d.storageMaximum);
  if (!maxima.includes(mail.fsCapacity)) return 'no Longhorn disk is on the filesystem that holds it, so it is not counted';
  return null;
}

const gib = (bytes: number): number => Math.round(bytes / GIB);

let warnedUnreadablePct = false;
let warnedMailUnreadable = false;
const warnedMailNotCounted = new Set<string>();

/** Forget the once-per-process warnings (tests). */
export function resetDiskReserveMemory(): void {
  warnedUnreadablePct = false;
  warnedMailUnreadable = false;
  warnedMailNotCounted.clear();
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

/**
 * `mailDeps` null: mail data is not measured, and a disk whose reserve holds a
 * mail part keeps it.
 */
export async function reconcileDiskReserve(
  k8s: K8sClients,
  mailDeps: MailOnDiskDeps | null,
): Promise<{ readonly patched: number; readonly errors: readonly string[] }> {
  const errors: string[] = [];
  let patched = 0;
  const k8sNodesResp = await k8s.core.listNode({}) as {
    items?: ReadonlyArray<{ metadata?: { name?: string; labels?: Record<string, string>; annotations?: Record<string, string> } }>;
  };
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
  let mail: ReadonlyMap<string, MailOnNode> | null = null;
  if (mailDeps) {
    try {
      mail = await mailOnDisk(k8sNodesResp.items ?? [], mailDeps);
      warnedMailUnreadable = false;
    } catch (err) {
      if (!warnedMailUnreadable) {
        warnedMailUnreadable = true;
        console.warn(`[system-pod-placement] cannot tell which node holds the mail data (${(err as Error).message}); disk reserves with a mail part are left as they are`);
      }
    }
  }
  for (const lh of lhNodes) {
    const name = lh.metadata?.name;
    const role = name ? roles.get(name) : undefined;
    if (!name || !role) continue;
    const mailHere = mail === null ? null : mail.get(name);
    const notCounted = mailHere ? mailNotCounted(lh, mailHere) : null;
    if (notCounted && !warnedMailNotCounted.has(`${name}:${notCounted}`)) {
      warnedMailNotCounted.add(`${name}:${notCounted}`);
      console.warn(`[system-pod-placement] mail data on ${name}: ${notCounted}`);
    }
    const changes = diskChanges(role, lh, defaultPct, mailHere);
    if (changes.length === 0) continue;
    const disks = Object.fromEntries(changes.map((c) => [c.diskId, { storageReserved: c.to }]));
    const applied = {
      ...appliedReserves(lh.metadata?.annotations),
      ...Object.fromEntries(changes.map((c) => [c.diskId, { reserved: c.to, mail: c.mail }])),
    };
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
          body: { metadata: { annotations: { [DISK_RESERVE_ANNOTATION]: JSON.stringify(applied) } }, spec: { disks } },
        },
        MERGE_PATCH,
      );
      patched++;
      for (const c of changes) {
        if (c.from === c.to) continue;
        const mailNote = c.mail > 0 ? ` (${gib(c.mail)} GiB of it mail data)` : '';
        console.log(`[system-pod-placement] Longhorn disk reserve on ${role} ${name}: ${gib(c.from)} GiB → ${gib(c.to)} GiB of a ${gib(c.max)} GiB disk${mailNote}`);
      }
    } catch (err) {
      errors.push(`patch disk reserve on ${name}: ${(err as Error).message}`);
    }
  }
  return { patched, errors };
}
