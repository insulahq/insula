/**
 * R49 — re-pin a platform `OCIRepository` (the signed `k8s/` artifact) to a
 * release, the OCI counterpart of repinGitRepositoryTag.
 *
 * A pinned source (production) moves to `{tag, digest}`: the digest comes from
 * the release's signed manifest, and Flux fetches by digest whenever one is set,
 * so a tag moved on the registry is never fetched. Flux still verifies the
 * artifact's signature against the platform's key before applying it.
 *
 * A source that follows a release channel (`ref.semver`, staging) only gets the
 * tag, as a git source does: Flux ranks semver above a tag, so the channel keeps
 * deciding. Writing the digest there would pin the channel.
 *
 * The admission policy platform-api-flux-scope lets platform-api change only
 * `spec.ref`, and on an OCIRepository only to a release tag and a sha256 digest.
 */
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';
import { OCI_DIGEST_RE } from '../release-source/pins.js';
import { FLUX_NAMESPACE, FLUX_SOURCE_PLURAL, readSourceRef, releaseTagValid, type OciRef, type RepinResult } from './flux-repin.js';

const OCI_SOURCE = (name: string) => ({ kind: 'OCIRepository', name }) as const;

function k8sNameValid(name: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,251}[a-z0-9])?$/.test(name);
}

async function patchOciRef(k8s: K8sClients, name: string, ref: Record<string, string | null>, namespace: string): Promise<void> {
  await (k8s.custom as unknown as {
    patchNamespacedCustomObject: (
      a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
      mw: typeof MERGE_PATCH,
    ) => Promise<unknown>;
  }).patchNamespacedCustomObject(
    {
      group: 'source.toolkit.fluxcd.io', version: 'v1', namespace, plural: FLUX_SOURCE_PLURAL.OCIRepository, name,
      body: { spec: { ref } },
    },
    MERGE_PATCH,
  );
}

export interface OciRepinTarget {
  readonly tag: string;
  /** From the release's signed manifest; null only for a channel source. */
  readonly digest: string | null;
}

/**
 * Re-pin OCIRepository `name` to a release. Returns ok:false (never throws on a
 * refusal) for a malformed name, tag or digest, an absent source, or a pinned
 * source asked to move without a digest.
 */
export async function repinOciRepository(
  k8s: K8sClients,
  name: string,
  target: OciRepinTarget,
  namespace = FLUX_NAMESPACE,
  opts: { allowPrerelease?: boolean } = {},
): Promise<RepinResult> {
  const { tag, digest } = target;
  const refuse = (reason: string): RepinResult => ({ ok: false, name, previousRef: null, tag, reason });
  if (!k8sNameValid(name)) return refuse(`refusing malformed OCIRepository name ${JSON.stringify(name)}`);
  if (!releaseTagValid(tag, opts)) return refuse(`refusing malformed tag ${JSON.stringify(tag)}`);
  if (digest !== null && !OCI_DIGEST_RE.test(digest)) return refuse(`refusing malformed digest ${JSON.stringify(digest)}`);
  const previousRef = await readSourceRef(k8s, OCI_SOURCE(name), namespace);
  if (previousRef === null) return refuse(`OCIRepository ${namespace}/${name} not found`);
  const channel = typeof previousRef.semver === 'string' && previousRef.semver.length > 0;
  if (!channel && digest === null) return refuse(`release ${tag} names no manifests digest to pin`);
  await patchOciRef(k8s, name, channel ? { tag } : { tag, digest }, namespace);
  return { ok: true, name, previousRef, tag };
}

/**
 * Restore a recorded ref (rollback): the tag, and the digest when one was
 * recorded. A recorded channel is left as it is, since platform-api may not
 * write `semver`; a channel source re-pinned only its tag.
 */
export async function restoreOciRef(
  k8s: K8sClients,
  name: string,
  ref: OciRef,
  namespace = FLUX_NAMESPACE,
): Promise<RepinResult> {
  const tag = ref.tag ?? '';
  const refuse = (reason: string): RepinResult => ({ ok: false, name, previousRef: null, tag, reason });
  if (!k8sNameValid(name)) return refuse(`refusing malformed OCIRepository name ${JSON.stringify(name)}`);
  // A rollback may return to a release candidate it was on before.
  if (!releaseTagValid(tag, { allowPrerelease: true })) return refuse(`refusing to restore ref ${JSON.stringify(ref)} without a release tag`);
  const digest = ref.digest ?? null;
  if (digest !== null && !OCI_DIGEST_RE.test(digest)) return refuse(`refusing malformed digest ${JSON.stringify(digest)}`);
  const previousRef = await readSourceRef(k8s, OCI_SOURCE(name), namespace);
  if (previousRef === null) return refuse(`OCIRepository ${namespace}/${name} not found`);
  await patchOciRef(k8s, name, { tag, digest }, namespace);
  return { ok: true, name, previousRef, tag };
}
