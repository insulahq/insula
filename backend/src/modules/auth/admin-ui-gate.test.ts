import { describe, it, expect } from 'vitest';
import { adminUiAllows, classifyAdminUi, normalisedPath } from './admin-ui-gate.js';

describe('classifyAdminUi', () => {
  it.each([
    ['admin.example.test', '/longhorn/', 'longhorn'],
    ['admin.example.test', '/longhorn', 'longhorn'],
    ['admin.example.test', '/v1/volumes', 'longhorn'],
    ['admin.example.test', '/metrics/vmui/', 'vmui'],
    ['admin.example.test', '/metrics', 'vmui'],
    ['stalwart.example.test', '/manage', 'stalwart'],
    ['STALWART.example.test:443', '/', 'stalwart'],
    ['admin.example.test', '/longhornish', 'unknown'],
    ['admin.example.test', '/metricsx', 'unknown'],
    ['admin.example.test', '/somewhere', 'unknown'],
    ['admin.example.test', undefined, 'unknown'],
    ['admin.example.test', '/%E0%A4%A', 'unknown'],
  ] as const)('%s %s → %s', (host, uri, ui) => {
    expect(classifyAdminUi(host, uri)).toBe(ui);
  });
});

describe('normalisedPath', () => {
  it('drops the query, decodes escapes and collapses slashes', () => {
    expect(normalisedPath('/metrics//api/v1/%61dmin?x=1')).toBe('/metrics/api/v1/admin');
  });
  it('refuses dot segments and undecodable escapes', () => {
    expect(normalisedPath('/metrics/vmui/../api/v1/admin/tsdb/delete_series')).toBeNull();
    expect(normalisedPath('/metrics/vmui/%2e%2e/api')).toBeNull();
    expect(normalisedPath('/metrics/%')).toBeNull();
  });
});

describe('adminUiAllows', () => {
  it('lets super_admin and admin into every UI, any method', () => {
    for (const role of ['super_admin', 'admin']) {
      for (const ui of ['longhorn', 'vmui', 'stalwart', 'unknown'] as const) {
        expect(adminUiAllows(ui, role, 'DELETE', '/anything')).toBe(true);
      }
    }
  });

  it('keeps support and billing out of Longhorn (it deletes volumes and backups, with no login of its own)', () => {
    expect(adminUiAllows('longhorn', 'support', 'GET', '/longhorn/')).toBe(false);
    expect(adminUiAllows('longhorn', 'billing', 'GET', '/longhorn/')).toBe(false);
  });

  it('admits support, not billing, to the Stalwart web admin', () => {
    expect(adminUiAllows('stalwart', 'support', 'POST', '/api/principal')).toBe(true);
    expect(adminUiAllows('stalwart', 'billing', 'GET', '/')).toBe(false);
  });

  it('gives support and billing a read-only VMUI', () => {
    for (const role of ['support', 'billing']) {
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/vmui/')).toBe(true);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/vmui/static/js/main.js')).toBe(true);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/api/v1/query_range?query=up&start=1')).toBe(true);
      expect(adminUiAllows('vmui', role, 'POST', '/metrics/api/v1/query')).toBe(true);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/api/v1/label/__name__/values')).toBe(true);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/prometheus/api/v1/series?match[]=up')).toBe(true);
      // Writes and the admin API, however spelled:
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/api/v1/admin/tsdb/delete_series?match[]=up')).toBe(false);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics//api/v1/%61dmin/tsdb/delete_series')).toBe(false);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/vmui/../api/v1/admin/tsdb/delete_series')).toBe(false);
      expect(adminUiAllows('vmui', role, 'POST', '/metrics/api/v1/import')).toBe(false);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/snapshot/create')).toBe(false);
      expect(adminUiAllows('vmui', role, 'GET', '/metrics/internal/force_merge')).toBe(false);
      expect(adminUiAllows('vmui', role, 'POST', '/metrics/vmui/')).toBe(false);
    }
  });

  it('admits nobody below admin to a UI it does not recognise', () => {
    expect(adminUiAllows('unknown', 'support', 'GET', '/x')).toBe(false);
  });

  it('never admits read_only or tenant roles', () => {
    for (const role of ['read_only', 'tenant_admin', 'tenant_user', '']) {
      for (const ui of ['longhorn', 'vmui', 'stalwart', 'unknown'] as const) {
        expect(adminUiAllows(ui, role, 'GET', '/metrics/vmui/')).toBe(false);
      }
    }
  });
});
