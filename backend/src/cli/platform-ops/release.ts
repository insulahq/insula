/**
 * `insula release …` — release-source helpers (roadmap R49).
 *
 *   release mirror --to <dir> [--from <owner/repo|https://…>] [--keep N]
 *                  [--prereleases] [--prune] [--key <cosign.pub>]
 */
import { readFileSync } from 'node:fs';
import { DEFAULT_RELEASE_SOURCE, releaseSourceSchema, type ReleaseSource } from '@insula/api-contracts';
import type { Deps } from './deps.js';
import { uiOf } from './ui.js';
import { createReleaseSourceClient, type ReleaseSourceClient } from '../../modules/release-source/client.js';
import { describeReleaseSource, environmentReleaseSource } from '../../modules/release-source/resolve.js';
import { trustSystemCertificates } from '../../modules/release-source/system-ca.js';
import { mirrorReleases, MirrorError, type MirrorOptions } from './release-mirror.js';

export const RELEASE_HELP = `Usage: insula release mirror --to <dir> [options]

Fill a release-mirror folder that an https:// release source can serve
(Platform Settings → Updates, or bootstrap --release-source). Each release is
checked against the signing key before it is written; run it again to pick up
new releases (for example from a timer).

  --to <dir>          The mirror folder (created if missing). Serve it over https.
  --from <source>     owner/repo on GitHub, or the https:// root of another
                      mirror (default: PLATFORM_OPS_REPO, else insulahq/insula)
  --keep <N>          Hold the newest N releases (default 5, max 100)
  --prereleases       Include release candidates (for a staging cluster)
  --prune             Remove mirrored releases no longer among the newest N
  --key <path>        The signing key to verify with
                      (default: /etc/platform/cosign.pub, as on a cluster node)

GITHUB_TOKEN, when set, raises GitHub's rate limit; it is never sent elsewhere.`;

const DEFAULT_KEEP = 5;
const MAX_KEEP = 100;
const DEFAULT_KEY = '/etc/platform/cosign.pub';

export interface ParsedMirrorArgs {
  readonly to: string;
  readonly from: ReleaseSource;
  readonly keep: number;
  readonly prereleases: boolean;
  readonly prune: boolean;
  readonly keyPath: string;
}

/** Parse `release mirror` flags. Returns the reason on a usage error. */
export function parseMirrorArgs(argv: readonly string[], env: NodeJS.ProcessEnv): ParsedMirrorArgs | { readonly error: string } {
  let to: string | null = null;
  let fromRaw: string | null = null;
  let keep = DEFAULT_KEEP;
  let prereleases = false;
  let prune = false;
  let keyPath = DEFAULT_KEY;
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = (): string | null => {
      const v = argv[i + 1];
      i += 1;
      return v === undefined || v.startsWith('--') ? null : v;
    };
    switch (flag) {
      case '--to': to = value(); if (!to) return { error: '--to needs a folder' }; break;
      case '--from': fromRaw = value(); if (!fromRaw) return { error: '--from needs owner/repo or an https:// URL' }; break;
      case '--key': { const k = value(); if (!k) return { error: '--key needs a path' }; keyPath = k; break; }
      case '--keep': {
        const n = Number(value());
        if (!Number.isInteger(n) || n < 1 || n > MAX_KEEP) return { error: `--keep takes a whole number from 1 to ${MAX_KEEP}` };
        keep = n;
        break;
      }
      case '--prereleases': prereleases = true; break;
      case '--prune': prune = true; break;
      default: return { error: `unknown option: ${flag}` };
    }
  }
  if (!to) return { error: '--to <dir> is required' };
  let from: ReleaseSource;
  if (fromRaw === null) {
    from = environmentReleaseSource(env, ['PLATFORM_OPS_REPO']) ?? DEFAULT_RELEASE_SOURCE;
  } else {
    const parsed = releaseSourceSchema.safeParse(
      fromRaw.includes(':') ? { driver: 'http', base: fromRaw } : { driver: 'github', repo: fromRaw },
    );
    if (!parsed.success) return { error: `--from: ${parsed.error.issues[0]?.message ?? 'not a release source'}` };
    from = parsed.data;
  }
  return { to, from, keep, prereleases, prune, keyPath };
}

export interface ReleaseCommandIo {
  readonly readKey: (path: string) => string;
  readonly client: (source: ReleaseSource, env: NodeJS.ProcessEnv) => ReleaseSourceClient;
}

export const realReleaseCommandIo: ReleaseCommandIo = {
  readKey: (path) => readFileSync(path, 'utf8'),
  client: (source, env) => {
    if (source.driver === 'http') trustSystemCertificates();
    return createReleaseSourceClient(source, { githubToken: env.GITHUB_TOKEN?.trim() || undefined, userAgent: 'insula-release-mirror' });
  },
};

export async function releaseCommand(argv: readonly string[], deps: Deps, io: ReleaseCommandIo = realReleaseCommandIo): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h' || rest.includes('--help')) {
    deps.out(RELEASE_HELP);
    return sub === undefined ? 2 : 0;
  }
  if (sub !== 'mirror') {
    deps.err(`unknown release command: ${sub}`);
    deps.out(RELEASE_HELP);
    return 2;
  }
  const ui = uiOf(deps);
  const args = parseMirrorArgs(rest, deps.env);
  if ('error' in args) {
    ui.fail(args.error);
    deps.out(RELEASE_HELP);
    return 2;
  }
  let publicKeyPem: string;
  try {
    publicKeyPem = io.readKey(args.keyPath);
  } catch (err) {
    ui.fail(`the signing key ${args.keyPath} could not be read (${(err as Error).message}) — pass --key <path to cosign.pub>`);
    return 1;
  }

  const opts: MirrorOptions = { to: args.to, keep: args.keep, prereleases: args.prereleases, prune: args.prune, publicKeyPem };
  ui.step(`mirroring ${describeReleaseSource(args.from)} into ${args.to}`);
  try {
    const r = await mirrorReleases(opts, { client: io.client(args.from, deps.env), log: (line) => ui.detail(line) });
    for (const f of r.failed) ui.fail(`${f.tag}: ${f.reason}`);
    if (r.pruned.length > 0) ui.detail(`pruned: ${r.pruned.join(', ')}`);
    const headline = `${r.mirrored.length} new, ${r.alreadyPresent.length} already present, ${r.failed.length} failed — index.json lists ${r.indexed}`;
    if (r.failed.length > 0) {
      ui.fail(headline);
      return 1;
    }
    ui.ok(headline);
    return 0;
  } catch (err) {
    if (!(err instanceof MirrorError)) throw err;
    ui.fail(err.message);
    return 1;
  }
}
