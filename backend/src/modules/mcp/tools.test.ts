/**
 * Agents and the platform cannot drift apart: every operation IS a route
 * (catalog.ts), and the only hand-written references — the core tools and the
 * exclusion rules — are checked here against the routes actually registered in
 * the source tree.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CORE_TOOLS, TENANT_CORE_TOOLS, annotationsFor, inputSchemaFor } from './tools.js';
import { EXCLUSIONS, normalizeKey, type Operation } from './catalog.js';

const SRC = join(import.meta.dirname, '..', '..');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return p.endsWith('.ts') && !p.endsWith('.test.ts') ? [p] : [];
  });
}

/** A route as written: its options object and its handler, split at the handler's `async (`. */
interface RouteSource {
  readonly options: string;
  readonly handler: string;
}

/**
 * Every `app.<method>('<path>'` in the backend — the routes as written. A
 * route's text runs to the first `\n  });` after it: the close of a route
 * registered at the plugin's top level.
 */
function routesInSource(): Map<string, RouteSource> {
  const out = new Map<string, RouteSource>();
  for (const file of [...walk(join(SRC, 'modules')), join(SRC, 'app.ts')]) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/app\.(get|post|put|patch|delete)\(\s*'([^']+)'/g)) {
      const end = src.indexOf('\n  });', m.index);
      const text = src.slice(m.index, end < 0 ? undefined : end);
      const split = text.search(/async \(/);
      out.set(normalizeKey(`${m[1].toUpperCase()} ${m[2]}`), {
        options: split < 0 ? text : text.slice(0, split),
        handler: split < 0 ? '' : text.slice(split),
      });
    }
  }
  return out;
}

const routes = routesInSource();

describe.each([
  ['admin', CORE_TOOLS],
  ['tenant', TENANT_CORE_TOOLS],
] as const)('%s core tools', (_audience, tools) => {
  it('each runs a route that exists', () => {
    const missing = tools.filter((t) => !routes.has(normalizeKey(t.operation))).map((t) => `${t.name} → ${t.operation}`);
    expect(missing).toEqual([]);
  });

  it('have unique, MCP-safe names', () => {
    const names = tools.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]{2,63}$/);
  });

  it('none of them is an excluded route', () => {
    const hit = tools.filter((t) => EXCLUSIONS.some((e) => e.pattern.test(normalizeKey(t.operation).split(' ')[1])));
    expect(hit).toEqual([]);
  });

  // An agent sees only what a route declares (schema.querystring/body, or
  // config.apiQuery/apiBody). A route that reads its input inside the handler
  // without declaring it hands the agent an empty object to guess at.
  it('declare the query and body their routes read', () => {
    const undeclared = tools.flatMap((t) => {
      const route = routes.get(normalizeKey(t.operation));
      if (!route) return [];
      // A handler this scan cannot find would pass the check below unread.
      if (!route.handler) return [`${t.name} → ${t.operation}: no \`async (\` handler found to scan`];
      const gaps: string[] = [];
      if (/request\.query/.test(route.handler) && !/querystring\s*:|apiQuery/.test(route.options)) gaps.push('query');
      if (/request\.body/.test(route.handler) && !/\bbody\s*:|apiBody/.test(route.options)) gaps.push('body');
      return gaps.map((g) => `${t.name} → ${t.operation} reads an undeclared ${g}`);
    });
    expect(undeclared).toEqual([]);
  });
});

describe('tenant core tools', () => {
  it('never run an admin route — the tenant endpoint would hide them anyway', () => {
    const admin = TENANT_CORE_TOOLS.filter((t) => normalizeKey(t.operation).split(' ')[1].startsWith('/admin/'));
    expect(admin).toEqual([]);
  });
});

describe('tool annotations', () => {
  it('let reads run and mark deletes destructive', () => {
    expect(annotationsFor('read')).toEqual({ readOnlyHint: true });
    expect(annotationsFor('delete')).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  it('leave a write at the spec defaults, and say nothing when the body decides the scope', () => {
    expect(annotationsFor('write')).toEqual({ readOnlyHint: false });
    expect(annotationsFor('varies')).toBeUndefined();
  });
});

describe('tool input schema', () => {
  const op = (method: string, path: string, schemas: Partial<Pick<Operation, 'querySchema' | 'bodySchema'>> = {}): Operation => ({
    key: `${method} ${path}`, method, path, summary: null, description: null, tags: [],
    pathParams: [...path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]),
    querySchema: null, bodySchema: null, allowedRoles: null, panel: null,
    scope: 'read', scopeRule: undefined, excluded: null, issuesCredential: false,
    ...schemas,
  });
  const props = (schema: Record<string, unknown>) =>
    schema.properties as Record<string, { description: string; properties?: Record<string, unknown> }>;

  it('says which collection an id path parameter names', () => {
    const schema = inputSchemaFor(op('GET', '/tenants/:tenantId/deployments/:id/logs'));
    expect(props(schema).tenantId.description).toBe('Path parameter "tenantId": the id of an entry of /tenants.');
    expect(props(schema).id.description).toBe('Path parameter "id": the id of an entry of /deployments.');
  });

  it('describes any other path parameter by its name alone', () => {
    const schema = inputSchemaFor(op('GET', '/admin/cnpg-backup-now/:namespace/:backupName'));
    expect(props(schema).namespace.description).toBe('Path parameter "namespace".');
    expect(props(schema).backupName.description).toBe('Path parameter "backupName".');
  });

  it('shows a DELETE route the query it declares', () => {
    const querySchema = { type: 'object', properties: { suppressTenantNotification: { type: 'boolean' } } };
    const schema = inputSchemaFor(op('DELETE', '/tenants/:id', { querySchema }));
    expect(Object.keys(props(schema).query.properties ?? {})).toEqual(['suppressTenantNotification']);
    expect(props(schema).body).toBeUndefined();
  });

  it('requires the query or body when the route requires something in it', () => {
    const querySchema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
    expect(inputSchemaFor(op('GET', '/tenants/:tenantId/files/read', { querySchema })).required).toEqual(['tenantId', 'query']);
    const bodySchema = { type: 'object', properties: { name: { type: 'string' } } };
    expect(inputSchemaFor(op('POST', '/things', { bodySchema })).required).toEqual([]);
  });

  it('does not require a body whose only required field the tool fills in itself', () => {
    const bodySchema = { type: 'object', properties: { path: { type: 'string' }, permanent: { type: 'boolean' } }, required: ['permanent'] };
    const tool = { name: 'x', description: '', operation: 'POST /files/delete', fixedBody: { permanent: false } };
    expect(inputSchemaFor(op('POST', '/files/delete', { bodySchema }), tool).required).toEqual([]);
  });

  it('leaves the tenant id out for a tenant agent', () => {
    const schema = inputSchemaFor(op('GET', '/tenants/:tenantId/files'), undefined, 'tenant');
    expect(Object.keys(schema.properties as object)).not.toContain('tenantId');
  });
});

describe('exclusion rules', () => {
  it('each still matches at least one route — a stale rule hides nothing but itself', () => {
    const paths = [...routes.keys()].map((k) => k.split(' ')[1]);
    // The MCP endpoint and the OAuth routes are registered with their full path.
    const withAgentRoutes = [...paths, '/mcp', '/oauth/token'];
    const stale = EXCLUSIONS.filter((e) => !withAgentRoutes.some((p) => e.pattern.test(p))).map((e) => String(e.pattern));
    expect(stale).toEqual([]);
  });
});
