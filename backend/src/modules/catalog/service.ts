/**
 * Unified catalog service.
 *
 * Manages catalog repositories and entries (applications, runtimes, databases, services).
 * Replaces the old application-repos and workload-repos modules.
 */

import type { CatalogSyncResult } from '@insula/api-contracts';
import { eq, and, ilike, sql, desc, asc, lt, gt, or, isNull, notInArray } from 'drizzle-orm';
import { likePattern } from '../../shared/like-pattern.js';
import { webLinkOrNull } from '../../shared/web-link.js';
import { catalogRepositories, catalogEntries, catalogEntryVersions, platformSettings } from '../../db/schema.js';
import { ApiError } from '../../shared/errors.js';
import type { InternalAccessPolicy } from '../../shared/ssrf-guard.js';
import { join } from 'node:path';
import {
  parseRepoUrl, buildCatalogFileUrl, fetchJson,
  downloadCatalogRepo, readLocalJson, fileExists, persistCatalogCache,
  type RepoSource,
} from '../../shared/github-catalog.js';
import { encodeCursor, decodeCursor } from '../../shared/pagination.js';
import type { Database } from '../../db/index.js';
import type { CreateCatalogRepoInput, UpdateCatalogRepoInput } from './schema.js';
import type { PaginationMeta } from '../../shared/response.js';

type VersionLockMode = NonNullable<typeof catalogEntries.$inferInsert['versionLockMode']>;

/** A manifest is outside data: an unknown or missing mode means 'advisory'. */
export function normaliseVersionLockMode(value: unknown): VersionLockMode {
  return value === 'strict' || value === 'open' ? value : 'advisory';
}

// ─── Constants ──────────────────────────────────────────────────────────────

export const DEFAULT_CATALOG_URL = 'https://github.com/insulahq/application-catalog';
const VALID_ENTRY_NAME = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

/**
 * Regex that every `local_path` value in a manifest's `volumes` array must
 * satisfy. Accepted values:
 *   "."              → mount the PVC root with no subPath
 *   "content"        → single lowercase segment, alphanumeric + _ / -, max 64 chars
 *
 * Rejected examples: "" · "applications/wordpress/content" · "/data" · ".."
 */
const VALID_LOCAL_PATH = /^(\.|[a-z][a-z0-9_-]{0,63})$/;

// ─── Types ──────────────────────────────────────────────────────────────────

interface CatalogJson {
  readonly entries: readonly string[];
}

interface SupportedVersion {
  readonly version: string;
  readonly components: readonly { name: string; image: string }[];
  readonly upgradeFrom?: readonly string[];
  readonly eolDate?: string;
  readonly breakingChanges?: string;
  readonly envChanges?: readonly { key: string; action: string; oldKey?: string; default?: unknown }[];
  readonly migrationNotes?: string;
  readonly minResources?: { cpu?: string; memory?: string; storage?: string };
  readonly isDefault?: boolean;
  // Version-specific volume overrides — REPLACES the entry's top-level volumes when present.
  readonly volumes?: readonly { local_path: string; container_path: string; description?: string }[];
  // Version-specific env var overrides — fixed env vars are MERGED with entry-level fixed (version wins on conflict).
  readonly env_vars?: { fixed?: Record<string, string>; configurable?: readonly string[] };
}

interface EntryManifest {
  readonly name: string;
  readonly code: string;
  readonly type?: 'application' | 'runtime' | 'database' | 'service';
  readonly version?: string;
  readonly description?: string;
  readonly category?: string;
  readonly min_plan?: string;
  readonly tenancy?: string[];
  readonly components?: readonly Record<string, unknown>[];
  readonly networking?: Record<string, unknown>;
  readonly volumes?: readonly Record<string, unknown>[];
  readonly resources?: Record<string, unknown>;
  readonly health_check?: Record<string, unknown>;
  readonly parameters?: readonly Record<string, unknown>[];
  readonly tags?: readonly string[];
  readonly url?: string;
  readonly documentation?: string;
  readonly runtime?: string;
  readonly web_server?: string;
  /**
   * Multi-host capability block. Its PRESENCE is what makes an entry eligible
   * for multi-host serving — never inferred from `web_server`, because an
   * image without the include directory would then advertise a mode it cannot
   * honour. Stored verbatim; the platform reads `server` to pick a renderer
   * and the rest to know where to mount and how to validate/reload.
   */
  readonly multihost?: {
    server: string;
    web_root: string;
    sites_root: string;
    config_dir: string;
    validate: string[];
    reload: string[];
  };
  readonly image?: string;
  readonly has_dockerfile?: boolean;
  readonly deployment_strategy?: string;
  readonly services?: Record<string, unknown>;
  readonly provides?: Record<string, unknown>;
  readonly env_vars?: Record<string, unknown>;
  /**
   * Upgrade policy. See migration 0095 + manifest.schema.json. Drives both
   * the runtime guard and the auto-upgrade cron. Defaults to 'advisory'
   * when absent so new manifests fail-safe until classified.
   */
  readonly versionLockMode?: string;
  readonly supportedVersions?: readonly SupportedVersion[];
  /**
   * Optional runtime-firewall declaration. When present, the catalog deploy
   * gate (modules/deployments/service.ts) refuses to schedule the workload
   * unless the operator has flipped `system_settings.allow_host_ports_*`
   * for the target node role. When approved, the host nft sets
   * `tenant_ports_{tcp,udp}` are populated by the firewall-reconciler
   * DaemonSet on the node hosting the pod.
   *
   * UDP supports nft-style ranges as strings (e.g. `"16384-32768"`) so
   * TURN/RTP relay pools fit into a single declaration. TCP is plain ints.
   *
   * Persisted into `catalog_entries.networking.firewall` at sync time so
   * existing consumers that already deserialize `networking` keep working
   * without a schema migration.
   */
  readonly firewall?: { tcp?: readonly number[]; udp?: readonly (number | string)[] };
}

interface ListCatalogEntriesParams {
  readonly limit: number;
  readonly cursor?: string;
  readonly sort: { field: string; direction: 'asc' | 'desc' };
  readonly type?: string;
  readonly category?: string;
  readonly search?: string;
  /**
   * When false/omitted, entries flagged `disabled` (migration 0078) and
   * entries their repository no longer lists (migration 0173) are excluded —
   * the tenant view. Admin callers pass true so they can see both.
   */
  readonly includeDisabled?: boolean;
}

// ─── Error Helpers ──────────────────────────────────────────────────────────

const repoNotFound = (id: string) =>
  new ApiError('CATALOG_REPO_NOT_FOUND', `Catalog repository '${id}' not found`, 404, { repo_id: id });

const entryNotFound = (id: string) =>
  new ApiError('CATALOG_ENTRY_NOT_FOUND', `Catalog entry '${id}' not found`, 404, { entry_id: id });

// ─── JSON Field Parser ──────────────────────────────────────────────────────

function parseJsonField(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}

function normalizeEntryRow(row: typeof catalogEntries.$inferSelect) {
  return {
    ...row,
    // Links a repository supplied; rows stored before sync checked them too.
    url: webLinkOrNull(row.url),
    documentation: webLinkOrNull(row.documentation),
    tags: parseJsonField(row.tags),
    components: parseJsonField(row.components),
    networking: parseJsonField(row.networking),
    volumes: parseJsonField(row.volumes),
    resources: parseJsonField(row.resources),
    healthCheck: parseJsonField(row.healthCheck),
    parameters: parseJsonField(row.parameters),
    tenancy: parseJsonField(row.tenancy),
    services: parseJsonField(row.services),
    provides: parseJsonField(row.provides),
    envVars: parseJsonField(row.envVars),
  };
}

// ─── Volume local_path Validator ────────────────────────────────────────────

/**
 * Validate all `local_path` values in a manifest's volumes array.
 *
 * Returns null when all are valid; otherwise a short error string describing
 * the first failure.  Exported so tests can call it directly.
 */
export function validateLocalPaths(
  volumes: ReadonlyArray<{ local_path?: string | null; container_path?: string }>,
): string | null {
  let dotCount = 0;
  for (const v of volumes) {
    const lp = v.local_path;
    if (lp === undefined || lp === null) {
      return `volume with container_path "${v.container_path ?? '?'}" is missing local_path — all volumes must declare local_path explicitly`;
    }
    if (!VALID_LOCAL_PATH.test(lp)) {
      return `invalid local_path '${lp}' — must be "." or a single lowercase segment (^[a-z][a-z0-9_-]{0,63}$)`;
    }
    if (lp === '.') dotCount++;
  }
  if (dotCount > 1) {
    return 'more than one volume declares local_path "." — at most one PVC-root mount is allowed per manifest';
  }
  return null;
}

// ─── Version Helpers ────────────────────────────────────────────────────────

function resolveDefaultVersion(versions: readonly SupportedVersion[]): string | null {
  if (versions.length === 0) return null;
  const defaultEntry = versions.find(v => v.isDefault);
  return defaultEntry?.version ?? versions[versions.length - 1].version;
}

/**
 * Validate the ingress-port invariants for a catalog manifest at sync time.
 *
 * Rules (matches the platform's Ingress reconciler expectations):
 *   - `type: database` and `type: service` MUST NOT declare any ingress port.
 *     DBs and internal caches only serve pod-to-pod traffic; exposing them
 *     via the tenant's Ingress would be a security mistake.
 *   - App/runtime/static entries may declare exactly ONE component with
 *     `ingress: true` ports. Multi-component exposure (e.g. Nextcloud +
 *     Collabora each wanting their own hostname) is not modelled yet.
 *   - That component may declare at most ONE ingress port.
 *
 * Returns null when the manifest is valid; otherwise a short error string.
 */
export function validateIngressRules(manifest: {
  readonly type?: string;
  readonly components?: readonly Record<string, unknown>[];
}): string | null {
  const type = manifest.type ?? 'application';
  const comps = (manifest.components ?? []) as ReadonlyArray<{
    name?: string;
    ports?: ReadonlyArray<{ port?: number; ingress?: boolean }>;
  }>;

  const ingressComps: Array<{ name: string; ingressPortCount: number }> = [];
  for (const c of comps) {
    const ports = c.ports ?? [];
    const ingressPorts = ports.filter(p => p.ingress === true);
    if (ingressPorts.length > 0) {
      ingressComps.push({ name: c.name ?? '?', ingressPortCount: ingressPorts.length });
    }
  }

  if ((type === 'database' || type === 'service') && ingressComps.length > 0) {
    return `type '${type}' must not declare ingress ports, but component(s) ${ingressComps.map(c => `"${c.name}"`).join(', ')} do`;
  }
  if (ingressComps.length > 1) {
    return `expected at most one component with ingress: true, got ${ingressComps.length} (${ingressComps.map(c => `"${c.name}"`).join(', ')})`;
  }
  for (const c of ingressComps) {
    if (c.ingressPortCount > 1) {
      return `component "${c.name}" declares ${c.ingressPortCount} ingress ports, expected 1`;
    }
  }
  return null;
}

/**
 * Validate per-component `resourceShare` declarations (ADR-037).
 *
 * Rules:
 *   - All-or-nothing: every budget-bearing component (non-Job) declares
 *     `resourceShare`, or none do. Partial manifests are rejected so the
 *     runtime allocator can rely on the invariant.
 *   - `weight` is integer 1..1000 (avoids floats; values >1000 add no
 *     resolution and risk overflow under summation).
 *   - `sum(minCpu) ≤ resources.recommended.cpu` — the catalog author's
 *     claimed recommended budget must cover the minima they declare.
 *   - `sum(minMemory) ≤ resources.recommended.memory` — same for memory.
 *
 * Returns null when valid; otherwise a short error string.
 */
export function validateResourceShares(
  components: readonly Record<string, unknown>[],
  recommended: { cpu?: string; memory?: string } | undefined,
): string | null {
  const budgetComponents = components.filter((c) => {
    const type = (c as { type?: string }).type;
    const resources = (c as { resources?: { cpu?: string; memory?: string } }).resources;
    return type !== 'job' && !(resources?.cpu || resources?.memory);
  });

  if (budgetComponents.length === 0) return null;

  const declared = budgetComponents.filter(
    (c) => (c as { resourceShare?: unknown }).resourceShare !== undefined,
  );

  if (declared.length === 0) return null;
  if (declared.length !== budgetComponents.length) {
    const undeclared = budgetComponents
      .filter((c) => (c as { resourceShare?: unknown }).resourceShare === undefined)
      .map((c) => `"${(c as { name?: string }).name ?? '?'}"`);
    return `partial resourceShare: components ${undeclared.join(', ')} are missing resourceShare while siblings declare one — all-or-nothing required`;
  }

  for (const c of declared) {
    const share = (c as { resourceShare: { weight?: unknown; minCpu?: unknown; minMemory?: unknown } }).resourceShare;
    const name = (c as { name?: string }).name ?? '?';
    if (typeof share.weight !== 'number' || !Number.isInteger(share.weight) || share.weight < 1 || share.weight > 1000) {
      return `component "${name}" resourceShare.weight must be an integer in 1..1000, got ${JSON.stringify(share.weight)}`;
    }
    if (share.minCpu !== undefined && typeof share.minCpu !== 'string') {
      return `component "${name}" resourceShare.minCpu must be a string, got ${typeof share.minCpu}`;
    }
    if (share.minMemory !== undefined && typeof share.minMemory !== 'string') {
      return `component "${name}" resourceShare.minMemory must be a string, got ${typeof share.minMemory}`;
    }
  }

  // Sum of minima ≤ recommended budget — only check when recommended is
  // present (it's optional on the catalog manifest level).
  if (recommended?.cpu && recommended.cpu.length > 0) {
    const recCpuMilli = toCpuMilli(recommended.cpu);
    const sumMin = declared.reduce((acc, c) => {
      const minCpu = (c as { resourceShare: { minCpu?: string } }).resourceShare.minCpu;
      return acc + (minCpu ? toCpuMilli(minCpu) : 50);
    }, 0);
    if (sumMin > recCpuMilli) {
      return `sum of component minCpu (${sumMin}m) exceeds recommended.cpu (${recCpuMilli}m) — author must raise recommended or lower minima`;
    }
  }

  if (recommended?.memory && recommended.memory.length > 0) {
    const recMemMi = toMemMi(recommended.memory);
    const sumMin = declared.reduce((acc, c) => {
      const minMem = (c as { resourceShare: { minMemory?: string } }).resourceShare.minMemory;
      return acc + (minMem ? toMemMi(minMem) : 64);
    }, 0);
    if (sumMin > recMemMi) {
      return `sum of component minMemory (${sumMin}Mi) exceeds recommended.memory (${recMemMi}Mi) — author must raise recommended or lower minima`;
    }
  }

  return null;
}

function toCpuMilli(value: string): number {
  const trimmed = value.trim();
  if (trimmed.endsWith('m')) return Math.round(Number(trimmed.slice(0, -1)));
  return Math.round(Number(trimmed) * 1000);
}

function toMemMi(value: string): number {
  const trimmed = value.trim();
  if (trimmed.endsWith('Gi')) return Math.round(Number(trimmed.slice(0, -2)) * 1024);
  if (trimmed.endsWith('Mi')) return Math.round(Number(trimmed.slice(0, -2)));
  if (trimmed.endsWith('Ki')) return Math.round(Number(trimmed.slice(0, -2)) / 1024);
  return Math.round(Number(trimmed) / (1024 * 1024));
}

function resolveVersionStatus(eolDate: string | undefined): 'available' | 'deprecated' | 'eol' {
  if (!eolDate) return 'available';
  const eol = new Date(eolDate);
  if (isNaN(eol.getTime())) return 'available';
  const now = new Date();
  const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
  if (now.getTime() >= eol.getTime()) return 'eol';
  if (now.getTime() >= eol.getTime() - thirtyDaysMs) return 'deprecated';
  return 'available';
}

// ─── Repo CRUD ──────────────────────────────────────────────────────────────

export async function listCatalogRepos(db: Database) {
  const repos = await db.select().from(catalogRepositories);
  return repos.map(({ authToken: _token, ...rest }) => rest);
}

export async function getCatalogRepoById(db: Database, id: string) {
  const [repo] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, id));

  if (!repo) throw repoNotFound(id);

  const { authToken: _token, ...rest } = repo;
  return rest;
}

export async function createCatalogRepo(db: Database, input: CreateCatalogRepoInput) {
  const branch = input.branch ?? 'main';

  await validateRepoAccess(input.url, branch, input.auth_token, await catalogFetchPolicy(db));

  const id = crypto.randomUUID();

  await db.insert(catalogRepositories).values({
    id,
    name: input.name,
    url: input.url,
    branch,
    authToken: input.auth_token ?? null,
    // Daily sync is on for the Official Catalog; a repository someone adds is
    // trusted to change the catalog on its own only when they switch it on.
    autoSyncEnabled: input.auto_sync_enabled ?? isOfficialCatalogUrl(input.url),
    status: 'active',
  });

  // Trigger initial sync (fire-and-forget)
  syncCatalogRepo(db, id).catch(err => {
    console.error(`[catalog-sync] Initial sync failed for repo ${id}:`, err);
  });

  const [created] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, id));

  const { authToken: _token, ...rest } = created;
  return rest;
}

export async function updateCatalogRepo(db: Database, id: string, input: UpdateCatalogRepoInput) {
  const [existing] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, id));

  if (!existing) throw repoNotFound(id);

  const updateValues: Record<string, unknown> = {};
  if (input.name !== undefined) updateValues.name = input.name;
  if (input.url !== undefined) updateValues.url = input.url;
  if (input.branch !== undefined) updateValues.branch = input.branch;
  if (input.auth_token !== undefined) updateValues.authToken = input.auth_token;
  if (input.auto_sync_enabled !== undefined) updateValues.autoSyncEnabled = input.auto_sync_enabled;

  if (Object.keys(updateValues).length > 0) {
    await db.update(catalogRepositories).set(updateValues).where(eq(catalogRepositories.id, id));
  }

  const [updated] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, id));

  const { authToken: _token, ...rest } = updated;
  return rest;
}

export async function deleteCatalogRepo(db: Database, id: string) {
  const [repo] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, id));

  if (!repo) throw repoNotFound(id);

  // Delete version records for entries from this repo
  const entries = await db
    .select({ id: catalogEntries.id })
    .from(catalogEntries)
    .where(eq(catalogEntries.sourceRepoId, id));

  for (const entry of entries) {
    await db
      .delete(catalogEntryVersions)
      .where(eq(catalogEntryVersions.catalogEntryId, entry.id));
  }

  // Delete catalog entries from this repo
  await db.delete(catalogEntries).where(eq(catalogEntries.sourceRepoId, id));

  // Delete the repo itself
  await db.delete(catalogRepositories).where(eq(catalogRepositories.id, id));
}

export async function restoreDefaultRepo(db: Database) {
  // Delete all existing repos and their entries
  const allRepos = await db.select({ id: catalogRepositories.id }).from(catalogRepositories);
  for (const repo of allRepos) {
    await deleteCatalogRepo(db, repo.id);
  }

  // Create the default repo
  const id = crypto.randomUUID();

  await db.insert(catalogRepositories).values({
    id,
    name: 'Official Catalog',
    url: DEFAULT_CATALOG_URL,
    branch: 'main',
    authToken: null,
    autoSyncEnabled: true,
    status: 'active',
  });

  const [created] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, id));

  const { authToken: _token, ...rest } = created;
  return rest;
}

// ─── Repo Validation ────────────────────────────────────────────────────────

async function validateRepoAccess(url: string, branch: string, authToken: string | null | undefined, policy: InternalAccessPolicy): Promise<void> {
  const source = parseRepoUrl(url);
  const catalogUrl = buildCatalogFileUrl(source, branch, 'catalog.json');

  let catalogData: unknown;
  try {
    catalogData = await fetchJson<unknown>(catalogUrl, authToken, policy);
  } catch (error) {
    if (error instanceof ApiError && error.code === 'CATALOG_URL_REFUSED') throw error;
    const errorMessage = error instanceof Error ? error.message : String(error);
    throw new ApiError(
      'REPO_VALIDATION_FAILED',
      `Cannot access repository: ${errorMessage}. Verify the URL and auth token.`,
      400,
    );
  }

  const data = catalogData as Record<string, unknown>;
  if (!data || !Array.isArray(data.entries) || data.entries.length === 0) {
    throw new ApiError(
      'INVALID_CATALOG',
      'Repository catalog.json has no entries.',
      400,
    );
  }
}

// ─── Network policy for repository fetches ──────────────────────────────────

/** platform_settings key: may a repository URL reach the operator's private networks. */
export const CATALOG_ALLOW_PRIVATE_SETTING = 'catalog_repos_allow_private_hosts';
/**
 * The pod and service networks of k3s and of this platform's bootstrap
 * (dual-stack: fd42:42::/56, fd42:43::/112), refused even when the cluster's
 * own cannot be read.
 */
const DEFAULT_CLUSTER_CIDRS = ['10.42.0.0/16', '10.43.0.0/16', 'fd42:42::/56', 'fd42:43::/112'] as const;

/**
 * How long the cluster's networks are reused. Short: the read cannot tell a
 * cluster on the defaults from one whose ConfigMap could not be read
 * (resolveTenantNetworkCidrs falls back silently), and a cached fallback
 * would leave a cluster's own networks off the list.
 */
const CLUSTER_CIDRS_TTL_MS = 60_000;
let clusterCidrsCache: { readonly at: number; readonly cidrs: readonly string[] } | null = null;

/**
 * The cluster's own pod and service networks, both families, as the tenant
 * network policies read them (the platform-cluster-cidrs ConfigMap, then the
 * nodes' pod ranges). Never throws: off-cluster, or when the API cannot be
 * read, the defaults.
 */
export async function clusterNetworkCidrs(
  read: () => Promise<readonly (string | undefined)[]> = readClusterNetworkCidrs,
  now: number = Date.now(),
): Promise<readonly string[]> {
  if (clusterCidrsCache && now - clusterCidrsCache.at < CLUSTER_CIDRS_TTL_MS) return clusterCidrsCache.cidrs;
  let found: readonly (string | undefined)[] = [];
  try {
    found = await read();
  } catch {
    // Not in a cluster (local dev), or its API is unreachable: the defaults.
  }
  const cidrs = [...new Set([...DEFAULT_CLUSTER_CIDRS, ...found.filter((c): c is string => Boolean(c))])];
  clusterCidrsCache = { at: now, cidrs };
  return cidrs;
}

/** Forget the cached cluster networks (tests). */
export function resetClusterNetworkCidrs(): void {
  clusterCidrsCache = null;
}

async function readClusterNetworkCidrs(): Promise<readonly (string | undefined)[]> {
  const { createK8sClients } = await import('../k8s-provisioner/k8s-client.js');
  const { resolveTenantNetworkCidrs } = await import('../k8s-provisioner/tenant-network-policies.js');
  const { core } = createK8sClients(process.env.KUBECONFIG_PATH || undefined);
  const r = await resolveTenantNetworkCidrs(core);
  return [r.podV4, r.svcV4, r.podV6, r.svcV6, ...(r.extraV6Except ?? [])];
}

/**
 * What a repository fetch may reach. Default: public addresses only. With the
 * setting on, private ranges too — never loopback, cloud metadata, or the
 * cluster's own pod and service networks (clusterNetworkCidrs).
 */
export async function catalogFetchPolicy(db: Database): Promise<InternalAccessPolicy> {
  const [row] = await db.select({ value: platformSettings.value }).from(platformSettings)
    .where(eq(platformSettings.key, CATALOG_ALLOW_PRIVATE_SETTING));
  if (row?.value !== 'true') return {};
  return { allowPrivate: true, deniedCidrs: [...await clusterNetworkCidrs()] };
}

export async function getCatalogRepoSettings(db: Database): Promise<{ allowPrivateAddresses: boolean }> {
  return { allowPrivateAddresses: (await catalogFetchPolicy(db)).allowPrivate === true };
}

export async function setCatalogRepoSettings(db: Database, input: { allow_private_addresses: boolean }): Promise<{ allowPrivateAddresses: boolean }> {
  const value = input.allow_private_addresses ? 'true' : 'false';
  await db.insert(platformSettings).values({ key: CATALOG_ALLOW_PRIVATE_SETTING, value })
    .onConflictDoUpdate({ target: platformSettings.key, set: { value } });
  return getCatalogRepoSettings(db);
}

/** The Official Catalog, however its URL was typed. */
export function isOfficialCatalogUrl(url: string): boolean {
  return url.trim().toLowerCase().replace(/\/+$/, '').replace(/\.git$/, '') === DEFAULT_CATALOG_URL;
}

// ─── Sync ───────────────────────────────────────────────────────────────────

export async function syncCatalogRepo(db: Database, repoId: string): Promise<CatalogSyncResult> {
  const [repo] = await db
    .select()
    .from(catalogRepositories)
    .where(eq(catalogRepositories.id, repoId));

  if (!repo) throw repoNotFound(repoId);

  // Rows another sync of this repository writes after this moment are its
  // to judge: this one may have read an older catalog.json.
  const syncStartedAt = new Date();

  // Mark as syncing
  await db
    .update(catalogRepositories)
    .set({ status: 'syncing', lastError: null })
    .where(eq(catalogRepositories.id, repoId));

  try {
    const source = parseRepoUrl(repo.url);
    let localRoot: string;
    let usedTarball = false;

    // Strategy: download tarball for GitHub repos (1 request), fallback to per-file for HTTP
    if (source.type === 'github') {
      console.log(`[catalog-sync] Downloading tarball for ${source.owner}/${source.repo}@${repo.branch}`);
      const extracted = await downloadCatalogRepo(source, repo.branch, repo.authToken);
      localRoot = await persistCatalogCache(extracted, repoId);
      usedTarball = true;
      console.log(`[catalog-sync] Tarball extracted to ${localRoot}`);
    } else {
      // HTTP source: no tarball, fall back to per-file fetch. The fetched
      // files go to the same per-repository cache as a tarball, so a daily
      // sync replaces them instead of leaving a directory behind each time.
      localRoot = await persistCatalogCache(await syncViaPerFileFetch(source, repo.branch, repo.authToken, await catalogFetchPolicy(db)), repoId);
    }

    // Read catalog.json from local files
    const catalogRaw = await readLocalJson<CatalogJson>(join(localRoot, 'catalog.json'));
    const entryCodes: readonly string[] = catalogRaw.entries ?? [];
    const manifestErrors: string[] = [];
    let syncedCount = 0;
    let skippedCount = 0;
    // Every code the repository still lists, as a directory name and as the
    // manifest's own `code` (which names the stored row). A listed entry whose
    // manifest cannot be read hides its stored code, so its sync withdraws
    // nothing.
    const listedCodes = new Set<string>(entryCodes);
    let everyListedManifestRead = true;

    for (const code of entryCodes) {
      if (!VALID_ENTRY_NAME.test(code)) {
        manifestErrors.push(`Invalid entry code: "${code}"`);
        continue;
      }

      const manifestPath = join(localRoot, code, 'manifest.json');
      if (!(await fileExists(manifestPath))) {
        manifestErrors.push(`${code}: manifest.json not found`);
        everyListedManifestRead = false;
        continue;
      }

      let manifest: EntryManifest;
      try {
        manifest = await readLocalJson<EntryManifest>(manifestPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        manifestErrors.push(`${code}: Invalid JSON — ${msg}`);
        everyListedManifestRead = false;
        continue;
      }
      if (manifest.code) listedCodes.add(manifest.code);

      // Build the remote manifestUrl for display (even though we read locally)
      const manifestUrl = buildCatalogFileUrl(source, repo.branch, `${code}/manifest.json`);

      // Validate local_path values: every volume must have a local_path that
      // is either "." (PVC-root, no subPath) or a single lowercase segment.
      // Missing (undefined) local_path is also rejected — all manifests must
      // declare it explicitly after the Phase C rewrite.
      const manifestVolumes = (manifest.volumes ?? []) as Array<{ local_path?: string; container_path?: string }>;
      const localPathError = validateLocalPaths(manifestVolumes);
      if (localPathError) {
        console.warn(`[catalog-sync] entry ${code}: ${localPathError} — skipping entry`);
        manifestErrors.push(`${code}: ${localPathError}`);
        skippedCount++;
        continue;
      }

      // Validate per-component volume references: each entry in a component's
      // `volumes: [...]` must match a top-level volume's `local_path` exactly.
      // Typos here would silently produce empty mounts at install time, so we
      // fail loudly at sync instead.
      const topVolumeKeys = new Set(
        manifestVolumes
          .map(v => v.local_path ?? '')
          .filter(k => k !== ''),
      );
      let componentVolumeError: string | null = null;
      for (const c of (manifest.components ?? [])) {
        const cv = (c as { volumes?: string[]; name?: string }).volumes;
        const cname = (c as { name?: string }).name ?? '?';
        if (!Array.isArray(cv)) continue;
        for (const k of cv) {
          if (!topVolumeKeys.has(k)) {
            componentVolumeError = `component "${cname}" references unknown volume key "${k}" (top-level keys: ${[...topVolumeKeys].join(', ') || 'none'})`;
            break;
          }
        }
        if (componentVolumeError) break;
      }
      if (componentVolumeError) {
        manifestErrors.push(`${code}: ${componentVolumeError}`);
        continue;
      }

      // Validate resourceShare (ADR-037): all-or-nothing, weight ∈ [1,1000],
      // sum of per-component minCpu ≤ manifest's recommended CPU, same for
      // memory. We only check budget-bearing components (Job type is
      // excluded since Jobs declare their own hard-pinned resources).
      const resourceShareError = validateResourceShares(
        manifest.components ?? [],
        (manifest as { resources?: { recommended?: { cpu?: string; memory?: string } } }).resources?.recommended,
      );
      if (resourceShareError) {
        manifestErrors.push(`${code}: ${resourceShareError}`);
        skippedCount++;
        continue;
      }

      // Validate env_vars template tokens:
      //   {{SERVICE:<name>}} must reference a declared component.
      //   {{ENV:<name>}} must reference a declared env var (fixed / generated /
      //   configurable). Circular or missing references fail here instead of
      //   at deploy-time where the user sees "deployment failed".
      const declaredComponents = new Set(
        ((manifest.components ?? []) as Array<{ name?: string }>)
          .map(c => c.name).filter((n): n is string => !!n),
      );
      const envVarsManifest = (manifest as { env_vars?: { fixed?: Record<string, string>; generated?: string[]; configurable?: string[] } }).env_vars;
      const declaredEnvNames = new Set<string>([
        ...Object.keys(envVarsManifest?.fixed ?? {}),
        ...(envVarsManifest?.generated ?? []),
        ...(envVarsManifest?.configurable ?? []),
      ]);
      let envTplError: string | null = null;
      const SERVICE_TOKEN = /\{\{SERVICE:([^}]+)\}\}/g;
      const ENV_TOKEN = /\{\{ENV:([^}]+)\}\}/g;
      for (const [key, raw] of Object.entries(envVarsManifest?.fixed ?? {})) {
        if (typeof raw !== 'string') continue;
        for (const m of raw.matchAll(SERVICE_TOKEN)) {
          const comp = m[1].trim();
          if (!declaredComponents.has(comp)) {
            envTplError = `env_vars.fixed.${key}: {{SERVICE:${comp}}} references unknown component (known: ${[...declaredComponents].join(', ') || 'none'})`;
            break;
          }
        }
        if (envTplError) break;
        for (const m of raw.matchAll(ENV_TOKEN)) {
          const ref = m[1].trim();
          if (!declaredEnvNames.has(ref)) {
            envTplError = `env_vars.fixed.${key}: {{ENV:${ref}}} references unknown env var (declared: ${[...declaredEnvNames].join(', ') || 'none'})`;
            break;
          }
          if (ref === key) {
            envTplError = `env_vars.fixed.${key}: {{ENV:${ref}}} self-references`;
            break;
          }
        }
        if (envTplError) break;
      }
      if (envTplError) {
        manifestErrors.push(`${code}: ${envTplError}`);
        continue;
      }

      // Enforce the ingress invariant (exactly-one ingress component per app,
      // zero for database/service tiers). See validateIngressRules for the
      // full contract; the reconciler assumes this invariant holds.
      const ingressErr = validateIngressRules(manifest);
      if (ingressErr) {
        manifestErrors.push(`${code}: ${ingressErr}`);
        continue;
      }

      const entryCode = manifest.code ?? code;
      const [existing] = await db
        .select()
        .from(catalogEntries)
        .where(
          and(
            eq(catalogEntries.code, entryCode),
            eq(catalogEntries.sourceRepoId, repoId),
          ),
        );

      const latestVersion = manifest.version ?? null;
      const defaultVersion = manifest.supportedVersions
        ? resolveDefaultVersion(manifest.supportedVersions)
        : latestVersion;

      // Merge top-level `firewall` into the persisted `networking` blob.
      // We don't add a column for it — `networking` is jsonb with no
      // schema-level constraints so embedding the runtime-firewall
      // declaration there avoids a migration while still keeping the
      // value available to the catalog deploy gate at deploy time.
      const networkingMerged: Record<string, unknown> | null = (() => {
        const base = (manifest.networking ?? null) as Record<string, unknown> | null;
        if (!manifest.firewall) return base;
        return { ...(base ?? {}), firewall: manifest.firewall };
      })();

      const catalogValues = {
        name: manifest.name,
        type: (manifest.type ?? 'application') as 'application' | 'runtime' | 'database' | 'service',
        version: manifest.version ?? null,
        latestVersion,
        defaultVersion,
        description: manifest.description ?? null,
        // Rendered as links in both panels: only absolute http(s) URLs are kept.
        url: webLinkOrNull(manifest.url),
        documentation: webLinkOrNull(manifest.documentation),
        category: manifest.category ?? null,
        minPlan: manifest.min_plan ?? null,
        tenancy: (manifest.tenancy ?? null) as typeof catalogEntries.$inferInsert['tenancy'],
        components: (manifest.components ?? null) as typeof catalogEntries.$inferInsert['components'],
        networking: networkingMerged as typeof catalogEntries.$inferInsert['networking'],
        volumes: (manifest.volumes ?? null) as typeof catalogEntries.$inferInsert['volumes'],
        resources: (manifest.resources ?? null) as typeof catalogEntries.$inferInsert['resources'],
        healthCheck: (manifest.health_check ?? null) as typeof catalogEntries.$inferInsert['healthCheck'],
        parameters: (manifest.parameters ?? null) as typeof catalogEntries.$inferInsert['parameters'],
        tags: (manifest.tags as unknown as string[] | null) ?? null,
        runtime: manifest.runtime ?? null,
        webServer: manifest.web_server ?? null,
        multihost: (manifest.multihost ?? null) as typeof catalogEntries.$inferInsert['multihost'],
        image: manifest.image ?? null,
        hasDockerfile: manifest.has_dockerfile ? 1 : 0,
        deploymentStrategy: manifest.deployment_strategy ?? null,
        services: (manifest.services ?? null) as typeof catalogEntries.$inferInsert['services'],
        provides: (manifest.provides ?? null) as typeof catalogEntries.$inferInsert['provides'],
        envVars: (manifest.env_vars ?? null) as typeof catalogEntries.$inferInsert['envVars'],
        versionLockMode: normaliseVersionLockMode(manifest.versionLockMode),
        status: 'available' as const,
        // Listed again after a removal: back in the catalog.
        removedFromSourceAt: null,
        // Stamped here (an insert would take the database's clock) so it is on
        // the same clock as `syncStartedAt`, which the removal mark compares.
        updatedAt: new Date(),
        sourceRepoId: repoId,
        manifestUrl,
      };

      // Layer 1: validate upgradeFrom refs. Every version in any upgradeFrom
      // array must resolve to a real supportedVersions entry. A typo or
      // a stale reference would silently lock customers out of upgrades.
      if (manifest.supportedVersions && manifest.supportedVersions.length > 0) {
        const known = new Set(manifest.supportedVersions.map((sv) => sv.version));
        const badRefs: string[] = [];
        for (const sv of manifest.supportedVersions) {
          for (const ref of sv.upgradeFrom ?? []) {
            if (!known.has(ref)) {
              badRefs.push(`${sv.version}.upgradeFrom: "${ref}" is not a declared version`);
            }
          }
        }
        if (badRefs.length > 0) {
          manifestErrors.push(`${code}: ${badRefs.join('; ')}`);
          // Continue syncing the entry — the bad version row is rejected
          // below by skipping inserts for the affected sv rows. The entry
          // itself is usable for current installs, just not for those
          // upgrade paths.
        }
      }

      let catalogId: string;

      if (existing) {
        catalogId = existing.id;
        await db.update(catalogEntries).set(catalogValues).where(eq(catalogEntries.id, existing.id));
      } else {
        catalogId = crypto.randomUUID();
        await db.insert(catalogEntries).values({ id: catalogId, code: entryCode, ...catalogValues });
      }

      // Sync entry versions
      await db.delete(catalogEntryVersions).where(eq(catalogEntryVersions.catalogEntryId, catalogId));

      if (manifest.supportedVersions && manifest.supportedVersions.length > 0) {
        const knownVersions = new Set(manifest.supportedVersions.map((sv) => sv.version));
        for (const sv of manifest.supportedVersions) {
          // Drop any upgradeFrom refs that don't resolve. Surfaced above
          // in manifestErrors; here we sanitize so the version row still
          // gets inserted (the version is otherwise usable for fresh deploys).
          const safeUpgradeFrom = (sv.upgradeFrom ?? []).filter((r) => knownVersions.has(r));
          await db.insert(catalogEntryVersions).values({
            id: crypto.randomUUID(),
            catalogEntryId: catalogId,
            version: sv.version,
            isDefault: sv.isDefault ? 1 : 0,
            eolDate: sv.eolDate ?? null,
            components: sv.components ?? null,
            upgradeFrom: safeUpgradeFrom.length > 0 ? safeUpgradeFrom : null,
            breakingChanges: sv.breakingChanges ?? null,
            envChanges: sv.envChanges && sv.envChanges.length > 0 ? [...sv.envChanges] : null,
            migrationNotes: sv.migrationNotes ?? null,
            minResources: sv.minResources ?? null,
            volumes: sv.volumes && sv.volumes.length > 0 ? [...sv.volumes] : null,
            envVars: sv.env_vars
              ? {
                  fixed: sv.env_vars.fixed,
                  configurable: sv.env_vars.configurable ? [...sv.env_vars.configurable] : undefined,
                }
              : null,
            status: resolveVersionStatus(sv.eolDate),
          });
        }
      } else if (manifest.version) {
        await db.insert(catalogEntryVersions).values({
          id: crypto.randomUUID(),
          catalogEntryId: catalogId,
          version: manifest.version,
          isDefault: 1,
          eolDate: null, components: null, upgradeFrom: null,
          breakingChanges: null, envChanges: null, migrationNotes: null,
          minResources: null, volumes: null, envVars: null, status: 'available',
        });
      }

      syncedCount++;
    }

    const removed = everyListedManifestRead
      ? await markEntriesRemovedFromSource(db, repoId, [...listedCodes], syncStartedAt)
      : [];
    if (removed.length > 0) {
      console.log(`[catalog-sync] No longer listed by the repository, hidden from tenants: ${removed.join(', ')}`);
    }

    // Store the local cache path for icon serving
    await db
      .update(catalogRepositories)
      .set({
        status: 'active',
        lastSyncedAt: new Date(),
        lastError: manifestErrors.length > 0 ? `${manifestErrors.length} entry error(s)` : null,
        localCachePath: localRoot,
      })
      .where(eq(catalogRepositories.id, repoId));

    console.log(`[catalog-sync] Synced ${syncedCount}/${entryCodes.length} entries (skipped: ${skippedCount})${usedTarball ? ' (tarball)' : ' (per-file)'}`);

    return {
      synced: syncedCount,
      skipped: skippedCount,
      errors: manifestErrors,
      removed,
      message: (manifestErrors.length > 0
        ? `Synced ${syncedCount} entries with ${manifestErrors.length} error(s) (${skippedCount} skipped due to invalid local_path)`
        : `Synced ${syncedCount} entries successfully`)
        + (removed.length > 0 ? `; no longer listed, hidden from tenants: ${removed.join(', ')}` : ''),
    };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    await db
      .update(catalogRepositories)
      .set({ status: 'error', lastError: errorMessage.slice(0, 1000) })
      .where(eq(catalogRepositories.id, repoId));
    throw error;
  }
}

/**
 * Mark the repository's entries that its catalog.json no longer lists, and
 * return their codes. The rows stay: a deployment made from one keeps working
 * and can still be upgraded or redeployed from it. A marked entry is hidden from
 * tenants (listCatalogEntries) and refused for new deploys (createDeployment);
 * the sync's upsert clears the mark when the repository lists it again.
 *
 * A catalog.json that lists nothing is read as a broken source, not as a request
 * to withdraw every entry the repository ever had. A row written at or after
 * `syncStartedAt` is left alone: a concurrent sync that read a newer
 * catalog.json listed it, and this sync's older read must not hide it.
 */
export async function markEntriesRemovedFromSource(
  db: Database,
  repoId: string,
  listedCodes: readonly string[],
  syncStartedAt: Date,
): Promise<string[]> {
  if (listedCodes.length === 0) return [];
  const rows = await db
    .update(catalogEntries)
    .set({ removedFromSourceAt: new Date() })
    .where(and(
      eq(catalogEntries.sourceRepoId, repoId),
      notInArray(catalogEntries.code, [...listedCodes]),
      isNull(catalogEntries.removedFromSourceAt),
      lt(catalogEntries.updatedAt, syncStartedAt),
    ))
    .returning({ code: catalogEntries.code });
  return rows.map((r) => r.code).sort();
}

// ─── Per-File Fetch Fallback (HTTP sources) ──────────────────────────────────

async function syncViaPerFileFetch(
  source: RepoSource,
  branch: string,
  authToken: string | null | undefined,
  policy: InternalAccessPolicy,
): Promise<string> {
  const { mkdtemp, writeFile, mkdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');

  const tempDir = await mkdtemp(join(tmpdir(), 'catalog-http-'));
  try {
    const catalogUrl = buildCatalogFileUrl(source, branch, 'catalog.json');
    const catalogRaw = await fetchJson<CatalogJson>(catalogUrl, authToken, policy);

    await writeFile(join(tempDir, 'catalog.json'), JSON.stringify(catalogRaw));

    // A code names a directory here, so only a valid entry name is fetched; the
    // sync reports the others (`Invalid entry code`) from catalog.json.
    const codes = Array.isArray(catalogRaw.entries) ? catalogRaw.entries : [];
    for (const code of codes.filter((c): c is string => typeof c === 'string' && VALID_ENTRY_NAME.test(c))) {
      const manifestUrl = buildCatalogFileUrl(source, branch, `${code}/manifest.json`);
      try {
        const manifest = await fetchJson<Record<string, unknown>>(manifestUrl, authToken, policy);
        await mkdir(join(tempDir, code), { recursive: true });
        await writeFile(join(tempDir, code, 'manifest.json'), JSON.stringify(manifest));
      } catch {
        // Skip entries that fail
      }
    }

    return tempDir;
  } catch (err) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

// ─── Catalog Entry Queries ──────────────────────────────────────────────────

export async function listCatalogEntries(
  db: Database,
  params: ListCatalogEntriesParams,
): Promise<{ data: ReturnType<typeof normalizeEntryRow>[]; pagination: PaginationMeta }> {
  const { limit, cursor, sort, type, category, search, includeDisabled } = params;

  const conditions = [];

  // Hide admin-disabled entries from tenants (migration 0078), and entries
  // their repository no longer lists (migration 0173). Admin callers pass
  // includeDisabled=true so they can see both and act on them.
  if (!includeDisabled) {
    conditions.push(eq(catalogEntries.disabled, 0));
    conditions.push(isNull(catalogEntries.removedFromSourceAt));
  }

  if (type) {
    conditions.push(eq(catalogEntries.type, type as 'application' | 'runtime' | 'database' | 'service'));
  }
  if (category) {
    conditions.push(eq(catalogEntries.category, category));
  }
  if (search) {
    conditions.push(
      or(
        ilike(catalogEntries.name, likePattern(search)),
        sql`${catalogEntries.tags}::jsonb @> to_jsonb(${search}::text)`,
      ),
    );
  }

  if (cursor) {
    const decoded = decodeCursor(cursor);
    conditions.push(
      sort.direction === 'desc'
        ? lt(catalogEntries.createdAt, new Date(decoded.sort))
        : gt(catalogEntries.createdAt, new Date(decoded.sort)),
    );
  }

  const orderBy = sort.direction === 'desc' ? desc(catalogEntries.createdAt) : asc(catalogEntries.createdAt);
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const rows = await db
    .select()
    .from(catalogEntries)
    .where(where)
    .orderBy(orderBy)
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const data = rows.slice(0, limit).map(normalizeEntryRow);

  let nextCursor: string | null = null;
  if (hasMore && data.length > 0) {
    const last = rows[data.length - 1];
    nextCursor = encodeCursor({
      resource: 'catalog_entry',
      sort: last.createdAt.toISOString(),
      id: last.id,
    });
  }

  const [countResult] = await db
    .select({ count: sql<number>`count(*)` })
    .from(catalogEntries)
    .where(where);

  return {
    data,
    pagination: {
      cursor: nextCursor,
      has_more: hasMore,
      page_size: data.length,
      total_count: Number(countResult?.count ?? 0),
    },
  };
}

export async function getCatalogEntryById(db: Database, id: string) {
  const [row] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.id, id));

  if (!row) throw entryNotFound(id);
  return normalizeEntryRow(row);
}

export async function getCatalogEntryByCode(db: Database, code: string) {
  // A code is unique per repository, not overall. Prefer a copy that can be
  // deployed: one its repository still lists, then one the admin has not
  // disabled, then the oldest.
  const [row] = await db
    .select()
    .from(catalogEntries)
    .where(eq(catalogEntries.code, code))
    .orderBy(
      sql`${catalogEntries.removedFromSourceAt} IS NOT NULL`,
      asc(catalogEntries.disabled),
      asc(catalogEntries.createdAt),
    )
    .limit(1);

  if (!row) throw entryNotFound(code);
  return normalizeEntryRow(row);
}

/**
 * Fire-and-forget auto-sync: find every active catalog repo that has never
 * been synced (last_synced_at IS NULL) and trigger an initial sync.
 *
 * Safe with multiple platform-api replicas — syncCatalogRepo is idempotent
 * and concurrent runs just waste a network call. Returns the number of repos
 * queued, for logging.
 */
export async function autoSyncUnsyncedRepos(db: Database): Promise<number> {
  const { isNull, eq: eqInner, and: andInner } = await import('drizzle-orm');
  const repos = await db
    .select({ id: catalogRepositories.id })
    .from(catalogRepositories)
    .where(andInner(
      isNull(catalogRepositories.lastSyncedAt),
      eqInner(catalogRepositories.status, 'active'),
    ));

  for (const repo of repos) {
    // fire-and-forget: errors are captured in the repo's last_error column
    syncCatalogRepo(db, repo.id).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[catalog-auto-sync] initial sync failed for repo ${repo.id}: ${msg}`);
    });
  }

  return repos.length;
}

export async function updateBadges(db: Database, id: string, badges: { featured?: boolean; popular?: boolean; disabled?: boolean }) {
  const [entry] = await db.select().from(catalogEntries).where(eq(catalogEntries.id, id));
  if (!entry) {
    throw new ApiError('CATALOG_ENTRY_NOT_FOUND', `Catalog entry '${id}' not found`, 404);
  }

  const updateValues: Record<string, unknown> = {};
  if (badges.featured !== undefined) updateValues.featured = badges.featured ? 1 : 0;
  if (badges.popular !== undefined) updateValues.popular = badges.popular ? 1 : 0;
  // Admin visibility flag (migration 0078): hides the entry from tenants.
  if (badges.disabled !== undefined) updateValues.disabled = badges.disabled ? 1 : 0;

  if (Object.keys(updateValues).length > 0) {
    await db.update(catalogEntries).set(updateValues).where(eq(catalogEntries.id, id));
  }

  const [updated] = await db.select().from(catalogEntries).where(eq(catalogEntries.id, id));
  return updated ? normalizeEntryRow(updated) : updated;
}

export async function listVersionsForEntry(db: Database, catalogEntryId: string) {
  const versions = await db
    .select()
    .from(catalogEntryVersions)
    .where(eq(catalogEntryVersions.catalogEntryId, catalogEntryId));

  return versions.map(row => ({
    ...row,
    components: parseJsonField(row.components),
    upgradeFrom: parseJsonField(row.upgradeFrom),
    envChanges: parseJsonField(row.envChanges),
    minResources: parseJsonField(row.minResources),
  }));
}
