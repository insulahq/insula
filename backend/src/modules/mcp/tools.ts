/**
 * MCP tools — every one of them a view of an operation in the catalog.
 *
 * Three generic tools reach the WHOLE API: `find_operations` to search it,
 * `describe_operation` for an operation's inputs, `call_operation` to run it.
 * The core tools below are named shortcuts for the functions agents use most;
 * each names one catalog operation (by its route) and takes its input schema
 * from that route. There is no tool logic of its own to drift from the
 * platform: rename or remove a route and `tools.test.ts` fails.
 *
 * The tenant MCP endpoint offers its own, smaller set: the tenant panel's
 * functions, with the tenant id filled in from the connection (an agent there
 * acts inside ONE tenant and never names it), and a search that leaves out
 * admin-only operations. What an agent can actually do is still decided by
 * each route's own guards — the lists only decide what it is shown.
 */
import type { ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import {
  CRON_TIMEOUT_MAX_SECONDS, DEFAULT_CRON_TIMEOUT_SECONDS, DEFAULT_TRASH_RETENTION_DAYS,
  TRAFFIC_FINE_RETENTION_DAYS, TRAFFIC_MAX_POINTS, TRAFFIC_MAX_RANGE_DAYS, TRAFFIC_TOP_N,
  type McpAudience, type McpScope,
} from '@insula/api-contracts';
import type { Operation, OperationCatalog } from './catalog.js';
import { normalizeKey } from './catalog.js';
import { MAX_RESULT_TEXT } from './limits.js';

export interface CoreTool {
  readonly name: string;
  readonly description: string;
  /** "METHOD /path" of the route it runs. */
  readonly operation: string;
  /** Body fields the tool sets itself (and hides from the agent). */
  readonly fixedBody?: Record<string, unknown>;
  /** Query fields the tool sets itself. */
  readonly fixedQuery?: Record<string, unknown>;
}

/**
 * What the platform's WAF (in front of the MCP endpoint by default) does to a
 * tool call: the JSON body is inspected like any request body, except a
 * file's content (exclusion 9000122, modsecurity-crs/exclusion-rules-
 * configmap.yaml), and the waf-body-limit middleware caps it. Measured on lab
 * DEV.
 */
export const EDGE_LIMITS = 'Through this endpoint, with the platform\'s WAF in front of it (the default), a tool call over 12.5 MiB is refused before it reaches the platform (413), and so can be one whose arguments, other than a file\'s content, look like HTML with script, PHP, SQL or shell commands (a bare 403).';

/**
 * What a file tool says on both endpoints — the same route, so the same
 * contract. Only the owner differs: "the tenant's" files or "your" files.
 */
const FILE_CONTRACT = {
  list: `One directory, whole (not recursive, not paged): directories first, then by name, each with its type, size, modification time, permissions and owner. A listing longer than ${MAX_RESULT_TEXT} characters comes back cut (truncated: true).`,
  read: `Decoded as UTF-8, so a binary file comes back garbled: not for binary files. The file manager reads at most 10 MB (larger: 413), but an answer longer than ${MAX_RESULT_TEXT} characters comes back cut, as raw text (truncated: true), so a file near that size or larger cannot be read whole through this tool. Returns the content, size and modification time.`,
  write: 'UTF-8 text, up to 10 MB. Creates missing parent directories. An existing file is replaced and its old content is not kept, not even in the recycle bin. The file ends up owned by the web server user (www-data).',
  mkdir: 'Missing parent directories are created too; a directory that already exists is not an error.',
  rename: 'A file already at the new path is replaced and not kept; renaming onto a directory that is not empty fails. The destination folder must already exist (404 "Destination folder not found"). Ownership and permissions are kept.',
  trash: `A directory moves whole. It can be restored until the recycle bin's retention runs out (${DEFAULT_TRASH_RETENTION_DAYS} days unless the platform admin changed it), and it still uses disk space until then.`,
  purge: 'A directory goes with everything in it. Cannot be undone.',
  listTrash: 'Newest first: each entry\'s id, original path, size, when and by whom it was deleted, plus the bin\'s total size and retention days. An entry expires retentionDays after its deletedAt.',
  restore: 'By entry id; missing parent folders are recreated. When something exists at that path now, the call is refused (409 FILE_EXISTS) unless body.overwrite (what is there now is deleted for good) or body.autoRename (restored with " (restored)" before the extension, " (restored 2)" and so on when that is taken too).',
} as const;

/** What the restart and log tools say on both endpoints (a "deployment" or an "application"). */
const APP_CONTRACT = {
  restart: 'every pod of its components, a bundled database included, is deleted and recreated, so it is down until the new pods are ready; scheduled-job components are left alone. Answers once the pods are deleted: follow it with get_deployment. With no running pods (stopped) there is nothing to restart, and the call still succeeds. Refused for a deleted one, or one whose database data is detached.',
  logs: 'the end of the log (query.lines) of one running pod\'s default container, merged with that pod\'s Kubernetes events. With several components it is any one of their pods. A crashed earlier container\'s log is not included, only the reason it ended.',
} as const;

const filesRoot = (whose: string): string =>
  `Paths are relative to ${whose} files root; a path outside it, or a hidden platform path, answers 404. `
  + 'After 10 idle minutes the next file call first starts the file manager and waits for it (up to 30 s). '
  + 'Refused (409) while the tenant is not provisioned, or while a storage resize, snapshot or restore runs.';

const TENANT_FILES = filesRoot('the tenant\'s');

export const CORE_TOOLS: readonly CoreTool[] = [
  // ── tenants ──────────────────────────────────────────────────────────────
  {
    name: 'list_tenants', operation: 'GET /tenants',
    description: 'List tenants: search, status, placement, tier and plan filters, cursor pages. Rows carry the list fields only, without the limit overrides: get_tenant has the full record.',
  },
  {
    name: 'get_tenant', operation: 'GET /tenants/:id',
    description: 'One tenant in full: status, provisioning and storage state, plan, limits and every override, subscription expiry. Its placement is get_tenant_placement.',
  },
  {
    name: 'create_tenant', operation: 'POST /tenants',
    description: 'Register a new tenant and its first tenant-admin user. Nothing is provisioned: the tenant stays pending, and cannot deploy, add domains or use mail, until it is provisioned (call_operation "POST /admin/tenants/:tenantId/provision"). The answer carries that user\'s generated password, shown only this once. Refused (409) when the plan\'s disk does not fit on the nodes, or the email already belongs to a user.',
  },
  {
    name: 'update_tenant', operation: 'PATCH /tenants/:id',
    description: 'Change a tenant\'s details, limits, plan, storage or status; the answer names any operation it started. '
      + 'A status change runs it: suspended as suspend_tenant; active resumes a suspended tenant (refused while its subscription has expired); '
      + 'archived needs the delete scope, a suspended tenant and a backup target: a final off-site backup, then its workloads, storage, mailboxes and DNS zones are removed, '
      + 'and the tenant is deleted for good when the archive retention runs out (90 days by default; never with archive_never_expires). '
      + 'active or suspended on an archived tenant restores it from the archive, in the background: it ends suspended, its admins are told, and its mailboxes need new passwords. '
      + 'A status change is refused (409) while a storage operation runs. '
      + 'A plan, memory or storage change re-applies the quota and re-provisions in the background; shrinking storage needs confirm_destructive_shrink. '
      + 'timezone (an IANA name) reaches the tenant\'s applications as TZ when each is next deployed.',
  },
  {
    name: 'suspend_tenant', operation: 'PATCH /tenants/:id', fixedBody: { status: 'suspended' },
    description: 'Suspend a tenant, done when the call answers: workloads scaled to 0, sites show the suspended page, mail and cron paused. Data is kept. Its admins are emailed unless body.suppressTenantNotification is true. Reversible with reactivate_tenant. Refused (409) while a storage operation runs. On an archived tenant it starts a restore from the archive instead (see update_tenant).',
  },
  {
    name: 'reactivate_tenant', operation: 'PATCH /tenants/:id', fixedBody: { status: 'active' },
    description: 'Resume a suspended tenant, done when the call answers; no email is sent. Refused (409 SUBSCRIPTION_EXPIRED) while its subscription has expired: extend it with update_tenant_subscription first. Refused (409) while a storage operation runs. On an archived tenant it starts a restore from the archive instead (see update_tenant), which ends suspended.',
  },
  {
    name: 'delete_tenant', operation: 'DELETE /tenants/:id',
    description: 'Permanently delete a tenant in any status and everything it owns: namespace, workloads, volumes, databases, mailboxes, DNS zones at the providers, snapshot archives. Irreversible (delete scope); only its off-site backup bundles remain, for at least 30 days by default. Done when the call answers, except volume clean-up shortly after; transitionId names the finished lifecycle transition. Its admins are emailed unless query.suppressTenantNotification is true. The system tenant cannot be deleted.',
  },
  {
    name: 'get_tenant_subscription', operation: 'GET /tenants/:id/subscription',
    description: 'A tenant\'s subscription: its plan in full, status, expiry, and whether it may run custom containers.',
  },
  {
    name: 'update_tenant_subscription', operation: 'PATCH /tenants/:id/subscription',
    description: 'Change a tenant\'s plan, subscription expiry or status, applied as update_tenant applies them: a plan change re-applies the quota and re-provisions in the background, '
      + 'storage_operation_id names the storage operation it started. A plan with less storage needs body.confirm_destructive_shrink, '
      + 'and a status change runs the lifecycle as update_tenant describes; both need the admin role, and archived the delete scope. '
      + 'An expiry in the past suspends the tenant within the hour. A plan change or a later expiry emails its admins unless body.notify_tenant is false. '
      + 'body.notes is kept with the change in the audit log.',
  },
  {
    name: 'list_plans', operation: 'GET /plans',
    description: 'Every hosting (subscription) plan with its limits and price, all at once. Cached for 10 s.',
  },
  {
    name: 'get_tenant_placement', operation: 'GET /tenants/:id/placement',
    description: 'Which node a tenant runs on and where its data lives, as of the last placement check (every 60 s), with its last 10 storage failovers. null until the tenant has been checked once.',
  },
  {
    name: 'list_tenant_users', operation: 'GET /tenants/:tenantId/users',
    description: 'A tenant\'s panel users, its admins included: email, name, role, status, last sign-in. No secrets. An unknown tenant id gives an empty list, not an error.',
  },
  // ── tenant files ─────────────────────────────────────────────────────────
  { name: 'list_tenant_files', operation: 'GET /tenants/:tenantId/files', description: `List a directory of a tenant's files (query.path). ${FILE_CONTRACT.list} ${TENANT_FILES}` },
  { name: 'read_tenant_file', operation: 'GET /tenants/:tenantId/files/read', description: `Read a text file of a tenant (query.path). ${FILE_CONTRACT.read} ${TENANT_FILES}` },
  { name: 'write_tenant_file', operation: 'POST /tenants/:tenantId/files/write', description: `Create or overwrite a text file of a tenant. ${FILE_CONTRACT.write} ${TENANT_FILES}` },
  { name: 'create_tenant_directory', operation: 'POST /tenants/:tenantId/files/mkdir', description: `Create a directory. ${FILE_CONTRACT.mkdir} ${TENANT_FILES}` },
  { name: 'rename_tenant_file', operation: 'POST /tenants/:tenantId/files/rename', description: `Rename or move a file or directory. ${FILE_CONTRACT.rename} ${TENANT_FILES}` },
  { name: 'move_tenant_file_to_trash', operation: 'POST /tenants/:tenantId/files/delete', fixedBody: { permanent: false }, description: `Move a file or directory to the tenant's recycle bin (write scope). ${FILE_CONTRACT.trash} ${TENANT_FILES}` },
  { name: 'delete_tenant_file_permanently', operation: 'POST /tenants/:tenantId/files/delete', fixedBody: { permanent: true }, description: `Delete a file or directory for good, bypassing the recycle bin (delete scope). ${FILE_CONTRACT.purge} ${TENANT_FILES}` },
  { name: 'list_tenant_trash', operation: 'GET /tenants/:tenantId/files/trash', description: `The tenant's recycle bin. ${FILE_CONTRACT.listTrash}` },
  { name: 'restore_tenant_trash_entry', operation: 'POST /tenants/:tenantId/files/trash/restore', description: `Put a recycle-bin entry back where it was. ${FILE_CONTRACT.restore}` },
  // ── deployments ──────────────────────────────────────────────────────────
  {
    name: 'list_tenant_deployments', operation: 'GET /tenants/:tenantId/deployments',
    description: 'A tenant\'s applications and their status (deploying, running, stopped, failed, …); deleted ones only with query.include_deleted.',
  },
  {
    name: 'get_deployment', operation: 'GET /tenants/:tenantId/deployments/:id',
    description: 'One deployment in detail, with its volume paths. A deleted one is still returned.',
  },
  {
    name: 'restart_deployment', operation: 'POST /tenants/:tenantId/deployments/:id/restart',
    description: `Restart a deployment: ${APP_CONTRACT.restart}`,
  },
  {
    name: 'get_deployment_logs', operation: 'GET /tenants/:tenantId/deployments/:id/logs',
    description: `A deployment's log: ${APP_CONTRACT.logs}`,
  },
  // ── domains ──────────────────────────────────────────────────────────────
  {
    name: 'list_tenant_domains', operation: 'GET /tenants/:tenantId/domains',
    description: 'A tenant\'s domains with their verification status and certificate state (status, issuer, expiry, last error).',
  },
  {
    name: 'add_tenant_domain', operation: 'POST /tenants/:tenantId/domains',
    description: 'Add a domain to a tenant. dns_mode primary: the platform hosts its DNS zone, created at the DNS servers right away; secondary: a read-only copy of a zone run elsewhere (needs master_ip); cname (default): the owner runs DNS and points it at the platform. The domain starts unverified: verification runs right after the call answers and again about once a day, and a certificate is requested once it passes. With deployment_id it is also routed to that application. The tenant must be provisioned and active. Refused (409) when the name already exists or is a platform hostname; acting as the tenant (asTenant), also when it lies inside or around another account\'s domain. primary needs the DNS group to have nameserver hostnames: without them it is refused (400 DNS_GROUP_MISSING_NAMESERVERS) and nothing is created. Creating the zone on each DNS server is best-effort: a failure there is logged, not returned.',
  },
  // ── platform ─────────────────────────────────────────────────────────────
  {
    name: 'list_nodes', operation: 'GET /admin/nodes',
    description: 'Cluster nodes with roles, status and usage, and whether each is cordoned, drained and still in Kubernetes. The stored figures are refreshed every 60 s; the cordon and drain state is read live, and reads false when Kubernetes cannot be reached.',
  },
  {
    name: 'list_audit_logs', operation: 'GET /admin/audit-logs',
    description: 'The audit log, newest first: every change (not reads) made through the API, by the panels and API tokens alike, failed attempts included, kept 180 days. changes names the API token or impersonating admin behind an entry; it is not a diff. tenant_id is set for requests under /tenants/<id> and /admin/tenants/<id>, not for creating a tenant; older entries may lack it, so search by path ("/tenants/<id>") to cover them.',
  },
  {
    name: 'get_traffic', operation: 'GET /admin/monitoring/traffic/series',
    description: `Traffic over time for the cluster, a node, a tenant (subject = tenant id or namespace), a pod or a route, from the metrics store, which keeps ${TRAFFIC_FINE_RETENTION_DAYS} days. A range starting further back is drawn from daily rollups (monthly past a year); the views rollups do not keep (the backup-class view, a pod's other metrics, backup traffic shown apart outside the cluster view) are cut to the last ${TRAFFIC_FINE_RETENTION_DAYS} days instead (clamped: true). The server picks the step (at most ${TRAFFIC_MAX_POINTS} points per series) and folds all but the top ${TRAFFIC_TOP_N} subjects into "Other". At most ${TRAFFIC_MAX_RANGE_DAYS} days (about ${Math.round(TRAFFIC_MAX_RANGE_DAYS / 365)} years) per query. Answers 503 TRAFFIC_METRICS_UNAVAILABLE when the metrics store does not answer (retry later), except over rollups.`,
  },
];

const MY_FILES = filesRoot('your');

/** The tenant MCP endpoint's core tools — tenant-panel functions of the agent's own tenant. */
export const TENANT_CORE_TOOLS: readonly CoreTool[] = [
  // ── files ────────────────────────────────────────────────────────────────
  { name: 'list_files', operation: 'GET /tenants/:tenantId/files', description: `List a directory of your files (query.path). ${FILE_CONTRACT.list} ${MY_FILES}` },
  { name: 'read_file', operation: 'GET /tenants/:tenantId/files/read', description: `Read a text file (query.path). ${FILE_CONTRACT.read} ${MY_FILES}` },
  { name: 'write_file', operation: 'POST /tenants/:tenantId/files/write', description: `Create or overwrite a text file. ${FILE_CONTRACT.write} ${MY_FILES}` },
  { name: 'create_directory', operation: 'POST /tenants/:tenantId/files/mkdir', description: `Create a directory. ${FILE_CONTRACT.mkdir} ${MY_FILES}` },
  { name: 'rename_file', operation: 'POST /tenants/:tenantId/files/rename', description: `Rename or move a file or directory. ${FILE_CONTRACT.rename} ${MY_FILES}` },
  { name: 'move_file_to_trash', operation: 'POST /tenants/:tenantId/files/delete', fixedBody: { permanent: false }, description: `Move a file or directory to the recycle bin (write scope). ${FILE_CONTRACT.trash} ${MY_FILES}` },
  { name: 'delete_file_permanently', operation: 'POST /tenants/:tenantId/files/delete', fixedBody: { permanent: true }, description: `Delete a file or directory for good, bypassing the recycle bin (delete scope). ${FILE_CONTRACT.purge} ${MY_FILES}` },
  { name: 'list_trash', operation: 'GET /tenants/:tenantId/files/trash', description: `The recycle bin. ${FILE_CONTRACT.listTrash}` },
  { name: 'restore_trash_entry', operation: 'POST /tenants/:tenantId/files/trash/restore', description: `Put a recycle-bin entry back where it was. ${FILE_CONTRACT.restore}` },
  // ── applications ─────────────────────────────────────────────────────────
  {
    name: 'list_deployments', operation: 'GET /tenants/:tenantId/deployments',
    description: 'Your applications and their status (deploying, running, stopped, failed, …); deleted ones only with query.include_deleted.',
  },
  {
    name: 'get_deployment', operation: 'GET /tenants/:tenantId/deployments/:id',
    description: 'One application in detail, with its volume paths. A deleted one is still returned.',
  },
  {
    name: 'restart_deployment', operation: 'POST /tenants/:tenantId/deployments/:id/restart',
    description: `Restart an application: ${APP_CONTRACT.restart}`,
  },
  {
    name: 'get_deployment_logs', operation: 'GET /tenants/:tenantId/deployments/:id/logs',
    description: `An application's log: ${APP_CONTRACT.logs}`,
  },
  // ── domains & mail ───────────────────────────────────────────────────────
  {
    name: 'list_domains', operation: 'GET /tenants/:tenantId/domains',
    description: 'Your domains with their verification status and certificate state (status, issuer, expiry, last error).',
  },
  {
    name: 'list_dns_records', operation: 'GET /tenants/:tenantId/domains/:domainId/dns-records',
    description: 'DNS records of one of your domains, all at once, as the platform stores them (not read live from the DNS servers). managedBy names the platform feature that owns a record; null for one added by hand.',
  },
  {
    name: 'list_email_aliases', operation: 'GET /tenants/:tenantId/email/aliases',
    description: 'Your email aliases (forwarders) with their destinations, disabled ones included; mailbox aliases are separate. Needs the account administrator role: a plain user is refused.',
  },
  // ── cron & usage ─────────────────────────────────────────────────────────
  {
    name: 'list_cron_jobs', operation: 'GET /tenants/:id/cron-jobs',
    description: 'Your scheduled jobs with their schedule and last run: status, duration, response code and output.',
  },
  {
    name: 'run_cron_job', operation: 'POST /tenants/:id/cron-jobs/:cronJobId/run',
    description: `Run a scheduled job now, even a disabled one, and wait for it: up to its timeout, ${DEFAULT_CRON_TIMEOUT_SECONDS.webcron} s for a web job and ${DEFAULT_CRON_TIMEOUT_SECONDS.deployment / 60} min for a command unless the job sets its own (at most ${CRON_TIMEOUT_MAX_SECONDS / 3600} h). A command runs in the application's running container. Answers with the job: lastRunStatus and lastRunOutput (its last 2000 characters) say how it went, and a failed run is still a successful call. A command that times out may still be running in the container. It can overlap a scheduled run.`,
  },
  {
    name: 'get_resource_usage', operation: 'GET /tenants/:tenantId/resource-usage',
    description: 'CPU, memory and storage your quota allows and what is reserved against it, as Kubernetes quantities ("500m", "4Gi"). Reservations, not live use. Zeros mean no quota yet.',
  },
];

export function coreToolsFor(audience: McpAudience): readonly CoreTool[] {
  return audience === 'tenant' ? TENANT_CORE_TOOLS : CORE_TOOLS;
}

/**
 * The path parameter that names the tenant (`/tenants/:tenantId/…` or
 * `/tenants/:id/…`), which a tenant agent never supplies itself.
 */
export function tenantParamOf(op: Pick<Operation, 'path'>): string | null {
  return op.path.match(/^\/tenants\/:([A-Za-z0-9_]+)(\/|$)/)?.[1] ?? null;
}

const TENANT_ROLES = new Set(['tenant_admin', 'tenant_user']);

/**
 * Whether a tenant agent is shown an operation: not admin-panel-only, not
 * platform-wide, and not one that issues a credential (refused to it anyway).
 */
export function tenantVisible(op: Operation): boolean {
  if (op.path.startsWith('/admin/') || op.path.startsWith('/internal/') || op.panel === 'admin') return false;
  if (op.issuesCredential) return false;
  if (op.allowedRoles && !op.allowedRoles.some((r) => TENANT_ROLES.has(r))) return false;
  return true;
}

/** The scope a core tool needs, as far as can be known before the call. */
function scopeOf(tool: CoreTool, op: Operation): McpScope | 'varies' {
  if (op.scope !== 'varies') return op.scope;
  if (tool.fixedBody && op.scopeRule && typeof op.scopeRule === 'function') {
    // Same rule the route applies, against the body the tool always sends.
    return op.scopeRule({ body: tool.fixedBody } as never);
  }
  return 'varies';
}

/**
 * MCP tool hints from the scope a tool needs, so a client can let reads run
 * and ask before a delete. A write tool keeps the spec's defaults (it may
 * overwrite or remove), and a tool whose scope varies says nothing.
 */
export function annotationsFor(scope: McpScope | 'varies'): ToolAnnotations | undefined {
  if (scope === 'read') return { readOnlyHint: true };
  if (scope === 'delete') return { readOnlyHint: false, destructiveHint: true };
  if (scope === 'write') return { readOnlyHint: false };
  return undefined;
}

function withoutFields(schema: Record<string, unknown> | null, fields: readonly string[]): Record<string, unknown> {
  if (!schema) return { type: 'object', additionalProperties: true };
  const props = { ...((schema.properties as Record<string, unknown> | undefined) ?? {}) };
  for (const f of fields) delete props[f];
  const required = Array.isArray(schema.required)
    ? (schema.required as string[]).filter((r) => !fields.includes(r))
    : undefined;
  return { ...schema, properties: props, ...(required ? { required } : {}) };
}

/**
 * What an id path parameter names: the collection segment in front of it
 * (`/deployments/:id` → an entry of /deployments). Any other parameter (a
 * namespace, an address, a name) is described by its name alone.
 */
function pathParamDescription(path: string, param: string): string {
  const segments = path.split('/');
  const before = segments[segments.indexOf(`:${param}`) - 1];
  const isId = param === 'id' || param.endsWith('Id');
  return isId && before && !before.startsWith(':')
    ? `Path parameter "${param}": the id of an entry of /${before}.`
    : `Path parameter "${param}".`;
}

/** A JSON schema with required members — then the object holding them is required too. */
function hasRequired(schema: unknown): boolean {
  const required = (schema as { required?: unknown } | undefined)?.required;
  return Array.isArray(required) && required.length > 0;
}

/**
 * JSON schema of a tool's arguments: path params, `query`, `body`, and for the
 * admin endpoint `asTenant`. A tenant agent's tenant id is filled in for it.
 */
export function inputSchemaFor(op: Operation, tool?: CoreTool, audience: McpAudience = 'admin'): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const auto = audience === 'tenant' ? tenantParamOf(op) : null;
  const pathParams = op.pathParams.filter((p) => p !== auto);
  for (const p of pathParams) properties[p] = { type: 'string', description: pathParamDescription(op.path, p) };
  const fixedQuery = Object.keys(tool?.fixedQuery ?? {});
  const fixedBody = Object.keys(tool?.fixedBody ?? {});
  const hasBody = op.method !== 'GET' && op.method !== 'DELETE';
  if (op.querySchema || !hasBody) properties.query = { ...withoutFields(op.querySchema, fixedQuery), description: 'Query-string parameters.' };
  if (hasBody) properties.body = { ...withoutFields(op.bodySchema, fixedBody), description: 'JSON request body.' };
  if (audience === 'admin') {
    properties.asTenant = {
      type: 'string',
      description: 'Tenant id: act as that tenant\'s admin user (impersonation, audited). Needed for tenant-panel-only operations.',
    };
  }
  const required = [
    ...pathParams,
    ...(['query', 'body'] as const).filter((k) => hasRequired(properties[k])),
  ];
  return { type: 'object', properties, required, additionalProperties: false };
}

export interface ResolvedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly operation: Operation;
  readonly tool: CoreTool;
  readonly scope: McpScope | 'varies';
  readonly annotations: ToolAnnotations | undefined;
}

/**
 * The core tools whose routes exist in this build. A tool whose route is
 * missing is skipped (and reported) instead of failing every other tool —
 * `tools.test.ts` is what stops that from shipping.
 */
export function resolveCoreTools(
  catalog: OperationCatalog, warn: (msg: string) => void = () => {}, audience: McpAudience = 'admin',
): ResolvedTool[] {
  const out: ResolvedTool[] = [];
  for (const tool of coreToolsFor(audience)) {
    const op = catalog.get(normalizeKey(tool.operation));
    if (!op || op.excluded) {
      warn(`[mcp] core tool ${tool.name}: route ${tool.operation} ${op ? `excluded (${op.excluded})` : 'not found'} — skipped`);
      continue;
    }
    const scope = scopeOf(tool, op);
    out.push({
      name: tool.name,
      description: `${tool.description} [scope: ${scope}] (${op.key})`,
      inputSchema: inputSchemaFor(op, tool, audience),
      operation: op,
      tool,
      scope,
      annotations: annotationsFor(scope),
    });
  }
  return out;
}

/** Search the catalog the way an agent would ask: words, any order. */
export function searchOperations(
  catalog: OperationCatalog, query: string, limit: number, audience: McpAudience = 'admin',
): Operation[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ops = catalog.callable().filter((op) => audience === 'admin' || tenantVisible(op));
  if (words.length === 0) return ops.slice(0, limit);
  const scored = ops.map((op) => {
    const hay = `${op.key} ${op.summary ?? ''} ${op.description ?? ''} ${op.tags.join(' ')}`.toLowerCase();
    const score = words.reduce((n, w) => n + (hay.includes(w) ? 1 : 0), 0);
    return { op, score };
  }).filter((x) => x.score > 0);
  scored.sort((a, b) => b.score - a.score || a.op.key.localeCompare(b.op.key));
  return scored.slice(0, limit).map((x) => x.op);
}

/** What an agent sees of an operation. */
export function describeOperation(op: Operation): Record<string, unknown> {
  return {
    operation: op.key,
    summary: op.summary,
    description: op.description,
    scope: op.scope,
    allowedRoles: op.allowedRoles,
    tenantPanelOnly: op.panel === 'tenant',
    pathParams: op.pathParams,
    querySchema: op.querySchema,
    bodySchema: op.bodySchema,
    excluded: op.excluded,
  };
}
