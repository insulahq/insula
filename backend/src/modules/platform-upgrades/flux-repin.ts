/**
 * Flux source re-pin (ADR-045 W13) — move the cluster's deployed revision by
 * PATCHing a Flux `GitRepository.spec.ref` to a release tag. A cluster switched
 * to the signed OCI artifact (R49) reads an `OCIRepository` instead; its re-pin
 * lives in oci-repin.ts, and resolvePlatformSource says which kind a cluster has.
 *
 * Proven by the PR-18 spike (decision #14): a single merge-patch of `spec.ref`
 * is honoured by Flux's source-controller and is reversible. The re-pin is
 * ATOMIC (one API call) so it is safe to issue from either the backend pod or
 * host-side `platform-ops` — neither needs to do anything after the patch; Flux
 * then reconciles every Deployment (incl. platform-api itself) to the new tag.
 */
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';

const FLUX_SRC_GROUP = 'source.toolkit.fluxcd.io';
const FLUX_SRC_VERSION = 'v1';
const FLUX_SRC_PLURAL = 'gitrepositories';
export const FLUX_NAMESPACE = 'flux-system';

/** The Flux source kinds the platform Kustomization can read. */
export type FluxSourceKind = 'GitRepository' | 'OCIRepository';

export const FLUX_SOURCE_PLURAL: Readonly<Record<FluxSourceKind, string>> = {
  GitRepository: 'gitrepositories',
  OCIRepository: 'ocirepositories',
};

/** The source the platform Kustomization reads, in flux-system. */
export interface PlatformSource {
  readonly kind: FluxSourceKind;
  readonly name: string;
}

export interface GitRepoRef {
  readonly branch?: string;
  readonly tag?: string;
  readonly commit?: string;
  /** A release channel: Flux follows the newest tag in this range (staging). */
  readonly semver?: string;
}

/** An OCIRepository's ref: a tag, the digest that wins over it, or a channel. */
export interface OciRef {
  readonly tag?: string;
  readonly digest?: string;
  readonly semver?: string;
}

/** Either kind's `spec.ref`, as read. */
export type SourceRef = GitRepoRef & OciRef;

function isFluxSourceKind(kind: string): kind is FluxSourceKind {
  return kind === 'GitRepository' || kind === 'OCIRepository';
}

/** Stable release tag (CalVer): `vX.Y.Z`. */
const STABLE_TAG_RE = /^v\d+\.\d+\.\d+$/;
/** Release-candidate tag (ADR-045 dec. 3 — `-rc.N` only): `vX.Y.Z-rc.N`. */
const RC_TAG_RE = /^v\d+\.\d+\.\d+-rc\.\d+$/;

/** Whether `tag` is a release tag the re-pin may write (an RC only when allowed). */
export function releaseTagValid(tag: string, opts: { allowPrerelease?: boolean } = {}): boolean {
  return STABLE_TAG_RE.test(tag) || (opts.allowPrerelease === true && RC_TAG_RE.test(tag));
}

/**
 * Map a release version (CalVer, leading `v` optional) to its git tag.
 *
 * By default ONLY a clean `X.Y.Z` → `vX.Y.Z` is accepted — a dev pin (`-<sha>`)
 * or anything non-stable is refused outright (not just by composing
 * isValidVersion, which accepts prereleases). With `allowPrerelease` (Mode B —
 * the `auto_update_include_prereleases` opt-in, default ON staging / OFF prod) an
 * `X.Y.Z-rc.N` is ALSO accepted, so staging can pin a release-candidate tag.
 */
export function gitTagForVersion(version: string, opts: { allowPrerelease?: boolean } = {}): string | null {
  const tag = `v${version.trim().replace(/^v/, '')}`;
  if (STABLE_TAG_RE.test(tag)) return tag;
  if (opts.allowPrerelease === true && RC_TAG_RE.test(tag)) return tag;
  return null;
}

const FLUX_KS_GROUP = 'kustomize.toolkit.fluxcd.io';
const FLUX_KS_PLURAL = 'kustomizations';

/**
 * Resolve WHICH source the platform's Flux Kustomization tracks — so the re-pin
 * targets the right object regardless of its name (production vs staging) and
 * kind (git, or the signed OCI artifact). Reads `Kustomization/<ksName>.spec
 * .sourceRef`; null if absent, in another namespace, or of another kind.
 */
export async function resolvePlatformSource(
  k8s: K8sClients,
  ksName = process.env.PLATFORM_FLUX_KS_NAME || 'platform',
  namespace = FLUX_NAMESPACE,
): Promise<PlatformSource | null> {
  // Refuse a nonsensical Kustomization name (e.g. a spoofed env) before querying.
  if (!/^[a-z0-9]([a-z0-9-]{0,251}[a-z0-9])?$/.test(ksName)) return null;
  try {
    const obj = (await k8s.custom.getNamespacedCustomObject({
      group: FLUX_KS_GROUP,
      version: FLUX_SRC_VERSION,
      namespace,
      plural: FLUX_KS_PLURAL,
      name: ksName,
    } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0])) as {
      spec?: { sourceRef?: { kind?: string; name?: string; namespace?: string } };
    };
    const ref = obj.spec?.sourceRef;
    if (!ref?.name) return null;
    // Flux defaults an omitted kind to nothing; bootstrap always sets it. A source
    // in another namespace is not one this re-pin (or its RBAC) can reach.
    const kind = ref.kind || 'GitRepository';
    if (!isFluxSourceKind(kind) || (ref.namespace && ref.namespace !== namespace)) return null;
    return { kind, name: ref.name };
  } catch (err) {
    const code = (err as { statusCode?: number; code?: number }).statusCode ?? (err as { code?: number }).code;
    if (code === 404) return null;
    throw err;
  }
}

/**
 * The platform Kustomization and its GitRepository source, named `Kind/name`,
 * when they are suspended — a re-pin onto either is a no-op (nothing fetches or
 * applies the new tag). `[]` = both reconciling; null = could not tell (read
 * failed), which the pre-flight reports as unknown, never as "fine".
 */
export async function readFluxSuspension(
  k8s: K8sClients,
  ksName = process.env.PLATFORM_FLUX_KS_NAME || 'platform',
  namespace = FLUX_NAMESPACE,
): Promise<string[] | null> {
  if (!/^[a-z0-9]([a-z0-9-]{0,251}[a-z0-9])?$/.test(ksName)) return null;
  type Spec = { spec?: { suspend?: boolean; sourceRef?: { kind?: string; name?: string; namespace?: string } } };
  const read = async (group: string, plural: string, ns: string, name: string): Promise<Spec> =>
    (await k8s.custom.getNamespacedCustomObject({
      group, version: FLUX_SRC_VERSION, namespace: ns, plural, name,
    } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0])) as Spec;
  try {
    const suspended: string[] = [];
    const ks = await read(FLUX_KS_GROUP, FLUX_KS_PLURAL, namespace, ksName);
    if (ks.spec?.suspend === true) suspended.push(`Kustomization/${ksName}`);
    const src = ks.spec?.sourceRef;
    const kind = src?.kind || 'GitRepository';
    if (src?.name && isFluxSourceKind(kind)) {
      // Flux lets a Kustomization name its source in another namespace.
      const repo = await read(FLUX_SRC_GROUP, FLUX_SOURCE_PLURAL[kind], src.namespace || namespace, src.name);
      if (repo.spec?.suspend === true) suspended.push(`${kind}/${src.name}`);
    }
    return suspended;
  } catch {
    return null;
  }
}

export async function readGitRepositoryRef(
  k8s: K8sClients,
  name: string,
  namespace = FLUX_NAMESPACE,
): Promise<GitRepoRef | null> {
  return readSourceRef(k8s, { kind: 'GitRepository', name }, namespace);
}

/** A source's `spec.ref` (`{}` when it has none); null when the object is absent. */
export async function readSourceRef(
  k8s: K8sClients,
  source: PlatformSource,
  namespace = FLUX_NAMESPACE,
): Promise<SourceRef | null> {
  const obj = await readSourceObject(k8s, source, namespace);
  return obj === null ? null : (obj.spec?.ref ?? {});
}

/** The source object's spec, as far as the re-pin reads it; null when absent. */
export async function readSourceObject(
  k8s: K8sClients,
  source: PlatformSource,
  namespace = FLUX_NAMESPACE,
): Promise<{ readonly spec?: { readonly ref?: SourceRef; readonly url?: string } } | null> {
  try {
    return (await k8s.custom.getNamespacedCustomObject({
      group: FLUX_SRC_GROUP,
      version: FLUX_SRC_VERSION,
      namespace,
      plural: FLUX_SOURCE_PLURAL[source.kind],
      name: source.name,
    } as unknown as Parameters<typeof k8s.custom.getNamespacedCustomObject>[0])) as {
      spec?: { ref?: SourceRef; url?: string };
    };
  } catch (err) {
    const code = (err as { statusCode?: number; code?: number }).statusCode ?? (err as { code?: number }).code;
    if (code === 404) return null;
    throw err;
  }
}

export interface RepinResult {
  readonly ok: boolean;
  readonly name: string;
  readonly previousRef: GitRepoRef | null;
  readonly tag: string;
  readonly reason?: string;
}

/** A single git-ref component (tag/branch/commit) must be the git-ref charset. */
function refValueValid(v: string): boolean {
  return /^[A-Za-z0-9._/+-]{1,250}$/.test(v);
}

/** A GitRepository name must be a DNS-1123 label (defends against a poisoned manifest). */
function k8sNameValid(name: string): boolean {
  return /^[a-z0-9]([a-z0-9-]{0,251}[a-z0-9])?$/.test(name);
}

/**
 * Re-pin a GitRepository's `spec.ref` to an arbitrary recorded ref (tag OR
 * branch OR commit) — the ROLLBACK counterpart to repinGitRepositoryTag, which
 * only writes a tag. Used to restore the exact pre-upgrade ref (which on
 * dev/staging is a branch, on production a tag). Validates exactly one component
 * with the git-ref charset; clears the others. Never throws.
 */
export async function repinGitRepositoryRef(
  k8s: K8sClients,
  name: string,
  ref: GitRepoRef,
  namespace = FLUX_NAMESPACE,
): Promise<RepinResult> {
  if (!k8sNameValid(name)) {
    return { ok: false, name, previousRef: null, tag: '', reason: `refusing malformed GitRepository name ${JSON.stringify(name)}` };
  }
  const tag = ref.tag, branch = ref.branch, commit = ref.commit;
  const present = [tag, branch, commit].filter((x): x is string => typeof x === 'string' && x.length > 0);
  if (present.length !== 1) {
    return { ok: false, name, previousRef: null, tag: '', reason: `refusing to restore an ambiguous/empty ref ${JSON.stringify(ref)}` };
  }
  if (!refValueValid(present[0])) {
    return { ok: false, name, previousRef: null, tag: present[0], reason: `refusing malformed ref value ${JSON.stringify(present[0])}` };
  }
  const previousRef = await readGitRepositoryRef(k8s, name, namespace);
  if (previousRef === null) {
    return { ok: false, name, previousRef: null, tag: present[0], reason: `GitRepository ${namespace}/${name} not found` };
  }
  await (k8s.custom as unknown as {
    patchNamespacedCustomObject: (
      a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
      mw: typeof MERGE_PATCH,
    ) => Promise<unknown>;
  }).patchNamespacedCustomObject(
    {
      group: FLUX_SRC_GROUP, version: FLUX_SRC_VERSION, namespace, plural: FLUX_SRC_PLURAL, name,
      body: { spec: { ref: { tag: tag ?? null, branch: branch ?? null, commit: commit ?? null } } },
    },
    MERGE_PATCH,
  );
  return { ok: true, name, previousRef, tag: present[0] };
}

/**
 * Re-pin a GitRepository's `spec.ref` to `tag`, clearing any `branch`/`commit`
 * (so a branch-tracking source switches cleanly to the tag). The tag is
 * re-validated here as the second gate. Returns ok:false (never throws) when the
 * source is absent or the tag is malformed.
 */
export async function repinGitRepositoryTag(
  k8s: K8sClients,
  name: string,
  tag: string,
  namespace = FLUX_NAMESPACE,
  opts: { allowPrerelease?: boolean } = {},
): Promise<RepinResult> {
  if (!releaseTagValid(tag, opts)) {
    return { ok: false, name, previousRef: null, tag, reason: `refusing malformed tag ${JSON.stringify(tag)}` };
  }
  const previousRef = await readGitRepositoryRef(k8s, name, namespace);
  if (previousRef === null) {
    return { ok: false, name, previousRef: null, tag, reason: `GitRepository ${namespace}/${name} not found` };
  }
  await (k8s.custom as unknown as {
    patchNamespacedCustomObject: (
      a: { group: string; version: string; namespace: string; plural: string; name: string; body: unknown },
      mw: typeof MERGE_PATCH,
    ) => Promise<unknown>;
  }).patchNamespacedCustomObject(
    {
      group: FLUX_SRC_GROUP,
      version: FLUX_SRC_VERSION,
      namespace,
      plural: FLUX_SRC_PLURAL,
      name,
      body: { spec: { ref: { tag, branch: null, commit: null } } },
    },
    MERGE_PATCH,
  );
  return { ok: true, name, previousRef, tag };
}
