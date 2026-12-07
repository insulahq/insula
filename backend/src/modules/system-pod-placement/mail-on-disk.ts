import * as k8s from '@kubernetes/client-node';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { deriveActiveNodeFromMailPvc } from '../mail-admin/active-node.js';
import { readNodeFsSummary, tryDuInStalwartPod } from '../mail-admin/mail-node-storage.js';
import { getStandbyReports, type NodeStandbyReport } from '../mail-admin/standby-reports.js';
import { onFirstCopy, standbySinceFrom } from '../mail-admin/standby-since.js';

/**
 * The mail data on each node's root filesystem, for the Longhorn disk reserve.
 *
 * Mail is not a Longhorn volume. The live store is a local-path PVC on the
 * active mail node (/var/lib/rancher/k3s/storage/…). Every standby keeps a
 * full copy under /var/lib/mail-stack-standby. Both share a filesystem with
 * Longhorn's default disk, and Longhorn counts neither. Its own definition of
 * the reserve is "the space already used by 3rd party + the space will be used
 * by 3rd party" (longhorn-manager scheduler/replica_scheduler.go), so
 * disk-reserve.ts adds these bytes to it.
 *
 * A standby is reserved the full live size, not what it has copied so far:
 * it is going to hold all of it.
 *
 * The live size comes from `du` in the Stalwart pod, at most once an hour,
 * because the reserve moves in whole GiB. Without a measurement from the last
 * hour, the larger of the last one and the standbys' copy reports stands in.
 * That is the same data but may be older and smaller, so it is marked an
 * estimate: a reserve may rise to it, never fall to it.
 */

const STANDBY_LABEL = 'insula.host/mail-standby';
const HOSTNAME_LABEL = 'kubernetes.io/hostname';
export const LIVE_SIZE_TTL_MS = 60 * 60 * 1000;

export interface MailOnNode {
  /** Mail bytes on the node's root filesystem; null when it holds mail of unknown size. */
  readonly bytes: number | null;
  /** `bytes` is a lower bound, not a measurement: raise a reserve to it, never lower one. */
  readonly estimate: boolean;
  /**
   * The size of that filesystem (kubelet's nodefs). A Longhorn disk whose
   * storageMaximum equals it is on the same filesystem. Null when unreadable.
   */
  readonly fsCapacity: number | null;
}

interface NodeLite {
  readonly metadata?: {
    readonly name?: string;
    readonly labels?: Record<string, string>;
    readonly annotations?: Record<string, string>;
  };
}

export interface MailOnDiskDeps {
  /** The live mail size in bytes, or null when it cannot be measured now. */
  readonly measureLive: () => Promise<number | null>;
  readonly reports: () => Promise<readonly NodeStandbyReport[]>;
  /**
   * The node the live mail data is on; null when there is no mail store.
   * Throws when that cannot be told, and so does mailOnDisk.
   */
  readonly activeNode: () => Promise<string | null>;
  readonly fsCapacity: (nodeName: string) => Promise<number | null>;
  readonly now?: () => number;
}

let liveCache: { readonly bytes: number; readonly at: number } | null = null;

/** Forget the cached live size (tests). */
export function resetMailOnDiskMemory(): void {
  liveCache = null;
}

/** A measurement from the last hour, or null. Measures when there is none. */
async function measuredLiveSize(deps: MailOnDiskDeps): Promise<number | null> {
  const now = (deps.now ?? Date.now)();
  if (liveCache && now - liveCache.at < LIVE_SIZE_TTL_MS) return liveCache.bytes;
  const measured = await deps.measureLive().catch(() => null);
  if (measured === null || !Number.isSafeInteger(measured) || measured < 0) return null;
  liveCache = { bytes: measured, at: now };
  return measured;
}

/** Resolve a node reference (node name or hostname label) to the node's name. */
function nodeNameOf(nodes: readonly NodeLite[], ref: string): string | null {
  const hit = nodes.find((n) => n.metadata?.name === ref)
    ?? nodes.find((n) => n.metadata?.labels?.[HOSTNAME_LABEL] === ref);
  return hit?.metadata?.name ?? null;
}

const largest = (values: ReadonlyArray<number | null | undefined>): number | null => {
  const known = values.filter((v): v is number => typeof v === 'number');
  return known.length > 0 ? Math.max(...known) : null;
};

/**
 * Mail bytes per node name. Nodes that hold no mail are absent. A node that
 * holds mail of unknown size maps to `bytes: null`, and the reserve on it is
 * left as it is. Throws when the active mail node cannot be read, including
 * when the mail PVC names a node this cluster does not have.
 */
export async function mailOnDisk(nodes: readonly NodeLite[], deps: MailOnDiskDeps): Promise<ReadonlyMap<string, MailOnNode>> {
  const activeRef = await deps.activeNode();
  const active = activeRef === null ? null : nodeNameOf(nodes, activeRef);
  if (activeRef !== null && active === null) {
    throw new Error(`the mail data is on node ${activeRef}, which is not in the node list`);
  }
  const standbys = nodes.filter((n) => n.metadata?.labels?.[STANDBY_LABEL] === 'true' && n.metadata?.name);
  if (!active && standbys.length === 0) return new Map();

  const reports = await deps.reports().catch(() => [] as readonly NodeStandbyReport[]);
  const reportOf = (n: NodeLite): number | null => {
    const name = n.metadata?.name ?? '';
    const host = n.metadata?.labels?.[HOSTNAME_LABEL];
    const r = reports.find((x) => x.node === name) ?? (host ? reports.find((x) => x.node === host) : undefined);
    // A report from before the node became a standby again describes a copy
    // that was set aside when it was de-elected.
    if (!r || onFirstCopy(standbySinceFrom(n.metadata?.annotations), r.reportedAt)) return null;
    return Number.isSafeInteger(r.sizeBytes) && r.sizeBytes >= 0 ? r.sizeBytes : null;
  };
  const copies = standbys.map(reportOf);

  const measured = active ? await measuredLiveSize(deps) : null;
  const live = measured ?? largest([liveCache?.bytes, ...copies]);
  const estimate = measured === null;

  const bytesByNode = new Map<string, number | null>();
  if (active) bytesByNode.set(active, live);
  standbys.forEach((n, i) => {
    const name = n.metadata!.name!;
    if (name !== active) bytesByNode.set(name, largest([live, copies[i]]));
  });

  const result = new Map<string, MailOnNode>();
  for (const [name, bytes] of bytesByNode) {
    const fsCapacity = await deps.fsCapacity(name).catch(() => null);
    result.set(name, { bytes, estimate, fsCapacity });
  }
  return result;
}

/** kubelet's nodefs capacity, via the API-server proxy to the Summary API. */
export async function readNodeFsCapacity(core: k8s.CoreV1Api, nodeName: string): Promise<number | null> {
  const cap = (await readNodeFsSummary(core, nodeName)).capacityBytes;
  return cap !== null && Number.isSafeInteger(cap) && cap > 0 ? cap : null;
}

/** The production dependencies: the cluster and the platform database. */
export function mailOnDiskDeps(k8sClients: K8sClients, db: Database): MailOnDiskDeps {
  const exec = k8sClients.kubeConfig ? new k8s.Exec(k8sClients.kubeConfig) : null;
  const quiet = { warn: () => {} };
  return {
    measureLive: async () => (exec ? tryDuInStalwartPod(k8sClients.core, exec, quiet) : null),
    reports: () => getStandbyReports(db),
    // Where the data is: the node the local-path PVC is bound to.
    activeNode: () => deriveActiveNodeFromMailPvc(k8sClients.core, { rethrow: true }),
    fsCapacity: (nodeName) => readNodeFsCapacity(k8sClients.core, nodeName),
  };
}
