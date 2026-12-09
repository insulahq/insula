/**
 * `insula platform-source …` — where the cluster's Flux applies the platform's
 * manifests from: a git tag, or the release's signed OCI artifact (R49).
 *
 *   platform-source status
 *   platform-source use-oci [--registry-ca <pem>] [--timeout <s>]
 *   platform-source use-git [--timeout <s>]
 *
 * Runs on a server, with the cluster's admin kubeconfig (platform-api may not
 * change a Kustomization's source). The host-migration that switches existing
 * clusters, and bootstrap on a fresh one, call `use-oci`.
 */
import { existsSync, readFileSync } from 'node:fs';
import type { Deps } from '../deps.js';
import { uiOf } from '../ui.js';
import { condition, PLATFORM_KUSTOMIZATION, realFluxIo, type FluxIo, type FluxObjectState } from './flux-io.js';
import { useGit, useOci, type SwitchDeps, type SwitchResult } from './switch.js';

export const PLATFORM_SOURCE_HELP = `Usage: insula platform-source <status|use-oci|use-git> [options]

Where Flux applies the platform's manifests from. Run it on a server.

  status              The platform Kustomization's source, and both sources' state
  use-oci             Apply the release's signed OCI artifact instead of a git tag:
                      Flux verifies it against the platform's key before applying,
                      and a pinned release is fetched by its signed digest. Safe to
                      repeat; on a DEV (branch) cluster it changes nothing.
  use-git             Go back to the git tag (needed before rolling back to a
                      release from before the switch)

  --registry-ca <pem> A private CA the manifests registry is signed by (use-oci)
  --timeout <s>       How long each step may take (default 600)
  --kubeconfig <path> Default: KUBECONFIG, else /etc/rancher/k3s/k3s.yaml
  --key <path>        The platform's signing key (default /etc/platform/cosign.pub)`;

const DEFAULT_KUBECONFIG = '/etc/rancher/k3s/k3s.yaml';
const DEFAULT_KEY = '/etc/platform/cosign.pub';
const DEFAULT_TIMEOUT_S = 600;
const MAX_TIMEOUT_S = 3600;

export interface PlatformSourceArgs {
  readonly sub: 'status' | 'use-oci' | 'use-git';
  readonly kubeconfig: string;
  readonly keyPath: string;
  readonly registryCaPath: string | null;
  readonly timeoutS: number;
}

export function parsePlatformSourceArgs(argv: readonly string[], env: NodeJS.ProcessEnv): PlatformSourceArgs | { readonly error: string } {
  const [sub, ...rest] = argv;
  if (sub !== 'status' && sub !== 'use-oci' && sub !== 'use-git') return { error: `unknown platform-source command: ${sub ?? '<none>'}` };
  let kubeconfig = env.KUBECONFIG?.trim() || DEFAULT_KUBECONFIG;
  let keyPath = env.PLATFORM_OPS_COSIGN_PUB?.trim() || DEFAULT_KEY;
  let registryCaPath: string | null = null;
  let timeoutS = DEFAULT_TIMEOUT_S;
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    const value = rest[i + 1];
    i += 1;
    if (value === undefined || value.startsWith('--')) return { error: `${flag} needs a value` };
    switch (flag) {
      case '--kubeconfig': kubeconfig = value; break;
      case '--key': keyPath = value; break;
      case '--registry-ca':
        if (sub !== 'use-oci') return { error: '--registry-ca is for use-oci' };
        registryCaPath = value;
        break;
      case '--timeout': {
        const n = Number(value);
        if (!Number.isInteger(n) || n < 10 || n > MAX_TIMEOUT_S) return { error: `--timeout takes whole seconds from 10 to ${MAX_TIMEOUT_S}` };
        timeoutS = n;
        break;
      }
      default: return { error: `unknown option: ${flag}` };
    }
  }
  return { sub, kubeconfig, keyPath, registryCaPath, timeoutS };
}

export interface PlatformSourceRuntime {
  readonly io: FluxIo;
  readonly readPins: SwitchDeps['readPins'];
}

/** Build the kube-API seam and the release-pins reader for `kubeconfig`. */
export async function realPlatformSourceRuntime(kubeconfig: string, publicKeyPem: string, env: NodeJS.ProcessEnv, warn: (m: string) => void): Promise<PlatformSourceRuntime> {
  const { createK8sClients } = await import('../../../modules/k8s-provisioner/k8s-client.js');
  const { hostReleaseSource, RELEASE_SOURCE_CONFIGMAP, RELEASE_SOURCE_NAMESPACE } = await import('../../../modules/release-source/resolve.js');
  const { createReleaseSourceClient } = await import('../../../modules/release-source/client.js');
  const { trustSystemCertificates } = await import('../../../modules/release-source/system-ca.js');
  const { fetchSignedReleasePins } = await import('../../../modules/release-source/signed-manifest.js');
  const k8s = createK8sClients(kubeconfig);
  return {
    io: realFluxIo(k8s),
    readPins: async (version) => {
      let read: import('../../../modules/release-source/resolve.js').HostConfigMapRead;
      try {
        const cm = (await k8s.core.readNamespacedConfigMap({ name: RELEASE_SOURCE_CONFIGMAP, namespace: RELEASE_SOURCE_NAMESPACE } as never)) as { data?: Record<string, string> };
        read = { found: true, data: cm.data ?? {} };
      } catch (err) {
        const e = err as { statusCode?: number; code?: number; message?: string };
        read = { found: false, status: e.statusCode ?? (typeof e.code === 'number' ? e.code : null), error: e.message };
      }
      const source = hostReleaseSource(read, env, warn);
      if (source.driver === 'http') trustSystemCertificates();
      const client = createReleaseSourceClient(source, { githubToken: env.GITHUB_TOKEN?.trim() || undefined, userAgent: 'insula-platform-source' });
      return fetchSignedReleasePins(client, version, publicKeyPem);
    },
  };
}

function describe(kind: string, s: FluxObjectState | null): string {
  if (!s) return `${kind}: absent`;
  const ready = condition(s, 'Ready');
  const verified = condition(s, 'SourceVerified');
  const parts = [
    `ref ${JSON.stringify(s.spec['ref'] ?? s.spec['sourceRef'] ?? {})}`,
    s.spec['suspend'] === true ? 'SUSPENDED' : null,
    `Ready=${ready?.status ?? '?'}`,
    verified ? `Verified=${verified.status}` : null,
    s.artifactRevision ? `revision ${s.artifactRevision}` : null,
    s.lastAppliedRevision ? `applied ${s.lastAppliedRevision}` : null,
  ].filter(Boolean);
  return `${kind}: ${parts.join(', ')}`;
}

async function status(io: FluxIo, out: (s: string) => void): Promise<number> {
  const ks = await io.read('Kustomization', PLATFORM_KUSTOMIZATION);
  if (!ks) {
    out(`no ${PLATFORM_KUSTOMIZATION} Kustomization in flux-system`);
    return 1;
  }
  const ref = ks.spec['sourceRef'] as { kind?: string; name?: string } | undefined;
  out(`the platform applies from ${ref?.kind ?? 'GitRepository'}/${ref?.name ?? '?'}`);
  out(`  ${describe('Kustomization', ks)}`);
  if (ref?.name) {
    out(`  ${describe('GitRepository', await io.read('GitRepository', ref.name))}`);
    out(`  ${describe('OCIRepository', await io.read('OCIRepository', ref.name))}`);
  }
  return 0;
}

export async function platformSourceCommand(
  argv: readonly string[],
  deps: Deps,
  runtime: (args: PlatformSourceArgs, publicKeyPem: string) => Promise<PlatformSourceRuntime> = (args, pem) =>
    realPlatformSourceRuntime(args.kubeconfig, pem, deps.env, (m) => uiOf(deps).warn(m)),
): Promise<number> {
  if (argv.length === 0 || ['help', '--help', '-h'].includes(argv[0] ?? '') || argv.includes('--help')) {
    deps.out(PLATFORM_SOURCE_HELP);
    return argv.length === 0 ? 2 : 0;
  }
  const ui = uiOf(deps);
  const args = parsePlatformSourceArgs(argv, deps.env);
  if ('error' in args) {
    ui.fail(args.error);
    deps.out(PLATFORM_SOURCE_HELP);
    return 2;
  }
  if (!existsSync(args.kubeconfig)) {
    ui.fail(`${args.kubeconfig} not found — run this on a server, or pass --kubeconfig`);
    return 1;
  }
  let publicKeyPem = '';
  let registryCaPem: string | null = null;
  try {
    if (args.sub !== 'status') publicKeyPem = readFileSync(args.keyPath, 'utf8');
    if (args.registryCaPath) registryCaPem = readFileSync(args.registryCaPath, 'utf8');
  } catch (err) {
    ui.fail(`could not read a key or CA file: ${(err as Error).message}`);
    return 1;
  }
  const rt = await runtime(args, publicKeyPem);
  if (args.sub === 'status') return status(rt.io, deps.out);

  ui.step(args.sub === 'use-oci' ? 'switching the platform to the signed manifests artifact' : 'switching the platform back to its git source');
  const switchDeps: SwitchDeps = {
    io: rt.io,
    readPins: rt.readPins,
    publicKeyPem,
    registryCaPem,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log: (line) => ui.detail(line),
  };
  const opts = { sourceTimeoutMs: args.timeoutS * 1000, applyTimeoutMs: args.timeoutS * 1000 };
  let r: SwitchResult;
  try {
    r = args.sub === 'use-oci' ? await useOci(switchDeps, opts) : await useGit(switchDeps, opts);
  } catch (err) {
    ui.fail(`the kube-API refused or failed: ${(err as Error).message.split('\n')[0]}`);
    return 1;
  }
  if (r.outcome === 'failed') {
    ui.fail(r.detail);
    return 1;
  }
  ui.ok(r.outcome === 'unchanged' ? `nothing to do: ${r.detail}` : r.detail);
  return 0;
}
