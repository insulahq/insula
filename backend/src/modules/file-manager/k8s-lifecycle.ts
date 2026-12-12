/**
 * File-manager sidecar lifecycle management.
 *
 * IMPORTANT: In Docker-in-Docker (DinD) local development, the first container
 * creation takes 20-30 seconds because k3s uses the "native" snapshotter
 * (overlayfs can't stack inside Docker). On production servers with native
 * overlayfs, cold start is ~3-4 seconds.
 */

import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import type { FileManagerStatus } from '@insula/api-contracts';
import { STRATEGIC_MERGE_PATCH } from '../../shared/k8s-patch.js';
import { STORAGE_QUIESCED_ANNOTATION } from '../../shared/scale-deployment.js';
import { deriveFmSecret } from './internal-secret.js';
import { STARTED_AT_ANNOTATION } from './lease-annotations.js';
import { isNotFound } from '../../shared/k8s-errors.js';
import {
  databaseMaskMount, databaseMaskVolume, platformFilesContainer, protectedFolderDrift, protectedFolderInitContainer,
} from './protected-folder.js';
import {
  readPvcVolumeName, readVolumeAttachedNode, readVolumeReplicaNodes, resolveTenantDataNode,
} from '../tenant-placement/data-node.js';

/**
 * The node holding this tenant's data, for placing a file manager that is
 * about to start. `unambiguousOnly`: an HA volume with replicas on several
 * nodes keeps the scheduler's freedom (the preferred pod affinity still draws
 * it to a running workload). Undefined when nothing is known — the old,
 * unpinned behaviour.
 *
 * Two replicas also exist on the Local tier while a move copies the volume.
 * The node the tenant's workloads are pinned to settles that: it is where the
 * data is going. Without it a file manager started mid-copy went unpinned,
 * landed on the other node and sat in ContainerCreating there, unable to
 * attach a volume that was attached elsewhere (lab staging).
 */
async function resolveFmDataNode(k8s: K8sClients, namespace: string): Promise<string | undefined> {
  const choice = await resolveTenantDataNode(k8s, {
    namespace,
    pvcName: `${namespace}-storage`,
    pinNode: await workloadPin(k8s, namespace),
    unambiguousOnly: true,
    logger: { warn: (msg) => console.warn(`[file-manager] ${msg}`) },
  });
  return choice.node ?? undefined;
}

/** The node the tenant's own Deployments are pinned to, or null. Never throws. */
async function workloadPin(k8s: K8sClients, namespace: string): Promise<string | null> {
  try {
    const list = await k8s.apps.listNamespacedDeployment({ namespace });
    for (const d of list.items ?? []) {
      if (d.metadata?.name === FM_NAME) continue;
      const node = d.spec?.template?.spec?.nodeSelector?.['kubernetes.io/hostname'];
      if (node) return node;
    }
  } catch { /* unpinned, as without a pin */ }
  return null;
}

/**
 * When the file manager's old pin is on a node holding no copy of the tenant's
 * volume (and the volume is not attached there), a node that does: the first
 * replica node by name. Null when the pin is fine or nothing can be read —
 * keeping a pin is the old behaviour, and moving on a guess is not better.
 */
async function replacementForStalePin(k8s: K8sClients, namespace: string, node: string): Promise<string | null> {
  try {
    const volumeName = await readPvcVolumeName(k8s, namespace, `${namespace}-storage`);
    if (!volumeName) return null;
    if (await readVolumeAttachedNode(k8s, volumeName) === node) return null;
    const holding = await readVolumeReplicaNodes(k8s, volumeName);
    // No usable replica listed at all is a read that says nothing, not "elsewhere".
    if (holding.length === 0 || holding.includes(node)) return null;
    return holding[0]!;
  } catch {
    return null;
  }
}

const FM_NAME = 'file-manager';
const FM_PORT = 8111;
/**
 * Memory shape for the FM pod. See the long rationale at the `resources:`
 * block below — both values are measured, not guessed.
 */
export const FM_MEMORY_REQUEST = '64Mi';
export const FM_MEMORY_LIMIT = '256Mi';

/**
 * Parse a Kubernetes memory quantity to bytes.
 *
 * The drift check below must compare limits NUMERICALLY. A string compare
 * (`existingMemLim !== '128Mi'`) treats an operator's deliberate increase as
 * drift and reverts it — which is exactly what happened on production
 * the FM was hand-raised to 1Gi to let a stuck rsync through, and
 * the next SFTP session (every FM route calls the reconciler) deleted and
 * recreated the Deployment back at 128Mi, mid-transfer. An emergency override
 * has to be possible without the platform fighting the operator.
 *
 * Returns null for anything unparseable, which the caller treats as drift —
 * an unreadable limit is not evidence of a correct one.
 */
export function parseMemoryToBytes(value: string | undefined | null): number | null {
  if (!value) return null;
  const m = /^(\d+(?:\.\d+)?)\s*(Ki|Mi|Gi|Ti|k|K|M|G|T)?$/.exec(value.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = m[2];
  const mult: Record<string, number> = {
    Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4,
    k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12,
  };
  return unit ? n * mult[unit] : n;
}
const FM_LABELS = { app: FM_NAME, 'platform.io/component': FM_NAME, 'platform.io/system': 'true' };

function isK8s404(err: unknown): boolean {
  if (err instanceof Error && err.message.includes('HTTP-Code: 404')) return true;
  if (isNotFound(err)) return true;
  return false;
}

/**
 * Ensure the file-manager Deployment + Service exist in the namespace.
 *
 * The file-manager mounts the same RWO `tenant-storage` PVC that
 * tenant workloads also mount. K8s RWO requires single-node
 * attachment, so when FM and a workload land on different nodes,
 * the second one to schedule hits a Multi-Attach error and stays
 * in Init forever. Two strategies are baked in here:
 *
 *   - `initialReplicas` defaults to 0. The provisioner creates the
 *     Deployment scaled to zero so it exists for SFTP plumbing but
 *     does NOT compete for the PVC at provision time. Operators
 *     opt-in via /files/start which scales to 1; the idle-cleanup
 *     loop scales back to 0 after 10 min of inactivity.
 *   - Pod affinity: when FM scales up, prefer the node where any
 *     tenant workload pod is currently running so they share the
 *     RWO PVC mount. With no workload pods, FM goes anywhere; the
 *     first workload that scales up afterwards will then pin to
 *     FM's node via the platform's normal node selection.
 *
 * `targetNode` (gap G2): when the operator provisions a tenant onto a
 * specific node, FM gets a HARD `nodeSelector` (kubernetes.io/hostname)
 * so it lands on the same node as the tenant workloads and shares the RWO
 * PVC from the start — the preferred podAffinity above is too soft to win
 * against a Running pod's residual placement. Omitted → FM stays unpinned
 * and relies on the podAffinity (unchanged behaviour). The pin is stamped on
 * CREATE and, when an EXPLICIT `targetNode` differs from an existing FM
 * Deployment's pin (a re-provision onto a different node), the mismatch check
 * below recreates FM with the new pin so a retry actually moves the pod (else
 * the RWO PVC can't mount). The tier-change flow (`applyTenantTier`) also
 * patches it.
 */
export async function ensureFileManagerRunning(
  k8s: K8sClients,
  namespace: string,
  image: string,
  initialReplicas = 0,
  targetNode?: string,
): Promise<void> {
  // Check if deployment exists
  let deployExists = false;
  try {
    await k8s.apps.readNamespacedDeployment({ name: FM_NAME, namespace });
    deployExists = true;
  } catch (err: unknown) {
    if (!isK8s404(err)) throw err;
  }

  // Ensure the platform-internal Secret exists in this namespace, holding the
  // PER-TENANT derived secret (F5) — NOT the global master. The global master
  // lives only on platform-api + the sftp-gateway and must never be placed in a
  // tenant-namespace pod, or a tenant could read it out of their own (root)
  // file-manager and reach the platform-api internal endpoints cross-tenant.
  const INTERNAL_SECRET_NAME = 'platform-internal';
  if (process.env.PLATFORM_INTERNAL_SECRET) {
    const derived = deriveFmSecret(process.env.PLATFORM_INTERNAL_SECRET, namespace);
    let existing: { metadata?: { resourceVersion?: string }; data?: Record<string, string> } | null = null;
    try {
      existing = await k8s.core.readNamespacedSecret({ name: INTERNAL_SECRET_NAME, namespace });
    } catch (err: unknown) {
      if (!isK8s404(err)) throw err;
    }
    if (!existing) {
      // backup-coverage: excluded:reconciler-rebuilds-from-env
      // (derived per-tenant secret recomputed from platform-api env by this
      // reconciler; restore re-runs it so the secret repopulates.)
      await k8s.core.createNamespacedSecret({
        namespace,
        body: {
          metadata: { name: INTERNAL_SECRET_NAME, namespace },
          type: 'Opaque',
          stringData: { PLATFORM_INTERNAL_SECRET: derived },
        },
      });
    } else {
      // Heal clusters provisioned before F5: if the stored value is the old
      // global master (or anything ≠ derived), replace it in place. Running FM
      // pods refresh the env on their next recreate (imagePullPolicy: Always).
      const current = existing.data?.PLATFORM_INTERNAL_SECRET
        ? Buffer.from(existing.data.PLATFORM_INTERNAL_SECRET, 'base64').toString('utf8')
        : '';
      if (current !== derived) {
        await k8s.core.replaceNamespacedSecret({
          name: INTERNAL_SECRET_NAME,
          namespace,
          body: {
            metadata: { name: INTERNAL_SECRET_NAME, namespace, resourceVersion: existing.metadata?.resourceVersion },
            type: 'Opaque',
            stringData: { PLATFORM_INTERNAL_SECRET: derived },
          },
        });
      }
    }
  }

  // Where a NEW file manager goes when the caller named no node: the node that
  // holds the tenant's data (attached volume, else its replica). Unpinned, a
  // file manager started for a stopped tenant went wherever the scheduler
  // liked, and Longhorn's data locality then copied the tenant's whole volume
  // to that node. Only resolved for a create — an existing Deployment keeps
  // the recreate semantics below unchanged (see the scale-up branch for the
  // replicas=0 case).
  // A recreate (spec drift) needs the data node as much as a first create: it
  // replaces the pod anyway, and an unpinned one can land where the volume
  // cannot attach.
  const createNode = targetNode ?? await resolveFmDataNode(k8s, namespace);

  const deployBody = {
      namespace,
      body: {
        metadata: { name: FM_NAME, namespace, labels: FM_LABELS },
        spec: {
          replicas: initialReplicas,
          // Recreate (not the default RollingUpdate) — FM mounts the
          // same RWO `tenant-storage` PVC as tenant pods, so a surge
          // pod during a node move would race into Multi-Attach. The
          // applyTenantTier flow patches FM's nodeSelector when tier
          // changes, which triggers a rollout — Recreate guarantees
          // the old pod terminates before the new one schedules.
          strategy: { type: 'Recreate' },
          selector: { matchLabels: FM_LABELS },
          template: {
            metadata: { labels: FM_LABELS },
            spec: {
              // M9: the file-manager sidecar is a plain file server — it never
              // talks to the Kubernetes API, so it must not mount a
              // ServiceAccount token. Removing it means a token can't be read
              // out of the sidecar and replayed against the apiserver.
              automountServiceAccountToken: false,
              // Gap G2: hard-pin FM to the operator-chosen node so it lands
              // on the same node as the tenant workloads and shares the RWO
              // `tenant-storage` PVC: the explicit targetNode, else the node
              // holding the tenant's data; unpinned (preferred podAffinity
              // below) only when neither is known.
              ...(createNode ? { nodeSelector: { 'kubernetes.io/hostname': createNode } } : {}),
              // file-manager runs in the tenant namespace because it
              // mounts the tenant's RWO PVC, but it is platform infra,
              // not tenant workload — so it MUST NOT count against the
              // tenant's ResourceQuota. The `platform-tenant-overhead`
              // PriorityClass is exempted by the quota's scopeSelector
              // (see applyResourceQuota in k8s-provisioner/service.ts).
              priorityClassName: 'platform-tenant-overhead',
              // Co-locate FM with tenant workload pods that mount the
              // shared RWO `tenant-storage` PVC. Use platform.io/managed=true
              // — that label is on tenant deployments but NOT on system
              // sidecars (oauth2-proxy, etc.) which don't mount storage.
              // An "any non-FM pod" selector drew FM to oauth2-proxy's
              // node and broke when the tenant pod was elsewhere
              // (Multi-Attach error on RWO). preferred (not required)
              // so a fresh namespace with zero workloads can still
              // scale FM up before any deployment exists.
              affinity: {
                podAffinity: {
                  preferredDuringSchedulingIgnoredDuringExecution: [{
                    weight: 100,
                    podAffinityTerm: {
                      labelSelector: {
                        matchExpressions: [{
                          key: 'platform.io/managed',
                          operator: 'In',
                          values: ['true'],
                        }],
                      },
                      topologyKey: 'kubernetes.io/hostname',
                      namespaces: [namespace],
                    },
                  }],
                },
              },
              // R48: `database` must be a real directory before the mask lands.
              initContainers: [protectedFolderInitContainer(image)],
              containers: [{
                name: FM_NAME,
                image,
                // imagePullPolicy: Always — the sidecar image is pinned
                // by tag (file-manager:<branch> or :latest) and
                // the digest behind that tag changes whenever
                // images/file-manager/** ships. With Always the
                // kubelet checks the registry digest on each pod start;
                // unchanged digests are a fast HEAD (no data transfer)
                // so the only cost vs IfNotPresent is one HTTP HEAD per
                // FM start — well below the per-call cost we already
                // pay on cold path. Without this, fixes to server.mjs
                // never propagate to existing tenants until the pod is
                // manually deleted or the tenant is reprovisioned.
                imagePullPolicy: 'Always',
                ports: [{ containerPort: FM_PORT }],
                env: [
                  // Phase 3 T5.1: shared secret for the platform bypass header.
                  // Referenced from a K8s Secret (never as literal env value).
                  // The provisioner creates this Secret in the namespace.
                  {
                    name: 'PLATFORM_INTERNAL_SECRET',
                    valueFrom: {
                      secretKeyRef: {
                        name: 'platform-internal',
                        key: 'PLATFORM_INTERNAL_SECRET',
                        optional: true,
                      },
                    },
                  },
                ],
                securityContext: {
                  // All of these are in the Pod Security "baseline" allowed set
                  // (SYS_ADMIN is NOT, which is why the jail uses a pod-spec PVC
                  // chroots into the PVC mounted at /data):
                  //   DAC_OVERRIDE — read/write/delete files owned by any UID
                  //                  (HTTP file-manager runs as root; the chrooted
                  //                  sftp-server keeps it as an ambient cap)
                  //   FOWNER       — chmod files owned by any UID
                  //   CHOWN        — chown files to any UID/GID
                  //   SYS_CHROOT   — sftp-chroot chroots into /jail
                  //   SETUID/SETGID— sftp-chroot drops to nobody (65534)
                  //   MKNOD        — entrypoint creates /jail/dev/null
                  allowPrivilegeEscalation: false,
                  // Confine the syscall surface even though we add 7 caps — the
                  // node's default seccomp profile blocks kernel-level escapes
                  // that capability checks alone wouldn't (chroot/setuid/prctl
                  // stay permitted). Validated to work with the chroot + ambient
                  // DAC_OVERRIDE path under RuntimeDefault.
                  seccompProfile: { type: 'RuntimeDefault' },
                  capabilities: {
                    drop: ['ALL'],
                    add: ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'],
                  },
                },
                resources: {
                  // Asymmetric QoS (ADR-037): CPU request only, so CPU bursts
                  // freely for file streaming + zip/tar/git work.
                  //
                  // Memory request 64Mi / limit 256Mi, MEASURED on production
                  // during a real 12.5 GB rsync of 131k files:
                  //
                  //   anon (node + 2 rsync)      24.7 Mi   <- the real need
                  //   slab_unreclaimable          0.2 Mi
                  //   working set (kubelet)        26 Mi
                  //   ---------------------------------
                  //   page cache (inactive_file)  100 Mi   <- reclaimable
                  //   memory.current              127 Mi   of a 128Mi limit
                  //
                  // The previous 128Mi was sized against the Node heap: "the
                  // streaming handlers don't buffer file content". That is
                  // TRUE — anon is only ~25Mi — but a cgroup limit also charges
                  // page cache and slab, and rsync generates both heavily. The
                  // cgroup therefore ran at 99% during every transfer and was
                  // OOM-killed; because the container has memory.oom.group=1,
                  // node and sshd died with rsync, so the tenant saw the
                  // transfer reset (12 OOM kills in 24h on one tenant).
                  //
                  // This is invisible in metrics: the kubelet's working set
                  // EXCLUDES inactive page cache, so `kubectl top` reported a
                  // healthy 26Mi while the cgroup sat at 127Mi and the OOM
                  // killer — which uses memory.current — fired.
                  //
                  // 256Mi is ~10x the measured working set, all of it headroom
                  // for reclaimable cache so reclaim can satisfy the GFP_NOFS
                  // order-3 allocations that were failing. The request DROPS to
                  // 64Mi (still 2.5x the 26Mi working set): a limit is a
                  // ceiling, only the request is reserved, so this frees 64Mi
                  // per tenant FM rather than costing anything.
                  //
                  // RE-, same production FM, 2h after a
                  // reboot and 4 days after this 256Mi limit landed. The limit
                  // WORKED — zero OOM kills since (the last was
                  // 23:25, before it) — but the composition has completely
                  // changed, and reading it wrong leads straight back here:
                  //
                  //   memory.current       249.6 Mi   of 256 Mi   (97%!)
                  //   anon                  14.2 Mi
                  //   page cache            11.5 Mi   <- was 100 Mi
                  //   slab_reclaimable     222.1 Mi   <- was ~0
                  //   slab_unreclaimable     0.35 Mi
                  //   memory.events        max 0, oom 0, oom_kill 0
                  //   memory.pressure      avg10/60/300 all 0.00
                  //
                  // That is the DENTRY/INODE cache, which the kernel grows to
                  // fill whatever headroom a cgroup has and reclaims on demand.
                  // Sitting at 97% is normal and benign here: zero pressure and
                  // zero max-events over hours prove reclaim is not struggling.
                  //
                  // DO NOT "fix" this by raising the limit again. Reclaimable
                  // slab expands into whatever you give it, so a bigger limit
                  // buys a bigger dentry cache and the same 97% reading.
                  //
                  // The trap is that `kubectl top` makes it look urgent: the
                  // kubelet's working set is memory.current MINUS inactive_file,
                  // so it EXCLUDES page cache but INCLUDES slab_reclaimable —
                  // reporting ~242 Mi here. Note this is the exact mirror of the
                  // trap above, where working set UNDERSTATED the
                  // problem. Neither number is the cgroup's real need. Read
                  // memory.stat and memory.events before touching the limit.
                  //
                  // DIRTY pages are the exception to "reclaimable": data written
                  // faster than the tenant's Longhorn volume absorbs sits as
                  // file_dirty + file_writeback, which reclaim cannot free and a
                  // GFP_NOFS filesystem allocation cannot wait for. A production
                  // rsync receive OOM-killed this container at 100 MiB dirty +
                  // 40 MiB writeback (anon 24 MB). A bigger limit only moves that
                  // ceiling; the image's dirty-governor.mjs pauses the writers
                  // and flushes the volume instead, so the upload slows to disk
                  // speed rather than dying.
                  //
                  // FM carries `platform.io/system: "true"`, so isSystemPod() in
                  // metrics/resource-metrics.ts keeps all of this out of the
                  // tenant's usage figures — it cannot raise a false tenant
                  // saturation alert.
                  //
                  // FM runs under platform-tenant-overhead PriorityClass and is
                  // exempted from tenant quota by scopeSelector.
                  requests: { cpu: '25m', memory: FM_MEMORY_REQUEST },
                  limits: { memory: FM_MEMORY_LIMIT },
                },
                volumeMounts: [
                  // The ONLY mount the SFTP path needs. sftp-serve chroots into
                  // this PVC directly (into <mount>/<home_path> for a scoped
                  // sftp_user) and serves in-process, so there is no jail
                  // emptyDir and no nested /jail/home mount any more — the
                  // tenant's "/" IS their own data.
                  { name: 'tenant-storage', mountPath: '/data' },
                  // R48: the protected database folder reads as empty and
                  // read-only to everything this container runs.
                  databaseMaskMount,
                ],
                livenessProbe: {
                  httpGet: { path: '/health', port: FM_PORT },
                  initialDelaySeconds: 2,
                  periodSeconds: 10,
                },
                readinessProbe: {
                  httpGet: { path: '/health', port: FM_PORT },
                  initialDelaySeconds: 1,
                  // 1s (not 3s) so a cold-started FM is marked Ready promptly —
                  // the SFTP gateway blocks the first connection until this probe
                  // passes, so a slow period directly adds to cold-start latency.
                  periodSeconds: 1,
                },
              },
              // R48: the platform's own file work on database folders. Must
              // stay after the file-manager container (the drift check below
              // reads containers[0]).
              platformFilesContainer(image)],
              volumes: [
                {
                  name: 'tenant-storage',
                  persistentVolumeClaim: { claimName: `${namespace}-storage` },
                },
                databaseMaskVolume,
              ],
            },
          },
        },
      },
    };

  if (!deployExists) {
    await k8s.apps.createNamespacedDeployment(deployBody);
  } else {
    // Check if the existing deployment spec matches what we want
    const existingDeploy = await k8s.apps.readNamespacedDeployment({ name: FM_NAME, namespace }) as Record<string, unknown>;
    // A destructive storage op (shrink / restore) holds the file-manager
    // quiesced at replicas=0 to release the tenant PVC's RWO lock. Reactive
    // callers (SFTP gateway, file routes) funnel through here — if we scaled
    // it back to 1 now we'd fight quiesce and hang waitForQuiesced. Skip until
    // unquiesce (or the cancel/clear-failed valves) clears the annotation.
    const existingAnnotations = (existingDeploy as { metadata?: { annotations?: Record<string, string> } }).metadata?.annotations;
    if (existingAnnotations?.[STORAGE_QUIESCED_ANNOTATION] === 'true') return;
    const existingSpec = (existingDeploy as { spec?: { replicas?: number; template?: { spec?: { volumes?: Array<{ persistentVolumeClaim?: { claimName?: string } }>; containers?: Array<{ securityContext?: { capabilities?: { add?: string[] } }; image?: string; imagePullPolicy?: string; resources?: { limits?: { cpu?: string; memory?: string }; requests?: { cpu?: string; memory?: string } } }> } } } }).spec;
    const templateSpec = existingSpec?.template?.spec;
    const existingReplicas = existingSpec?.replicas ?? 0;
    const existingPvcClaim = (templateSpec?.volumes ?? []).find((v: Record<string, unknown>) => v.persistentVolumeClaim)?.persistentVolumeClaim?.claimName;
    const existingCaps = templateSpec?.containers?.[0]?.securityContext?.capabilities?.add ?? [];
    const existingImage = templateSpec?.containers?.[0]?.image ?? '';
    const existingPullPolicy = templateSpec?.containers?.[0]?.imagePullPolicy ?? '';
    const existingCpuLim = templateSpec?.containers?.[0]?.resources?.limits?.cpu ?? '';
    const existingMemLim = templateSpec?.containers?.[0]?.resources?.limits?.memory ?? '';
    const existingMemReq = templateSpec?.containers?.[0]?.resources?.requests?.memory ?? '';
    // gap G2: the operator can re-provision onto a DIFFERENT node. `nodeSelector`
    // isn't in the inline templateSpec type, so read it via a widening cast. Only
    // an EXPLICIT targetNode drives a mismatch — when absent we never strip an
    // existing pin (the no-targetNode path stays exactly as before).
    const existingNodeHost = (templateSpec as { nodeSelector?: Record<string, string> } | undefined)
      ?.nodeSelector?.['kubernetes.io/hostname'];

    const expectedPvcClaim = `${namespace}-storage`;
    // sftp-serve chroots into the tenant PVC (mounted at /data) and serves SFTP
    // in-process, so NO bind mount is performed and CAP_SYS_ADMIN is not needed
    // — every cap below is in the PSS "baseline" allowed set (SYS_ADMIN is not).
    //
    // This list MUST stay exactly equal to the capabilities in deployBody above:
    // the check is exact-match in BOTH directions, so a cap listed here but not
    // in the spec makes capsMissingExpected permanently true and the reconciler
    // recreates the file-manager on every pass, forever.
    //
    // MKNOD is gone: it existed ONLY so the entrypoint could mknod /jail/dev/null
    // for the old exec-into-the-jail design. There is no jail any more. Existing
    // pods still carry it, which trips capsHasUnexpected — that is intended and
    // recreates them ONCE onto the narrower set.
    //
    // The mismatch check catches BOTH a missing expected cap AND an extra
    // unexpected one (e.g. a pod still carrying SYS_ADMIN, or the pre-/jail/home
    // 3-cap set) so old deployments are recreated with the new spec. An
    // exact-match check is required: a too-narrow check left SYS_ADMIN behind and
    // broke /files/start.
    const allowedCaps = ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'SYS_CHROOT', 'SETUID', 'SETGID'];

    const pvcMismatch = existingPvcClaim !== expectedPvcClaim;
    const capsMissingExpected = allowedCaps.some(c => !existingCaps.includes(c));
    const capsHasUnexpected = existingCaps.some(c => !allowedCaps.includes(c));
    const capsMismatch = capsMissingExpected || capsHasUnexpected;
    const imageMismatch = image && existingImage !== image;
    // Detect old FM deployments still carrying imagePullPolicy: IfNotPresent
    // so they recreate with Always — required for sidecar code changes
    // (server.mjs) to propagate to existing tenants without manual pod
    // deletion or reprovision.
    const pullPolicyMismatch = existingPullPolicy !== 'Always';
    // ADR-037 (commit b17bf547): asymmetric QoS — CPU request only, no CPU
    // limit. The mismatch check must therefore detect:
    //   - a memory limit BELOW the expected one (mismatch — under-provisioned)
    //   - a memory request that differs (mismatch — migrates old 128Mi FMs)
    //   - presence of ANY cpu limit (mismatch — we want none)
    //
    // The limit is compared as ">= expected", NOT "== expected", so an
    // operator can raise it in an emergency and have it stick. Under the old
    // exact-equality rule that was impossible: on production the FM
    // was hand-raised to 1Gi to get a stuck rsync through, and the next SFTP
    // session — every FM route calls this reconciler — saw 1Gi as drift and
    // deleted + recreated the Deployment back at 128Mi, killing the transfer
    // it was meant to rescue. A raise is an override; only a shortfall is drift.
    //
    // An unparseable limit counts as drift: it is not evidence of a good value.
    //
    // History note: an earlier version expected cpu limit '500m' to
    // detect/migrate old 100m deployments. After ADR-037 removed the
    // cpu limit from the spec but left this check at '500m', every
    // fresh deployment had `existingCpuLim === ''` which compared
    // unequal to '500m' → mismatch every call → delete+recreate at
    // replicas=initialReplicas (0) → scale-to-1 branch never fires
    // → /files/start permanently no-op (caught by lifecycle-e2e
    // "FM did not become ready").
    const existingMemLimBytes = parseMemoryToBytes(existingMemLim);
    const wantedMemLimBytes = parseMemoryToBytes(FM_MEMORY_LIMIT) ?? 0;
    const memLimitTooSmall = existingMemLimBytes === null || existingMemLimBytes < wantedMemLimBytes;
    const memRequestMismatch = existingMemReq !== FM_MEMORY_REQUEST;
    const resourcesMismatch = memLimitTooSmall || memRequestMismatch || existingCpuLim !== '';
    // Recreate when an explicit targetNode differs from the FM's current pin so a
    // retry onto a different node moves the pod (else the RWO PVC can't mount).
    const nodeSelectorMismatch = Boolean(targetNode) && existingNodeHost !== targetNode;

    // R48: a template without the masked database folder (every file manager
    // created before it) is recreated once onto one that has it.
    const protectedFolderMismatch = protectedFolderDrift(templateSpec as Parameters<typeof protectedFolderDrift>[0], image) !== null;

    if (pvcMismatch || capsMismatch || imageMismatch || resourcesMismatch || pullPolicyMismatch || nodeSelectorMismatch || protectedFolderMismatch) {
      // Spec mismatch — delete and recreate (K8s doesn't allow spec.selector changes)
      //
      // Recreate at whichever is HIGHER: what the caller asked for, or what was
      // already running. Two bugs otherwise, both observed on DEV after the
      // sidecar image bump:
      //
      //   1. A caller that wants FM running (initialReplicas=1) got a
      //      Deployment at 0, because the scale-to-1 branch below is an
      //      `else if` and never runs on the recreate path. The first attempt
      //      to open the file manager after ANY image change was a silent
      //      no-op that reported "Pod is being created" while nothing was; the
      //      tenant had to click again. Measured: start #1 → replicas=0,
      //      start #2 → replicas=1.
      //   2. A caller that does NOT want to force a start (initialReplicas=0 —
      //      the SFTP gateway, the provisioner) would have SCALED DOWN a
      //      file manager the tenant was actively using, mid-session, just
      //      because the image pin moved.
      const desiredReplicas = Math.max(initialReplicas, existingReplicas);
      const recreateBody = {
        ...deployBody,
        body: { ...deployBody.body, spec: { ...deployBody.body.spec, replicas: desiredReplicas } },
      };
      try {
        await k8s.apps.deleteNamespacedDeployment({ name: FM_NAME, namespace });
      } catch { /* best-effort cleanup */ }
      await k8s.apps.createNamespacedDeployment(recreateBody);
    } else if (existingReplicas === 0) {
      // Spec matches but the idle-cleanup loop (or operator) scaled
      // the Deployment to 0. Without this branch, /start was a no-op
      // — the deployment "existed with the right spec", so we'd skip,
      // and getFileManagerStatus would forever return "Pod is being
      // created" because nothing ever scheduled the pod. Rescale to
      // 1 via the /scale subresource (cheaper than a full deploy
      // patch and avoids template-touch side effects).
      //
      // Scaling up from 0 is also the moment the pod gets placed, so point it
      // at the tenant's data node first. Changing the template of a Deployment
      // with no pods disrupts nothing; doing it while the file manager runs
      // would restart it under the user (the recreate path above pins it too,
      // as it replaces the pod anyway). A running workload pod wins — the RWO
      // volume is attached there and nowhere else can mount it.
      //
      // When the data node cannot be told (two copies mid-move and no workload
      // pin, Longhorn unreadable), the old pin is kept only while that node
      // still holds a copy. A pin left by an earlier placement on a node the
      // data has since left started the file manager there: it sat in
      // ContainerCreating when the volume was attached elsewhere (lab staging),
      // or made Longhorn copy the volume to it. It moves to a node with a copy.
      const resolved = targetNode ?? await resolveFmDataNode(k8s, namespace);
      const replacement = !resolved && existingNodeHost
        ? await replacementForStalePin(k8s, namespace, existingNodeHost)
        : null;
      if (replacement) {
        console.warn(`[file-manager] ${namespace}: pinned to ${existingNodeHost}, which holds none of the tenant's data — starting it on ${replacement}`);
      }
      const scaleUpNode = resolved ?? replacement ?? undefined;
      const repin = scaleUpNode && scaleUpNode !== existingNodeHost
        ? { template: { spec: { nodeSelector: { 'kubernetes.io/hostname': scaleUpNode } } } }
        : {};
      // The start is stamped in the same write. The idle loop judged this file
      // manager by its last recorded access, which only the file routes and
      // SFTP write: one started for anything else (deleting an app with its
      // data, a folder size, the folder picker) looked idle for days, and the
      // loop scaled it straight back down — a hard delete's move of the data to
      // the recycle bin then waited out the start timeout and was dropped.
      await k8s.apps.patchNamespacedDeployment({
        name: FM_NAME,
        namespace,
        body: {
          metadata: { annotations: { [STARTED_AT_ANNOTATION]: String(Date.now()) } },
          spec: { replicas: 1, ...repin },
        },
      } as unknown as Parameters<typeof k8s.apps.patchNamespacedDeployment>[0],
        STRATEGIC_MERGE_PATCH);
    }
    // Otherwise: deployment exists with correct spec + already at >=1 replica — skip
  }

  // Ensure SFTP gateway has per-namespace exec permission (Role + RoleBinding).
  // This scopes pod/exec to THIS namespace only — no cluster-wide exec.
  const SFTP_EXEC_ROLE = 'sftp-gateway-exec';
  let roleExists = false;
  try {
    await k8s.rbac.readNamespacedRole({ name: SFTP_EXEC_ROLE, namespace });
    roleExists = true;
  } catch (err: unknown) {
    if (!isK8s404(err)) throw err;
  }
  if (!roleExists) {
    await k8s.rbac.createNamespacedRole({
      namespace,
      body: {
        metadata: { name: SFTP_EXEC_ROLE, namespace },
        rules: [{
          apiGroups: [''],
          resources: ['pods/exec'],
          verbs: ['create'],
        }],
      },
    });
    await k8s.rbac.createNamespacedRoleBinding({
      namespace,
      body: {
        metadata: { name: SFTP_EXEC_ROLE, namespace },
        roleRef: {
          apiGroup: 'rbac.authorization.k8s.io',
          kind: 'Role',
          name: SFTP_EXEC_ROLE,
        },
        subjects: [{
          kind: 'ServiceAccount',
          name: 'sftp-gateway',
          namespace: 'platform-system',
        }],
      },
    });
  }

  // Check if service exists
  let svcExists = false;
  try {
    await k8s.core.readNamespacedService({ name: FM_NAME, namespace });
    svcExists = true;
  } catch (err: unknown) {
    if (!isK8s404(err)) throw err;
  }

  if (!svcExists) {
    await k8s.core.createNamespacedService({
      namespace,
      body: {
        metadata: { name: FM_NAME, namespace, labels: FM_LABELS },
        spec: {
          selector: FM_LABELS,
          ports: [{ port: FM_PORT, targetPort: FM_PORT }],
        },
      },
    });
  }
}

/**
 * Delete the file-manager Deployment + Service.
 */
export async function stopFileManager(
  k8s: K8sClients,
  namespace: string,
): Promise<void> {
  try {
    await k8s.apps.deleteNamespacedDeployment({ name: FM_NAME, namespace });
  } catch (err: unknown) {
    if (!isK8s404(err)) throw err;
  }
  try {
    await k8s.core.deleteNamespacedService({ name: FM_NAME, namespace });
  } catch (err: unknown) {
    if (!isK8s404(err)) throw err;
  }
}

/**
 * Return the name of a live (non-terminating), Ready file-manager pod, or '' if
 * none is Ready yet. The file-manager is a Deployment, so its pod name is
 * dynamic (file-manager-<hash>); the SFTP gateway needs the real name to exec
 * into the right pod.
 */
export async function getReadyFileManagerPodName(
  k8s: K8sClients,
  namespace: string,
): Promise<string> {
  const pods = await k8s.core.listNamespacedPod({
    namespace,
    labelSelector: `app=${FM_NAME}`,
  });
  const items = (pods as { items?: Array<{
    metadata?: { name?: string; deletionTimestamp?: string };
    status?: { conditions?: Array<{ type?: string; status?: string }> };
  }> }).items ?? [];
  const ready = items.find(
    (p) =>
      !p.metadata?.deletionTimestamp &&
      (p.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') ?? false),
  );
  return ready?.metadata?.name ?? '';
}

/**
 * Check if the file-manager pod is ready.
 */
export async function getFileManagerStatus(
  k8s: K8sClients,
  namespace: string,
): Promise<FileManagerStatus> {
  // Check deployment exists
  try {
    await k8s.apps.readNamespacedDeployment({ name: FM_NAME, namespace });
  } catch (err: unknown) {
    if (isK8s404(err)) return { ready: false, phase: 'not_deployed' };
    throw err;
  }

  // Check pod status
  const pods = await k8s.core.listNamespacedPod({
    namespace,
    labelSelector: `app=${FM_NAME}`,
  });

  const podList = (pods as { items?: Array<{
    metadata?: { deletionTimestamp?: string };
    status?: { phase?: string; conditions?: Array<{ type?: string; status?: string }> };
  }> }).items ?? [];

  if (podList.length === 0) {
    return { ready: false, phase: 'starting', message: 'Pod is being created' };
  }

  // Skip pods that are being deleted — kubelet keeps Ready=True on the
  // pod until termination actually completes, but the operator should
  // see "stopping" not "ready" once a delete has been requested
  // (e.g. quiesce scaled the Deployment to 0). A non-deleting pod
  // takes precedence when both exist mid-rollout.
  const live = podList.find((p) => !p.metadata?.deletionTimestamp);
  const pod = live ?? podList[0];
  const isDeleting = !!pod.metadata?.deletionTimestamp;
  const phase = pod.status?.phase;
  const readyCondition = pod.status?.conditions?.find(
    (c: { type?: string; status?: string }) => c.type === 'Ready' && c.status === 'True'
  );

  if (readyCondition && !isDeleting) {
    return { ready: true, phase: 'ready' };
  }
  if (isDeleting) {
    return { ready: false, phase: 'stopping', message: 'Pod is terminating' };
  }

  if (phase === 'Failed') {
    return { ready: false, phase: 'failed', message: 'Pod failed to start' };
  }

  return { ready: false, phase: 'starting', message: `Pod phase: ${phase}` };
}
