/**
 * Upgrade orchestration (ADR-045 W13) — ties the version spine (DB settings) +
 * the pure decision (planUpgrade) + the Flux re-pin (repinGitRepositoryTag) into
 * one `runUpgrade` used by BOTH the backend route and host-side `platform-ops
 * upgrade`. DRY-RUN unless `apply` is set; the re-pin is a single atomic patch.
 *
 * Per the PR-18 spike: dev/staging auto-follow a branch (so the AUTO path no-ops
 * there); the tag re-pin is meaningful on a tag-tracking production source.
 */
import { eq } from 'drizzle-orm';
import { platformSettings } from '../../db/schema.js';
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { planUpgrade, type UpgradeDecision } from './upgrade-planner.js';
import { gitTagForVersion, readFluxSuspension, readSourceObject, repinGitRepositoryTag, resolvePlatformSource, FLUX_NAMESPACE, type PlatformSource, type RepinResult } from './flux-repin.js';
import { repinOciRepository, type OciRepinTarget } from './oci-repin.js';
import type { ReleasePinsReader } from '../release-source/pins-reader.js';

const CURRENT_VERSION = (process.env.PLATFORM_VERSION?.replace(/^v/, '') ?? 'unknown').trim();
const ENVIRONMENT = process.env.PLATFORM_ENV ?? 'production';

/** Key-value seam over platform_settings — keeps runUpgrade testable + DB-agnostic. */
export interface SettingsIO {
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (key: string, value: string) => Promise<void>;
}

/** Real platform_settings-backed SettingsIO. */
export function dbSettings(db: Database): SettingsIO {
  return {
    get: async (key) => {
      const rows = await db.select().from(platformSettings).where(eq(platformSettings.key, key)).limit(1);
      return rows[0]?.value ?? null;
    },
    set: async (key, value) => {
      await db
        .insert(platformSettings)
        .values({ key, value })
        .onConflictDoUpdate({ target: platformSettings.key, set: { value } });
    },
  };
}

export interface RunUpgradeOpts {
  readonly mode: 'manual' | 'auto';
  readonly requestedVersion?: string;
  /** false = dry-run plan only (default); true = actually re-pin. */
  readonly apply: boolean;
  /**
   * Optional rollback safety net (W16). When present, a rescue snapshot +
   * manifest is captured BEFORE the apply re-pin; a failed capture ABORTS the
   * upgrade. Decoupled (a thin seam) to avoid an orchestrate ↔ rollback cycle —
   * the caller wires it to `captureUpgradeRescue(realRollbackDeps(db, k8s), …)`.
   */
  readonly rollback?: {
    capture: (input: { fromVersion: string | null; toVersion: string; source: PlatformSource }) => Promise<{ ok: boolean; reason?: string }>;
  };
  /**
   * Reads the target release's signed pins through the cluster's release source
   * (R49). An OCI source is pinned to the manifests digest read here.
   */
  readonly releasePins: ReleasePinsReader;
}

export interface RunUpgradeResult {
  readonly decision: UpgradeDecision;
  readonly environment: string;
  /** The name of the platform's Flux source, of either kind (the field predates OCI). */
  readonly gitRepository: string | null;
  readonly applied: boolean;
  readonly repin?: RepinResult;
  /** A human-facing summary line. */
  readonly summary: string;
}

export async function runUpgrade(settings: SettingsIO, k8s: K8sClients, opts: RunUpgradeOpts): Promise<RunUpgradeResult> {
  const rawInstalled = await settings.get('installed_platform_version');
  const installed = rawInstalled ?? CURRENT_VERSION;
  const available = await settings.get('available_version');
  const autoUpdate = (await settings.get('auto_update')) === 'true';
  const breaking = (await settings.get('available_breaking')) === 'true';
  // Mode B (ADR-045 dec. 11/12): a cluster that opted into prereleases may re-pin
  // Flux to a `-rc.N` tag. Default OFF → production never pins a release-candidate
  // tag, even via an explicit `--version <rc>` (defence in depth).
  const allowPrerelease = (await settings.get('auto_update_include_prereleases')) === 'true';

  const decision = planUpgrade({
    installed,
    available,
    autoUpdate,
    breaking,
    requestedVersion: opts.requestedVersion,
    mode: opts.mode,
  });

  if (!decision.proceed) {
    return { decision, environment: ENVIRONMENT, gitRepository: null, applied: false, summary: `no-op: ${decision.reason}` };
  }
  if (!opts.apply) {
    const dry = await resolvePlatformSource(k8s);
    return {
      decision,
      environment: ENVIRONMENT,
      gitRepository: dry?.name ?? null,
      applied: false,
      summary: `DRY-RUN: would re-pin ${dry ? `${dry.kind}/${dry.name}` : '<no platform Flux source found>'} → ${gitTagForVersion(decision.target!, { allowPrerelease }) ?? '<bad tag>'} (${decision.reason})`,
    };
  }

  // apply: resolve the source the platform Kustomization tracks, then re-pin it.
  const source = await resolvePlatformSource(k8s);
  if (!source) {
    return { decision, environment: ENVIRONMENT, gitRepository: null, applied: false, summary: 'could not resolve the platform Flux source (is this a Flux-managed cluster?)' };
  }
  const gitRepository = source.name;
  const tag = gitTagForVersion(decision.target!, { allowPrerelease });
  if (!tag) {
    return { decision, environment: ENVIRONMENT, gitRepository, applied: false, summary: `target ${decision.target} has no clean release tag` };
  }

  // The upgrade IS the re-pin: with the platform Kustomization or its source
  // suspended it changes nothing while reporting "Flux is reconciling". Refused
  // here so every caller (API, host CLI, auto-update) gets it, not only the UI's
  // pre-flight. Unreadable (null) proceeds — the pre-flight surfaces that warn.
  const suspended = await readFluxSuspension(k8s);
  if (suspended && suspended.length > 0) {
    return {
      decision, environment: ENVIRONMENT, gitRepository, applied: false,
      summary: `refused — Flux is suspended (${suspended.join(', ')}), so a re-pin would change nothing; resume it first (flux resume source git / flux resume kustomization)`,
    };
  }

  // An OCI source moves to the digest the target's signed manifest names. Read
  // it before the rescue, so a release that cannot be pinned costs no snapshot.
  let ociTarget: OciRepinTarget | null = null;
  if (source.kind === 'OCIRepository') {
    const planned = await planOciTarget(k8s, source.name, decision.target!, tag, opts.releasePins);
    if (!planned.ok) {
      return { decision, environment: ENVIRONMENT, gitRepository, applied: false, summary: `refused — ${planned.reason}` };
    }
    ociTarget = planned.target;
  }

  // MANDATORY rollback safety net (W16, #15): capture rescue snapshots + record
  // the pre-upgrade ref BEFORE re-pinning. If the rescue can't be taken, ABORT —
  // never re-pin without a way back.
  if (opts.rollback) {
    const rescue = await opts.rollback.capture({ fromVersion: installed, toVersion: decision.target!, source });
    if (!rescue.ok) {
      return { decision, environment: ENVIRONMENT, gitRepository, applied: false, summary: `aborted — rollback rescue failed: ${rescue.reason ?? 'unknown'}` };
    }
  }

  const repin = ociTarget
    ? await repinOciRepository(k8s, gitRepository, ociTarget, FLUX_NAMESPACE, { allowPrerelease })
    : await repinGitRepositoryTag(k8s, gitRepository, tag, FLUX_NAMESPACE, { allowPrerelease });
  if (repin.ok) {
    // Record the in-flight target so the UI/poller can show "upgrading → X".
    await settings.set('pending_update_version', decision.target!);
  }
  return {
    decision,
    environment: ENVIRONMENT,
    gitRepository,
    applied: repin.ok,
    repin,
    summary: repin.ok
      ? `re-pinned ${source.kind}/${gitRepository} → ${tag}${ociTarget?.digest ? ` (${ociTarget.digest.slice(0, 19)}…)` : ''} — Flux is reconciling ${installed} → ${decision.target}`
      : `re-pin failed: ${repin.reason ?? 'unknown'}`,
  };
}

type OciPlan = { readonly ok: true; readonly target: OciRepinTarget } | { readonly ok: false; readonly reason: string };

/**
 * What an OCI source moves to for release `version`. A channel source (staging)
 * takes only the tag, as a git source does. A pinned one takes the digest the
 * release's signed manifest names, and only from the repository it already
 * reads: platform-api may not change the URL, so a release published elsewhere
 * is refused rather than pinned to a digest that registry does not hold.
 */
async function planOciTarget(
  k8s: K8sClients,
  name: string,
  version: string,
  tag: string,
  readPins: ReleasePinsReader,
): Promise<OciPlan> {
  const obj = await readSourceObject(k8s, { kind: 'OCIRepository', name });
  if (obj === null) return { ok: false, reason: `OCIRepository ${FLUX_NAMESPACE}/${name} not found` };
  if (obj.spec?.ref?.semver) return { ok: true, target: { tag, digest: null } };
  const read = await readPins(version);
  if (!read.ok) return { ok: false, reason: `release ${tag}'s signed manifest could not be read from ${read.where}: ${read.reason}` };
  const artifact = read.pins.manifests;
  if (!artifact) return { ok: false, reason: `release ${tag} publishes no signed manifests artifact, so the cluster's OCI source has nothing to pin` };
  const url = `oci://${artifact.repository}`;
  if (obj.spec?.url !== url) {
    return {
      ok: false,
      reason: `release ${tag} is published at ${url}, but the cluster's source reads ${obj.spec?.url ?? '<no url>'}, ` +
        'and platform-api may not change where the source reads from',
    };
  }
  return { ok: true, target: { tag, digest: artifact.digest } };
}
