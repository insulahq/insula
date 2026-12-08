/**
 * Production wiring for `platform-ops self-upgrade` (ADR-045 W11.5).
 *
 * `realSelfUpgradeOps` binds the pure orchestrator (upgrade.ts) to real I/O: the
 * platform-version ConfigMap (the target; no fallback when the cluster is down),
 * release-asset downloads from the configured release source (R49: the
 * platform-release-source ConfigMap — GitHub by default, or an http mirror;
 * host-allowlisted on every redirect, size-capped), the pinned host cosign key (/etc/platform/cosign.pub), the W11 verifier (pure Node
 * crypto), and an atomic same-dir-temp + rename binary replacement.
 *
 * Every heavy import is dynamic so the lean subcommands (version/cluster/shell)
 * never pull the k8s graph, and so a self-upgrade run on a bare host degrades
 * gracefully when the cluster is down.
 */

import { readFileSync, writeFileSync, renameSync, rmSync, existsSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';
import { verifyCosignSignature } from '../../../modules/platform-updates/poller/verify.js';
import { releaseTagFor } from './release-tag.js';
import type { SelfUpgradeOps } from '../deps.js';
import { runSelfUpgrade } from './upgrade.js';
import type { AssetKind, SelfUpgradeDeps } from './types.js';
import type { ReleaseSource } from '@insula/api-contracts';
import { createReleaseSourceClient, isGithubHostUrl, MANIFEST_ASSET, SIGNATURE_ASSET, type ReleaseSourceClient } from '../../../modules/release-source/client.js';
import {
  describeReleaseSource,
  hostReleaseSource,
  RELEASE_SOURCE_CONFIGMAP,
  type HostConfigMapRead,
} from '../../../modules/release-source/resolve.js';
import { trustSystemCertificates } from '../../../modules/release-source/system-ca.js';

const DEFAULT_BIN = '/usr/local/bin/insula';
const DEFAULT_PUBKEY = '/etc/platform/cosign.pub';
// The binary was renamed platform-ops→insula (ADR-055). Accept EITHER name as a
// valid self-upgrade target so a node mid-transition (old binary still at
// /usr/local/bin/platform-ops, or a PLATFORM_OPS_BIN pointing there) is never
// stranded. New installs are `insula`.
const BINARY_NAME_RE = /(^|[-/])(insula|platform-ops)$/;
// The binary download is large; give it a generous timeout + a hard size cap so
// a hostile/oversize asset can't exhaust memory.
const DOWNLOAD_TIMEOUT_MS = 180_000;
const MAX_BINARY_BYTES = 300 * 1024 * 1024; // 300 MiB
/** A signature or the release manifest — the poller's manifest cap. */
const MAX_SMALL_ASSET_BYTES = 1024 * 1024;

function archToken(): string {
  switch (process.arch) {
    case 'x64': return 'amd64';
    case 'arm64': return 'arm64';
    default: return process.arch; // unknown → download 404s → download-failed
  }
}

/** The version compiled into the binary. `buildVersion` is resolved by the
 * caller from the LITERAL `process.env.PLATFORM_OPS_VERSION` (esbuild --define
 * only substitutes that exact expression — reading it via an aliased `env`
 * binding would NOT be replaced, so it must be threaded in). Falls back to the
 * host's /etc/platform/VERSION, then 'unknown'. */
function currentVersion(buildVersion: string): string {
  const baked = buildVersion.trim();
  if (baked) return baked;
  try {
    const f = readFileSync('/etc/platform/VERSION', 'utf8').trim();
    if (f) return f;
  } catch { /* fall through */ }
  return 'unknown';
}

/** The GitHub-source download allowlist (an http source allows exactly its own host). */
export function isAllowedHost(rawUrl: string): boolean {
  return isGithubHostUrl(rawUrl);
}

/**
 * Read a ConfigMap in the `platform` namespace with the host's kubeconfig — the
 * same resolution order the host-config converger uses: the k3s admin
 * kubeconfig on control-plane nodes, else the least-privilege kubeconfig the
 * host-config-kubeconfig DaemonSet writes onto WORKER hosts (whose RBAC names
 * each ConfigMap it may read: k8s/base/host-config-reader/rbac.yaml).
 */
async function readPlatformConfigMap(env: NodeJS.ProcessEnv, name: string): Promise<HostConfigMapRead> {
  try {
    const { createK8sClients } = await import('../../../modules/k8s-provisioner/k8s-client.js');
    const { resolveHostConfigKubeconfig } = await import('../host-config/index.js');
    const kubeconfig = resolveHostConfigKubeconfig(env);
    const k8s = kubeconfig && existsSync(kubeconfig)
      ? createK8sClients(kubeconfig)
      : createK8sClients();
    const cm = (await k8s.core.readNamespacedConfigMap({
      name,
      namespace: 'platform',
    } as unknown as Parameters<typeof k8s.core.readNamespacedConfigMap>[0])) as { data?: Record<string, string> };
    return { found: true, data: cm.data ?? {} };
  } catch (err) {
    const e = err as { statusCode?: number; code?: number; message?: string } | null;
    const status = e?.statusCode ?? (typeof e?.code === 'number' ? e.code : null);
    return { found: false, status, error: e?.message };
  }
}

async function readRunningVersion(env: NodeJS.ProcessEnv): Promise<string | null> {
  // This used to hardcode /etc/rancher/k3s/k3s.yaml, which k3s AGENTS do not
  // have. The fallback then tried in-cluster config, which needs a projected
  // ServiceAccount token a host process has no mount for — so the read always
  // threw on a worker, readRunningVersion returned null, and self-upgrade
  // silently dropped to the `releases` path. That path only ever returns the
  // newest STABLE release, so a worker could never select a prerelease: host
  // state (firewall shape, sysctls, packages, migrations) diverged from the
  // control plane for the entire life of every RC.
  const r = await readPlatformConfigMap(env, 'platform-version');
  if (!r.found) return null; // cluster unreachable / no kubeconfig → no target (never a guess)
  const v = r.data['version']?.trim().replace(/^v/, '');
  return v ?? null;
}

/** The release source this host downloads from (see hostReleaseSource). */
async function readReleaseSource(env: NodeJS.ProcessEnv, log: (level: 'info' | 'warn', msg: string) => void): Promise<ReleaseSource> {
  return hostReleaseSource(await readPlatformConfigMap(env, RELEASE_SOURCE_CONFIGMAP), env, (msg) => log('warn', msg));
}

const ASSET_LABEL: Record<AssetKind, string> = {
  bin: 'the binary', sig: 'the signature', manifest: 'the release manifest', 'manifest-sig': 'the release manifest signature',
};

function assetName(arch: string, kind: AssetKind): string {
  if (kind === 'manifest') return MANIFEST_ASSET;
  if (kind === 'manifest-sig') return SIGNATURE_ASSET;
  return `insula-linux-${arch}${kind === 'sig' ? '.sig' : ''}`;
}

/**
 * Download one release asset of `version` from the configured source.
 *
 * The client follows redirects MANUALLY and re-checks the host on every hop
 * (Node's fetch would silently follow one off the allowlist): GitHub's download
 * URL 302s to a pre-signed CDN URL, which is allowed; an http source may only
 * serve from its own host. A GitHub token goes to the first GitHub hop only.
 *
 * The client takes the size cap per call: the binary gets MAX_BINARY_BYTES,
 * every other asset (signatures, the release manifest) MAX_SMALL_ASSET_BYTES.
 */
async function downloadAsset(
  client: ReleaseSourceClient,
  version: string,
  arch: string,
  kind: AssetKind,
  log: (level: 'info' | 'warn', msg: string) => void,
): Promise<Buffer | null> {
  // releaseTagFor, not the raw version: a DEV cluster's platform-version
  // ConfigMap carries build-deploy's `-<short-sha>` stamp, which is not a tag
  // and 404s. Comparison upstream still uses the full version.
  //
  // The `insula-linux-<arch>` asset (ADR-055). Every release from the
  // transition onward publishes it; older binaries that still fetch
  // `platform-ops-linux-<arch>` keep working because the transition release
  // publishes BOTH names.
  let url: string;
  try {
    url = client.assetUrl(`v${releaseTagFor(version)}`, assetName(arch, kind));
  } catch (err) {
    log('warn', err instanceof Error ? err.message : String(err));
    return null;
  }
  const maxBytes = kind === 'bin' ? MAX_BINARY_BYTES : MAX_SMALL_ASSET_BYTES;
  return client.fetchAsset(url, { maxBytes, timeoutMs: DOWNLOAD_TIMEOUT_MS },
    (reason) => log('warn', `download of ${ASSET_LABEL[kind]} failed: ${reason}`));
}

function readPublicKey(env: NodeJS.ProcessEnv): string | null {
  // Single, read-purpose env (NOT PLATFORM_OPS_COSIGN_PUB_DST, which is the
  // bootstrap WRITE-destination — conflating them would let a stray write-path
  // override silently redirect the trust anchor).
  const path = (env.PLATFORM_OPS_COSIGN_PUB ?? DEFAULT_PUBKEY).trim();
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Resolve the binary to replace: explicit override → the running SEA binary →
 * the conventional install path. An override must be an absolute path named
 * `insula` or `platform-ops` (ADR-055 transition) so a hostile PLATFORM_OPS_BIN
 * can't redirect the (verified) write over an unrelated root binary like /bin/sh.
 * Never returns `node` (a `node dist/...` dev run would otherwise clobber the
 * interpreter). */
function resolveTargetBinary(env: NodeJS.ProcessEnv): string {
  const override = env.PLATFORM_OPS_BIN?.trim();
  if (override) {
    if (override.startsWith('/') && BINARY_NAME_RE.test(basename(override))) return override;
    process.stderr.write(`[warn] ignoring unsafe PLATFORM_OPS_BIN='${override}' — using ${DEFAULT_BIN}\n`);
    return DEFAULT_BIN;
  }
  const exec = process.execPath;
  if (exec && BINARY_NAME_RE.test(basename(exec))) return exec;
  return DEFAULT_BIN;
}

async function atomicReplace(env: NodeJS.ProcessEnv, binary: Buffer): Promise<boolean> {
  const target = resolveTargetBinary(env);
  const dir = dirname(target);
  const tmp = join(dir, `.platform-ops.new.${process.pid}`);
  try {
    // Same-dir temp so the rename is atomic (same filesystem). 0o755 = executable.
    writeFileSync(tmp, binary, { mode: 0o755 });
    // fsync the staged file so a crash can't leave a torn binary.
    const fd = openSync(tmp, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    // Rename over the live binary — the running process keeps its old inode.
    renameSync(tmp, target);
    return true;
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    return false;
  }
}

export function realSelfUpgradeDeps(env: NodeJS.ProcessEnv, buildVersion: string): SelfUpgradeDeps {
  const log = (level: 'info' | 'warn', msg: string) => process.stderr.write(`[${level}] ${msg}\n`);
  // Resolved once per run, on first download: a run that finds nothing to do
  // never reads the ConfigMap.
  let client: Promise<ReleaseSourceClient> | null = null;
  const clientFor = (): Promise<ReleaseSourceClient> => {
    client ??= readReleaseSource(env, log).then((source) => {
      if (source.driver === 'http') {
        // A mirror may sit behind a private CA the operator installed on this host.
        trustSystemCertificates();
      }
      log('info', `release source: ${describeReleaseSource(source)}`);
      return createReleaseSourceClient(source, { githubToken: env.GITHUB_TOKEN, userAgent: 'insula-platform-ops' });
    });
    return client;
  };
  return {
    currentVersion: () => currentVersion(buildVersion),
    arch: archToken,
    readRunningVersion: () => readRunningVersion(env),
    downloadAsset: async (version, arch, kind) => downloadAsset(await clientFor(), version, arch, kind, log),
    readPublicKey: () => readPublicKey(env),
    verify: (binary, sigB64, pubPem) => verifyCosignSignature(binary, sigB64, pubPem),
    atomicReplace: (binary) => atomicReplace(env, binary),
    log,
  };
}

export function realSelfUpgradeOps(env: NodeJS.ProcessEnv, buildVersion: string): SelfUpgradeOps {
  return { run: (opts) => runSelfUpgrade(opts, realSelfUpgradeDeps(env, buildVersion)) };
}
