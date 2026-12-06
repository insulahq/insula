import { describe, it, expect } from 'vitest';
import { shouldAudit, extractResourceInfo } from './audit.js';

describe('shouldAudit', () => {
  it('should skip GET requests', () => {
    expect(shouldAudit('GET', '/api/v1/tenants')).toBe(false);
  });

  it('should skip HEAD requests', () => {
    expect(shouldAudit('HEAD', '/api/v1/tenants')).toBe(false);
  });

  it('should skip OPTIONS requests', () => {
    expect(shouldAudit('OPTIONS', '/api/v1/tenants')).toBe(false);
  });

  it('should skip health check', () => {
    expect(shouldAudit('GET', '/api/v1/admin/status')).toBe(false);
    expect(shouldAudit('POST', '/api/v1/admin/status')).toBe(false);
  });

  it('should audit POST requests', () => {
    expect(shouldAudit('POST', '/api/v1/tenants')).toBe(true);
  });

  it('should audit PATCH requests', () => {
    expect(shouldAudit('PATCH', '/api/v1/tenants/123')).toBe(true);
  });

  it('should audit DELETE requests', () => {
    expect(shouldAudit('DELETE', '/api/v1/tenants/123')).toBe(true);
  });
});

describe('extractResourceInfo', () => {
  it('should extract tenant resource from /api/v1/tenants/123', () => {
    const info = extractResourceInfo('/api/v1/tenants/123');
    expect(info.resourceType).toBe('tenant');
    expect(info.resourceId).toBe('123');
  });

  it('should extract domain resource from nested path', () => {
    const info = extractResourceInfo('/api/v1/tenants/c1/domains/d1');
    expect(info.resourceType).toBe('domain');
    expect(info.resourceId).toBe('d1');
    expect(info.tenantId).toBe('c1');
  });

  it('should extract cron-job resource', () => {
    const info = extractResourceInfo('/api/v1/tenants/c1/cron-jobs/j1');
    expect(info.resourceType).toBe('cron-job');
    expect(info.resourceId).toBe('j1');
    expect(info.tenantId).toBe('c1');
  });

  it('should handle collection-level POST (no resource ID)', () => {
    const info = extractResourceInfo('/api/v1/tenants');
    expect(info.resourceType).toBe('tenant');
    expect(info.resourceId).toBeUndefined();
  });

  it('should extract tenant subscription', () => {
    const info = extractResourceInfo('/api/v1/tenants/c1/subscription');
    expect(info.resourceType).toBe('subscription');
    expect(info.tenantId).toBe('c1');
  });

  it('tags a change to the tenant record itself with the tenant', () => {
    expect(extractResourceInfo('/api/v1/tenants/c1')).toEqual({ resourceType: 'tenant', resourceId: 'c1', tenantId: 'c1' });
  });

  it('tags an admin tenant operation with the tenant, not with "tenants"', () => {
    expect(extractResourceInfo('/api/v1/admin/tenants/c1/storage/resize')).toEqual({ resourceType: 'storage', resourceId: 'resize', tenantId: 'c1' });
    expect(extractResourceInfo('/api/v1/admin/tenants/c1/provision')).toEqual({ resourceType: 'provision', resourceId: undefined, tenantId: 'c1' });
  });

  it('tags an impersonation with the tenant but keeps it off the tenant as a resource', () => {
    expect(extractResourceInfo('/api/v1/admin/impersonate/c1')).toEqual({ resourceType: 'impersonation', tenantId: 'c1' });
  });

  it('never takes another path segment for a tenant id', () => {
    expect(extractResourceInfo('/api/v1/admin/plans/p1')).toEqual({ resourceType: 'plan', resourceId: 'p1' });
    expect(extractResourceInfo('/api/v1/admin/tenant-bundles/b1/verify')).toEqual({ resourceType: 'tenant-bundle', resourceId: 'b1' });
    expect(extractResourceInfo('/api/v1/notifications/n1/read')).toEqual({ resourceType: 'notification', resourceId: 'n1' });
    expect(extractResourceInfo('/api/v1/tenants')).toEqual({ resourceType: 'tenant', resourceId: undefined });
  });

  it('ignores the query string', () => {
    expect(extractResourceInfo('/api/v1/tenants/c1/files/upload-raw?path=%2Fa.bin').tenantId).toBe('c1');
  });
});

describe('route-supplied audit changes', () => {
  it('a route adds its own facts to the row, beside the token attribution', async () => {
    const { default: Fastify } = await import('fastify');
    const { registerAuditHook, addAuditChanges } = await import('./audit.js');
    const values: Array<Record<string, unknown>> = [];
    const db = { insert: () => ({ values: (v: Record<string, unknown>) => { values.push(v); return Promise.resolve(); } }) };
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as unknown as { user: unknown }).user = { sub: 'u1', role: 'admin', apiToken: { tokenId: 't1', name: 'agent', via: 'mcp' } };
    });
    registerAuditHook(app, db as never);
    app.patch('/api/v1/tenants/:id/subscription', async (request) => {
      addAuditChanges(request, { notes: 'renewed by phone' });
      return { ok: true };
    });
    await app.inject({ method: 'PATCH', url: '/api/v1/tenants/c1/subscription', payload: {} });
    await app.close();
    expect(values[0]).toMatchObject({
      tenantId: 'c1',
      changes: { notes: 'renewed by phone', via: 'mcp', apiTokenId: 't1', apiTokenName: 'agent' },
    });
  });
});
