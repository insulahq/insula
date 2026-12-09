/**
 * The per-tenant OpenZiti tunneler: what it runs and where it keeps its identity.
 *
 * It runs `ziti-edge-tunnel run-host` — userspace, no tun device, no
 * NET_ADMIN. The tenant's identity hosts every Ziti service it may Bind, and
 * each connection is forwarded to the address in that service's `host.v1`
 * config: the deployment's in-cluster Service (host-target.ts). End users
 * reach the app through their own Ziti client; there is no public Ingress.
 *
 * The image's own entrypoint does the enrollment: given ZITI_IDENTITY_BASENAME,
 * it enrolls `<basename>.jwt` from the token directory into
 * `<basename>.json` in the identity directory when that file is absent, then
 * runs the tunneler with it.
 *
 * Why the identity lives on the tenant's volume: an enrollment token works
 * once. The controller burns it on first use, so an identity that lived in an
 * emptyDir was lost on the first restart — a node drain, an eviction, an image
 * bump — and the pod could never enroll again. It is kept under
 * `.platform/ziti-tunneler` on the tenant's storage volume, which every
 * tenant pod mounts the same way, which the storage quiesce already scales
 * down, and which costs no quota (a volume of its own would not fit: the
 * storage quota is the plan's exact size, all of it claimed by that volume).
 * The tenant's backups carry it, so a restore keeps the enrolled identity.
 *
 * The basename is derived from the token. A new token from the tenant gets a
 * new basename, so the pod enrolls it instead of reusing the identity the old
 * token made. The old identity file is left where it is: whether that identity
 * still works is decided on the tenant's controller, not by its key file.
 */
import { createHash } from 'node:crypto';
import type * as k8s from '@kubernetes/client-node';
import type { platformPodPlacement } from '../tenant-placement/pod-placement.js';

export const ZITI_TUNNELER_NAME = 'ziti-tunneler';
export const ZITI_ENROLLMENT_SECRET = 'ziti-tunneler-enrollment';
/** Inside the tenant's storage volume. */
export const ZITI_IDENTITY_SUBPATH = '.platform/ziti-tunneler';
/** The image's ZITI_IDENTITY_DIR default. */
const IDENTITY_DIR = '/ziti-edge-tunnel';
/** The first directory the image's entrypoint searches for `<basename>.jwt`. */
const TOKEN_DIR = '/var/run/secrets/netfoundry.io/enrollment-token';
/** On the pod template: which identity the pod runs, so a start check can tell its pods from older ones. */
export const ZITI_IDENTITY_ANNOTATION = 'insula.host/ziti-identity';

/** Pure. Stable per token; never reveals it. */
export function zitiIdentityBasename(enrollmentJwt: string): string {
  return `identity-${createHash('sha256').update(enrollmentJwt).digest('hex').slice(0, 16)}`;
}

/** Pure. Holds the one-shot enrollment token under the key the entrypoint looks for. */
export function buildZitiEnrollmentSecret(namespace: string, basename: string, enrollmentJwt: string): k8s.V1Secret {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: {
      name: ZITI_ENROLLMENT_SECRET,
      namespace,
      labels: { 'app.kubernetes.io/name': ZITI_TUNNELER_NAME, 'app.kubernetes.io/managed-by': 'platform-api' },
    },
    stringData: { [`${basename}.jwt`]: enrollmentJwt },
  };
}

export interface ZitiTunnelerDeploymentInput {
  readonly namespace: string;
  readonly basename: string;
  readonly image: string;
  /** platformPodPlacement(): the tenant's node, and the overhead PriorityClass. */
  readonly placement: ReturnType<typeof platformPodPlacement>;
}

/** Pure. */
export function buildZitiTunnelerDeployment(input: ZitiTunnelerDeploymentInput): k8s.V1Deployment {
  const labels = { 'app.kubernetes.io/name': ZITI_TUNNELER_NAME };
  return {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: ZITI_TUNNELER_NAME, namespace: input.namespace, labels },
    spec: {
      replicas: 1,
      // One identity, one tunneler: never two pods writing the same
      // identity file (the tunneler rewrites it when it renews its cert).
      strategy: { type: 'Recreate' },
      selector: { matchLabels: labels },
      template: {
        metadata: { labels, annotations: { [ZITI_IDENTITY_ANNOTATION]: input.basename } },
        spec: {
          ...input.placement,
          volumes: [
            { name: 'identity', persistentVolumeClaim: { claimName: `${input.namespace}-storage` } },
            { name: 'enrollment-token', secret: { secretName: ZITI_ENROLLMENT_SECRET } },
          ],
          containers: [{
            name: 'tunneler',
            image: input.image,
            // The entrypoint takes the run mode as its first argument.
            args: ['run-host'],
            env: [
              { name: 'ZITI_IDENTITY_DIR', value: IDENTITY_DIR },
              { name: 'ZITI_IDENTITY_BASENAME', value: input.basename },
            ],
            volumeMounts: [
              { name: 'identity', mountPath: IDENTITY_DIR, subPath: ZITI_IDENTITY_SUBPATH },
              { name: 'enrollment-token', mountPath: TOKEN_DIR, readOnly: true },
            ],
            securityContext: {
              allowPrivilegeEscalation: false,
              // run-host needs no network capability. DAC_OVERRIDE alone is
              // kept: the identity sits on the tenant's volume, where the
              // file manager's ownership repair can hand it to the site user,
              // and root without it could no longer read its own 0600 key.
              capabilities: { drop: ['ALL'], add: ['DAC_OVERRIDE'] },
              seccompProfile: { type: 'RuntimeDefault' },
            },
            resources: {
              requests: { cpu: '20m', memory: '64Mi' },
              limits: { cpu: '200m', memory: '256Mi' },
            },
          }],
        },
      },
    },
  };
}

/** Waiting reasons that mean the tunneler will not start without a change. */
const FATAL_WAITING = new Set([
  'CrashLoopBackOff', 'ErrImagePull', 'ImagePullBackOff', 'CreateContainerConfigError', 'CreateContainerError',
]);
/**
 * How long the tunneler must stay up to count as started. A token the
 * controller refuses fails the enrollment, and the entrypoint exits within
 * seconds of starting.
 */
export const ZITI_STABLE_MS = 10_000;

export type TunnelerStartState =
  | { readonly state: 'running' }
  | { readonly state: 'starting' }
  | { readonly state: 'failed'; readonly pod: string; readonly reason: string };

/** Pure: how the tunneler pods running `basename` are doing at `now`. */
export function tunnelerStartState(pods: ReadonlyArray<k8s.V1Pod>, basename: string, now: number): TunnelerStartState {
  const current = pods.filter((p) => !p.metadata?.deletionTimestamp
    && p.metadata?.annotations?.[ZITI_IDENTITY_ANNOTATION] === basename);
  for (const pod of current) {
    for (const cs of pod.status?.containerStatuses ?? []) {
      const waiting = cs.state?.waiting?.reason;
      const terminated = cs.state?.terminated;
      const startedAt = cs.state?.running?.startedAt;
      const upFor = startedAt === undefined ? 0 : now - new Date(startedAt).getTime();
      if (startedAt !== undefined && upFor >= ZITI_STABLE_MS) return { state: 'running' };
      // A restart long ago is history; one just now is a crash loop between runs.
      const restartedJustNow = startedAt !== undefined && (cs.restartCount ?? 0) > 0;
      if ((waiting && FATAL_WAITING.has(waiting)) || terminated || restartedJustNow) {
        return {
          state: 'failed',
          pod: pod.metadata?.name ?? '?',
          reason: waiting ?? terminated?.reason ?? cs.lastState?.terminated?.reason ?? 'restarted',
        };
      }
    }
  }
  return { state: 'starting' };
}

/**
 * What the kubelet returns in place of a log it no longer has — the body of
 * a 200, not an error, so it must not be mistaken for the tunneler's words.
 */
export function isKubeletLogPlaceholder(body: string): boolean {
  return /^(unable to retrieve container logs|previous terminated container .* not found|container .* is waiting to start)/i
    .test(body.trim());
}

/** Why the tunneler stopped, from its log, in the tenant's terms. Pure. */
export function explainTunnelerLog(log: string): string {
  if (/INVALID_ENROLLMENT_TOKEN|JWT not accepted|token is not valid/i.test(log)) {
    return 'the controller refused the enrollment token: it has been used or revoked. '
      + 'Create a new enrollment for the identity on your controller and save it on the provider';
  }
  if (/certificate verify failed|x509|self[- ]signed|unknown authority/i.test(log)) {
    return 'the controller\'s TLS certificate is not trusted';
  }
  if (/could not resolve|no such host|connection refused|ECONNREFUSED|timed out|timeout|unreachable/i.test(log)) {
    return 'the controller could not be reached from the cluster';
  }
  const lines = log.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const error = [...lines].reverse().find((l) => /\bERROR\b/.test(l));
  // Drop the SDK's "(pid)[ seconds]" prefix.
  const said = (error ?? lines.at(-1) ?? '').replace(/^\(\d+\)\[\s*[\d.]+\]\s*/, '');
  return said ? `it said: ${said.slice(0, 300)}` : 'it left no log';
}
