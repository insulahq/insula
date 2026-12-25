/**
 * Before a migration import starts: can this cluster open the source's bundles?
 *
 * Every tenant's restic repository is encrypted with a password derived from the
 * PLATFORM_ENCRYPTION_KEY of the cluster that wrote it. With another key, every
 * data restore fails — but only after the import has created the namespace, the
 * volume and the quota, one tenant at a time.
 *
 * So each tenant's repository is opened first, read-only, with the password and
 * through the target its restore will use. That is evidence from the bundle
 * itself; `dr-recover/encryption-preflight.ts` tests this cluster's own rows,
 * which decrypt fine on a cluster that never had the source's key. The same key
 * encrypts the registry credentials inside a bundle, so one answer covers both.
 *
 * There is no "import anyway": it could only produce tenants without data. The
 * operator leaves the affected tenants out, or gives this cluster the key.
 */

import type { FastifyInstance } from 'fastify';
import type {
  DrEncryptionKeyPreflight,
  DrEncryptionProbe,
  DrEncryptionProbeVerdict,
} from '@insula/api-contracts';
import {
  buildResticRepoUri,
  deriveResticPassword,
  isResticRepoMissingError,
  isResticWrongPasswordError,
  listResticSnapshots,
  ResticConcurrencySemaphore,
  type BackupTarget,
  type ResticComponent,
  type ResticRepoLayout,
} from '../tenant-bundles/restic-driver.js';

/** What the check needs to know about the bundle a tenant would be imported from. */
export interface BundleToCheck {
  readonly tenantId: string;
  readonly tenantName: string;
  readonly bundleId: string;
  /** Component names in the bundle's meta.json. */
  readonly components: readonly string[];
  /** From meta.json; bundles written before the field have none. */
  readonly repoLayout?: ResticRepoLayout;
}

const RESTIC_COMPONENTS: readonly ResticComponent[] = ['files', 'mailboxes', 'databases'];
const PARALLEL_PROBES = 2;
/**
 * The check's own slots, shared by every request: a source that does not answer
 * must not hold up this pod's backups and restores, which use the driver's.
 */
const PROBE_SLOTS = new ResticConcurrencySemaphore(PARALLEL_PROBES);
/** Opening a repository takes a second or two; a target that needs longer is not answering. */
const PROBE_TIMEOUT_MS = 30_000;
/** No new probe starts after this; the tenants left count as "not checked". */
const CHECK_DEADLINE_MS = 120_000;
/** Tenants named in a sentence; the probe list has them all. */
const NAMED_TENANTS = 5;

/** The repositories this bundle can live in, likeliest first. Empty: it has no restic data. */
export function candidateRepoUris(target: BackupTarget, bundle: BundleToCheck): string[] {
  const present = RESTIC_COMPONENTS.filter((c) => bundle.components.includes(c));
  if (present.length === 0) return [];
  // The component is ignored by the per-tenant layout.
  const perTenant = [buildResticRepoUri(target, bundle.tenantId, 'files', 'per-tenant')];
  const perComponent = present.map((c) => buildResticRepoUri(target, bundle.tenantId, c, 'per-component'));
  if (bundle.repoLayout === 'per-tenant') return perTenant;
  if (bundle.repoLayout === 'per-component') return perComponent;
  return [...perTenant, ...perComponent];
}

/**
 * Open the bundle's repository. `absent` = no evidence about the key: no restic
 * data, no repository, or a failure that says nothing about the password.
 */
export async function probeBundleKey(
  target: BackupTarget,
  bundle: BundleToCheck,
  keyHex: string,
  log: Pick<FastifyInstance['log'], 'warn'>,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<DrEncryptionProbeVerdict> {
  try {
    for (const repoUri of candidateRepoUris(target, bundle)) {
      try {
        await listResticSnapshots({
          target,
          passwordHex: deriveResticPassword(keyHex, bundle.tenantId),
          repoUri,
          readOnly: true,
          tagFilters: [`bundle-id=${bundle.bundleId}`],
          semaphore: PROBE_SLOTS,
          timeoutMs,
        });
        return 'ok';
      } catch (err) {
        if (isResticWrongPasswordError(err)) return 'wrong_key';
        if (!isResticRepoMissingError(err)) throw err;
      }
    }
  } catch (err) {
    log.warn(
      { err: err instanceof Error ? err.message : String(err), tenantId: bundle.tenantId, bundleId: bundle.bundleId },
      'migration: could not check the encryption key of a bundle',
    );
  }
  return 'absent';
}

function names(probes: readonly DrEncryptionProbe[]): string {
  const shown = probes.slice(0, NAMED_TENANTS).map((p) => p.label ?? p.ref).join(', ');
  const more = probes.length - NAMED_TENANTS;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

/** Fold the probes into the verdict the import acts on. Pure. */
export function decideBundleKeyGate(probes: readonly DrEncryptionProbe[]): DrEncryptionKeyPreflight {
  const opened = probes.filter((p) => p.verdict === 'ok');
  const refused = probes.filter((p) => p.verdict === 'wrong_key');
  const unchecked = probes.filter((p) => p.verdict !== 'ok' && p.verdict !== 'wrong_key');
  const counts = {
    probed: opened.length + refused.length,
    ok: opened.length,
    failed: refused.length,
    probes: [...probes],
  };

  if (refused.length > 0) {
    return {
      ...counts,
      verdict: 'mismatch',
      summary:
        `The backups of ${refused.length} of ${probes.length} tenant(s) were encrypted with another `
        + `cluster's PLATFORM_ENCRYPTION_KEY: ${names(refused)}. Their files, mail and databases `
        + 'cannot be restored here, so nothing is imported.',
      remedy:
        `${refused.length < probes.length ? 'Leave these tenants out of the import, or bootstrap' : 'Bootstrap'} this cluster with the source cluster's `
        + 'PLATFORM_ENCRYPTION_KEY, from the source\'s secrets bundle (Backups → Disaster Recovery). Do that '
        + 'on a new cluster only: replacing the key of a cluster in use makes its own backups and stored '
        + 'credentials unreadable.',
    };
  }

  if (opened.length === 0 || unchecked.length > 0) {
    return {
      ...counts,
      verdict: 'unverified',
      summary: probes.length === 0
        ? 'There is no tenant to import, so there was no backup to check.'
        : `The encryption key could not be checked for ${unchecked.length} of ${probes.length} tenant(s): `
          + `${names(unchecked)}. Their backups hold no files, mail or databases, could not be read `
          + 'just now, or the check ran out of time. If this cluster has another key than the source, their restore will fail.',
      remedy: null,
    };
  }

  return {
    ...counts,
    verdict: 'ok',
    summary: `This cluster's encryption key opens the backups of all ${opened.length} tenant(s).`,
    remedy: null,
  };
}

export async function runBundleKeyPreflight(
  app: FastifyInstance,
  targetConfigId: string,
  bundles: readonly BundleToCheck[],
): Promise<DrEncryptionKeyPreflight> {
  if (bundles.length === 0) return decideBundleKeyGate([]);
  const verdicts = new Map<string, DrEncryptionProbeVerdict>();
  const config = app.config as Record<string, unknown>;
  const keyHex = (config.PLATFORM_ENCRYPTION_KEY as string | undefined) ?? process.env.PLATFORM_ENCRYPTION_KEY;

  try {
    if (!keyHex) throw new Error('PLATFORM_ENCRYPTION_KEY not configured');
    const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
    const { resolveTenantBundleReadTarget } = await import('../backup-source-shim/service.js');
    const kubeconfigPath = (config.KUBECONFIG_PATH as string | undefined)
      ?? process.env.KUBECONFIG_PATH ?? process.env.KUBECONFIG;
    const { target } = await resolveTenantBundleReadTarget(
      app.db, createK8sClients(kubeconfigPath), targetConfigId, app.log,
    );
    const queue = [...bundles];
    const deadline = Date.now() + CHECK_DEADLINE_MS;
    await Promise.all(Array.from({ length: PARALLEL_PROBES }, async () => {
      for (let b = queue.shift(); b && Date.now() < deadline; b = queue.shift()) {
        verdicts.set(b.tenantId, await probeBundleKey(target, b, keyHex, app.log));
      }
    }));
  } catch (err) {
    // No way to the bundles is not a wrong key: report "not verified".
    app.log.warn(
      { err: err instanceof Error ? err.message : String(err), targetConfigId },
      'migration: could not check the source\'s encryption key',
    );
  }

  return decideBundleKeyGate(bundles.map((b) => ({
    source: 'bundle_repository' as const,
    ref: b.tenantId,
    label: b.tenantName,
    verdict: verdicts.get(b.tenantId) ?? 'absent',
  })));
}
