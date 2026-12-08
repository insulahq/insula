/**
 * `insula platform-source` — the Flux objects it reads and writes, behind one
 * seam so the switch logic is unit-testable. The real implementation talks to
 * the kube-API with the host's admin kubeconfig: platform-api cannot do this
 * work, because platform-api-flux-scope lets it change only a source's
 * `spec.ref` and a Kustomization's `spec.suspend`.
 */
import type { K8sClients } from '../../../modules/k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../../shared/k8s-patch.js';

export const FLUX_NAMESPACE = 'flux-system';
export const PLATFORM_KUSTOMIZATION = 'platform';
/** The platform's signing key, as the OCIRepository's cosign verify reads it. */
export const RELEASE_KEY_SECRET = 'platform-release-key';
/** A private CA a manifests registry mirror is signed by (optional). */
export const REGISTRY_CA_SECRET = 'platform-manifests-registry-ca';

export type FluxKind = 'Kustomization' | 'GitRepository' | 'OCIRepository';

export interface Condition {
  readonly type: string;
  readonly status: string;
  readonly reason?: string;
  readonly message?: string;
}

export interface FluxObjectState {
  readonly spec: Readonly<Record<string, unknown>>;
  readonly generation: number | null;
  readonly observedGeneration: number | null;
  readonly conditions: readonly Condition[];
  /** A source's `status.artifact.revision`, e.g. `v2026.12.6@sha256:…`. */
  readonly artifactRevision: string | null;
  /** A Kustomization's `status.lastAppliedRevision`. */
  readonly lastAppliedRevision: string | null;
  /** A Kustomization's `status.lastAttemptedRevision`. */
  readonly lastAttemptedRevision: string | null;
}

export interface FluxIo {
  /** The object, or null when it does not exist. */
  read(kind: FluxKind, name: string): Promise<FluxObjectState | null>;
  /** RFC 7396 merge of `spec` into the object's spec (null removes a key). */
  patchSpec(kind: FluxKind, name: string, spec: Readonly<Record<string, unknown>>): Promise<void>;
  createOciRepository(name: string, spec: Readonly<Record<string, unknown>>): Promise<void>;
  /** Create or replace a flux-system Secret's string data. */
  putSecret(name: string, data: Readonly<Record<string, string>>): Promise<void>;
}

const GROUPS: Readonly<Record<FluxKind, { group: string; plural: string }>> = {
  Kustomization: { group: 'kustomize.toolkit.fluxcd.io', plural: 'kustomizations' },
  GitRepository: { group: 'source.toolkit.fluxcd.io', plural: 'gitrepositories' },
  OCIRepository: { group: 'source.toolkit.fluxcd.io', plural: 'ocirepositories' },
};

const LABELS = { 'app.kubernetes.io/part-of': 'hosting-platform', 'app.kubernetes.io/managed-by': 'insula-platform-source' };

function statusCode(err: unknown): number | null {
  const e = err as { statusCode?: number; code?: number } | null;
  return e?.statusCode ?? (typeof e?.code === 'number' ? e.code : null);
}

function toState(obj: Record<string, unknown>): FluxObjectState {
  const meta = (obj.metadata ?? {}) as { generation?: number };
  const status = (obj.status ?? {}) as {
    observedGeneration?: number;
    conditions?: Condition[];
    artifact?: { revision?: string };
    lastAppliedRevision?: string;
    lastAttemptedRevision?: string;
  };
  return {
    spec: (obj.spec ?? {}) as Record<string, unknown>,
    generation: typeof meta.generation === 'number' ? meta.generation : null,
    observedGeneration: typeof status.observedGeneration === 'number' ? status.observedGeneration : null,
    conditions: Array.isArray(status.conditions) ? status.conditions : [],
    artifactRevision: status.artifact?.revision ?? null,
    lastAppliedRevision: status.lastAppliedRevision ?? null,
    lastAttemptedRevision: status.lastAttemptedRevision ?? null,
  };
}

type CustomApi = {
  getNamespacedCustomObject: (a: { group: string; version: string; namespace: string; plural: string; name: string }) => Promise<unknown>;
  createNamespacedCustomObject: (a: { group: string; version: string; namespace: string; plural: string; body: unknown }) => Promise<unknown>;
  patchNamespacedCustomObject: (
    a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
    mw: typeof MERGE_PATCH,
  ) => Promise<unknown>;
};

type CoreApi = {
  readNamespacedSecret: (a: { name: string; namespace: string }) => Promise<unknown>;
  createNamespacedSecret: (a: { namespace: string; body: unknown }) => Promise<unknown>;
  replaceNamespacedSecret: (a: { name: string; namespace: string; body: unknown }) => Promise<unknown>;
};

export function realFluxIo(k8s: K8sClients): FluxIo {
  const custom = k8s.custom as unknown as CustomApi;
  const core = k8s.core as unknown as CoreApi;
  const at = (kind: FluxKind) => ({ ...GROUPS[kind], version: 'v1', namespace: FLUX_NAMESPACE });
  return {
    async read(kind, name) {
      try {
        return toState((await custom.getNamespacedCustomObject({ ...at(kind), name })) as Record<string, unknown>);
      } catch (err) {
        if (statusCode(err) === 404) return null;
        throw err;
      }
    },
    async patchSpec(kind, name, spec) {
      await custom.patchNamespacedCustomObject({ ...at(kind), name, body: { spec } }, MERGE_PATCH);
    },
    async createOciRepository(name, spec) {
      await custom.createNamespacedCustomObject({
        ...at('OCIRepository'),
        body: {
          apiVersion: 'source.toolkit.fluxcd.io/v1',
          kind: 'OCIRepository',
          metadata: { name, namespace: FLUX_NAMESPACE, labels: LABELS },
          spec,
        },
      });
    },
    async putSecret(name, data) {
      const body = { apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace: FLUX_NAMESPACE, labels: LABELS }, type: 'Opaque', stringData: data };
      try {
        await core.readNamespacedSecret({ name, namespace: FLUX_NAMESPACE });
      } catch (err) {
        if (statusCode(err) !== 404) throw err;
        // backup-coverage: excluded:cluster-infrastructure (a copy of /etc/platform/cosign.pub, rewritten by every use-oci)
        await core.createNamespacedSecret({ namespace: FLUX_NAMESPACE, body });
        return;
      }
      await core.replaceNamespacedSecret({ name, namespace: FLUX_NAMESPACE, body });
    },
  };
}

/** The condition `type`, if the object reports it. */
export function condition(state: FluxObjectState, type: string): Condition | null {
  return state.conditions.find((c) => c.type === type) ?? null;
}

/** Whether the controller has seen the object's current spec. */
export function observedCurrent(state: FluxObjectState): boolean {
  return state.generation === null || state.observedGeneration === state.generation;
}
