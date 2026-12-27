import { useMemo, useState } from 'react';
import { Database, AlertTriangle, CheckCircle2, RefreshCw, Rocket } from 'lucide-react';
import {
  usePlatformStoragePolicy,
  useUpdatePlatformStoragePolicy,
} from '@/hooks/use-platform-storage-policy';
import ApplyHaProgressModal from './ApplyHaProgressModal';
import NodeList from '@/components/nodes/NodeList';
import SortableHeader from '@insula/ui-shared/components/ui/SortableHeader';
import { useSortable, type SortAccessors } from '@insula/ui-shared/hooks/use-sortable';
import { useNodeLabel } from '@/hooks/use-node-labels';
import type { GetPlatformStoragePolicyResponse } from '@insula/api-contracts';

// Display labels for the (wire-stable) tier values. Wire stays
// `local`/`ha` everywhere — URL, DB, API. Only the human-facing string
// changes here.
const TIER_LABEL: Record<'local' | 'ha', string> = { local: 'Local', ha: 'High Availability' };

type PlatformVolume = GetPlatformStoragePolicyResponse['clusterState']['volumes'][number];
const NO_VOLUMES: readonly PlatformVolume[] = [];

/** The Status cell's words — the Status column sorts by them. */
function volumeStatusLabel(v: PlatformVolume): string {
  const inSync = v.currentReplicas === v.desiredReplicas;
  if (inSync && v.healthy) return 'in-sync';
  if (!inSync) return 'reconciling';
  return v.phase ?? 'unknown';
}

const TH_PAD = 'px-3 py-2';

/**
 * Platform-storage replication policy card. Lives on StorageSettings.
 *
 * Shows the current tier (local/ha), the recommended tier based on
 * Ready server count, and the live per-volume replica state of the
 * platform's StatefulSets (postgres, stalwart-mail). Operator clicks
 * Apply HA / Apply Local to flip the policy — backend patches each
 * Longhorn Volume's .spec.numberOfReplicas; replicas converge async.
 */
export default function PlatformStoragePolicyCard() {
  const { data, isLoading, error, refetch } = usePlatformStoragePolicy();
  const update = useUpdatePlatformStoragePolicy();
  const [confirming, setConfirming] = useState<'local' | 'ha' | null>(null);
  // Two separate pieces of state so the modal opens BEFORE the backend
  // PATCH returns a runId. The synchronous patch phase can take several
  // seconds (Longhorn + CNPG + Deployments are patched server-side
  // before the response comes back) — without this split the operator
  // sees the confirm dialog close but no progress UI for ~5s, which
  // looks like the click was ignored.
  //
  //   showModal  — controls visibility; flips true on Confirm click.
  //   activeRunId — set only after the mutation resolves; null = "still
  //                 submitting, no run row yet to poll".
  //
  // The modal accepts a nullable runId and renders a Submitting…
  // placeholder until the id arrives.
  const [showModal, setShowModal] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const nodeLabel = useNodeLabel();
  const volumeSort = useMemo<SortAccessors<PlatformVolume>>(() => ({
    pvc: (v) => `${v.namespace}/${v.pvcName}`,
    replicaNodes: (v) => (v.replicaNodes.length === 0 ? null : v.replicaNodes.map(nodeLabel).join(', ')),
    status: volumeStatusLabel,
  }), [nodeLabel]);
  // The server lists the volumes in no particular order; the PVC is the name an operator reads.
  const { sortedData: sortedVolumes, sortKey, sortDirection, onSort } =
    useSortable(data?.data.clusterState.volumes ?? NO_VOLUMES, 'pvc', 'asc', volumeSort);
  const header = (label: string, key: string, align: 'text-left' | 'text-right') => (
    <SortableHeader label={label} sortKey={key} currentKey={sortKey} direction={sortDirection} onSort={onSort} padding={TH_PAD} className={align} />
  );

  if (isLoading) {
    return (
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm">
        <div className="text-gray-500 dark:text-gray-400">Loading platform storage policy…</div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="rounded-xl border border-red-300 dark:border-red-700 bg-red-50 dark:bg-red-900/20 p-5">
        <div className="text-red-700 dark:text-red-300">
          Failed to load platform storage policy.{' '}
          <button onClick={() => refetch()} className="underline">retry</button>
        </div>
      </div>
    );
  }

  const policy = data.data.policy;
  const cluster = data.data.clusterState;
  const isHA = policy.systemTier === 'ha';
  const recommendsHA = cluster.recommendedTier === 'ha';
  const showRecommendBanner = !policy.pinnedByAdmin && recommendsHA && policy.systemTier === 'local';
  const replicasOutOfSync = cluster.volumes.some((v) => v.currentReplicas !== v.desiredReplicas);

  const onApply = (tier: 'local' | 'ha') => {
    setConfirming(tier);
  };

  const onConfirm = async () => {
    if (!confirming) return;
    // Open the progress modal IMMEDIATELY so the operator gets visual
    // feedback the moment they click Confirm. The PATCH below blocks
    // for the synchronous patch phase (Longhorn + CNPG + Deployments)
    // for several seconds; without this, the confirm dialog dismisses
    // and the operator sees an unchanged page until the response lands.
    setShowModal(true);
    setActiveRunId(null);
    setConfirming(null);
    try {
      const resp = await update.mutateAsync({ systemTier: confirming, pinnedByAdmin: true });
      const runId = resp?.data?.runId;
      if (runId) {
        // Modal flips from Submitting… placeholder to live polling now
        // that the run row exists.
        setActiveRunId(runId);
      } else {
        // Defensive: very old backend without runId support — close
        // the modal so we don't leave the operator stuck on the
        // placeholder forever.
        setShowModal(false);
      }
    } catch {
      // Mutation error is surfaced by the `update.isError` block above;
      // close the modal so the error banner is reachable.
      setShowModal(false);
    }
  };

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 p-5 shadow-sm space-y-4">
      <div className="flex items-center gap-3">
        <Database size={20} className="text-gray-700 dark:text-gray-300" />
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
          Platform High Availability Settings
        </h2>
      </div>

      <p className="text-sm text-gray-600 dark:text-gray-400">
        Controls how the platform's own system pods and persistent storage tolerate node failure.
        Apply <strong>High Availability</strong> when the cluster has at least three Ready server
        nodes — Longhorn replicates Postgres + Stalwart-mail volumes 3× (system-tagged nodes only),
        CNPG scales Postgres instances 1 → 3 with streaming replication, and stateless platform
        Deployments (admin-panel, tenant-panel, platform-api, oauth2-proxy, dex) scale to 3 with
        a per-server topology spread so a single node loss never takes the platform offline.
        Reversible at any time. Distinct from per-tenant storage tier, which is set on each tenant.
      </p>

      {showRecommendBanner && (
        <div className="rounded-lg border border-purple-300 dark:border-purple-700 bg-purple-50 dark:bg-purple-900/20 p-4 flex gap-3">
          <Rocket size={20} className="text-purple-600 dark:text-purple-400 shrink-0 mt-0.5" />
          <div className="text-sm text-purple-900 dark:text-purple-200">
            <strong>Cluster reached HA size.</strong>
            <br />
            {cluster.readyServerCount} of {cluster.totalNodeCount} server nodes are in{' '}
            <strong>Ready state</strong>. Switch to <strong>High Availability Mode</strong> to
            replicate platform volumes (System DB + Mail DB) and scale platform services to survive
            server node loss and enable <strong>Load Balancing</strong>. Reversible — switch back to{' '}
            <strong>Local Mode</strong> anytime.
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <Stat label="Current tier" value={TIER_LABEL[policy.systemTier]} highlight={isHA ? 'green' : 'gray'} />
        <Stat label="Recommended" value={TIER_LABEL[cluster.recommendedTier]} highlight={recommendsHA ? 'green' : 'gray'} />
        <Stat label="Ready servers" value={`${cluster.readyServerCount} / ${cluster.totalNodeCount} nodes`} />
      </div>

      <div className="rounded-lg border border-gray-200 dark:border-gray-700 overflow-hidden">
        <table className="min-w-full text-sm">
          <thead className="bg-gray-50 dark:bg-gray-900/50 text-gray-600 dark:text-gray-400">
            <tr>
              {header('Volume', 'volumeName', 'text-left')}
              {header('PVC', 'pvc', 'text-left')}
              {header('Current', 'currentReplicas', 'text-right')}
              {header('Desired', 'desiredReplicas', 'text-right')}
              {header('Replicas on', 'replicaNodes', 'text-left')}
              {header('Status', 'status', 'text-left')}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-200 dark:divide-gray-700">
            {sortedVolumes.map((v) => {
              const inSync = v.currentReplicas === v.desiredReplicas;
              const drift = v.hasOffSystemReplica;
              return (
                <tr key={v.volumeName} className={drift ? 'bg-amber-50 dark:bg-amber-900/10' : ''}>
                  <td className="px-3 py-2 font-mono text-xs text-gray-900 dark:text-gray-100">{v.volumeName}</td>
                  <td className="px-3 py-2 text-gray-700 dark:text-gray-300">{v.namespace}/{v.pvcName}</td>
                  <td className="px-3 py-2 text-right text-gray-900 dark:text-gray-100">{v.currentReplicas}</td>
                  <td className="px-3 py-2 text-right text-gray-900 dark:text-gray-100">{v.desiredReplicas}</td>
                  <td className="px-3 py-2 text-xs text-gray-700 dark:text-gray-300" data-testid={`replica-nodes-${v.volumeName}`}>
                    {v.replicaNodes.length === 0 ? (
                      <span className="text-gray-500 dark:text-gray-400">—</span>
                    ) : (
                      <span className="font-mono"><NodeList names={v.replicaNodes} /></span>
                    )}
                    {drift && (
                      <span className="ml-2 inline-flex items-center gap-0.5 rounded bg-amber-100 px-1 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-900/40 dark:text-amber-300" title="At least one replica is on a non-system server. Trigger Apply HA / Apply Local to migrate.">
                        <AlertTriangle size={10} /> off-system
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2">
                    {inSync && v.healthy ? (
                      <span className="inline-flex items-center gap-1 text-green-700 dark:text-green-400">
                        <CheckCircle2 size={14} /> in-sync
                      </span>
                    ) : !inSync ? (
                      <span className="inline-flex items-center gap-1 text-amber-700 dark:text-amber-400">
                        <RefreshCw size={14} /> reconciling
                      </span>
                    ) : (
                      <span className="text-gray-600 dark:text-gray-400">{v.phase ?? 'unknown'}</span>
                    )}
                  </td>
                </tr>
              );
            })}
            {cluster.volumes.length === 0 && (
              <tr>
                <td colSpan={6} className="px-3 py-4 text-center text-gray-500 dark:text-gray-400">
                  No platform Longhorn volumes detected yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap gap-2 items-center">
        {/* Hide-by-state: only the actionable button renders. During an
            in-flight Apply we keep it rendered but disabled with a
            spinner so the operator sees feedback (vs. an empty row that
            looks frozen). */}
        {!isHA && (
          <button
            onClick={() => onApply('ha')}
            disabled={update.isPending}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {update.isPending ? (
              <>
                <RefreshCw size={14} className="animate-spin" />
                Applying…
              </>
            ) : (
              'Apply HA (3 replicas)'
            )}
          </button>
        )}
        {isHA && (
          <button
            onClick={() => onApply('local')}
            disabled={update.isPending}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-gray-600 text-white text-sm font-medium hover:bg-gray-700 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {update.isPending ? (
              <>
                <RefreshCw size={14} className="animate-spin" />
                Applying…
              </>
            ) : (
              'Revert to Local (1 replica)'
            )}
          </button>
        )}
        {replicasOutOfSync && !update.isPending && (
          <span className="text-xs text-amber-700 dark:text-amber-400 ml-2">
            Replicas reconciling — Longhorn rebuilds in the background.
          </span>
        )}
        {policy.lastAppliedAt && (
          <span className="text-xs text-gray-500 dark:text-gray-400 ml-auto">
            Last applied: {new Date(policy.lastAppliedAt).toLocaleString()}
          </span>
        )}
      </div>

      {update.isError && (
        <div className="text-sm text-red-700 dark:text-red-400">
          Failed to apply — check the cluster events page for details. (Common causes: no admin
          permission, Longhorn unreachable, or a volume currently detaching.)
        </div>
      )}

      {confirming && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={() => setConfirming(null)}>
          <div className="bg-white dark:bg-gray-800 rounded-xl p-6 max-w-lg shadow-xl" onClick={(e) => e.stopPropagation()}>
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100 mb-3">
              Confirm: switch platform storage to {TIER_LABEL[confirming]}?
            </h2>
            <ul className="text-sm text-gray-700 dark:text-gray-300 space-y-1 mb-4 list-disc pl-5">
              <li><strong>Longhorn volumes:</strong> {confirming === 'ha' ? '1 → 3 replicas (Longhorn rebuilds in background)' : '3 → 1 replica (extra copies deleted permanently)'}</li>
              <li><strong>Postgres (CNPG):</strong> {confirming === 'ha' ? '1 → 3 instances (streaming replication, primary stays primary)' : '3 → 1 instance (replicas removed; primary keeps data)'}</li>
              <li><strong>Stateless deployments:</strong> {confirming === 'ha' ? '2 → 3 replicas (admin-panel, tenant-panel, platform-api, oauth2-proxy, dex) + topology spread to one pod per server' : '3 → 2 replicas (topology spread retained, harmless at 2)'}</li>
              <li>No data migration. No downtime.</li>
              <li>{confirming === 'ha' ? 'Disk + CPU usage roughly triples for the affected components.' : 'Cluster reverts to "single-node failure = platform outage" risk profile.'}</li>
            </ul>
            <div className="flex justify-end gap-2">
              <button onClick={() => setConfirming(null)} className="px-3 py-2 rounded-lg text-sm bg-gray-200 dark:bg-gray-700 text-gray-900 dark:text-gray-100">Cancel</button>
              <button onClick={onConfirm} className={`px-3 py-2 rounded-lg text-sm text-white ${confirming === 'ha' ? 'bg-green-600 hover:bg-green-700' : 'bg-amber-600 hover:bg-amber-700'}`}>
                Apply {TIER_LABEL[confirming]}
              </button>
            </div>
          </div>
        </div>
      )}
      {showModal && (
        <ApplyHaProgressModal
          runId={activeRunId}
          onClose={() => {
            setShowModal(false);
            setActiveRunId(null);
          }}
        />
      )}
    </div>
  );
}

function Stat({ label, value, highlight }: { label: string; value: string; highlight?: 'green' | 'gray' }) {
  const color = highlight === 'green'
    ? 'text-green-700 dark:text-green-400'
    : 'text-gray-900 dark:text-gray-100';
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 p-3">
      <div className="text-xs uppercase tracking-wide text-gray-500 dark:text-gray-400">{label}</div>
      <div className={`mt-1 text-lg font-semibold ${color} font-mono`}>{value}</div>
    </div>
  );
}
