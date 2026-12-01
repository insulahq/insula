import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { ALL_CATEGORIES } from './seed.js';
import { resolveChannels, type NotificationClass } from '../routing/classes.js';

/**
 * admin.tenant_auto_repinned moved from class `ambient` to `incident`, and
 * migration 0197 rewrites the value an existing database seeded under the old
 * class. Both literals in it must be what the seeder stores for each class
 * (service.ts seeds through resolveChannels), so they are checked against the
 * resolver rather than typed twice.
 */
const category = ALL_CATEGORIES.find((c) => c.id === 'admin.tenant_auto_repinned');

const seeded = (cls: NotificationClass): string[] => [...resolveChannels({
  cls,
  audience: category?.audience === 'admin' ? 'platform_admin' : 'tenant_admin',
  reportsOn: category?.reportsOn,
  tenantScoped: category?.audience !== 'admin',
}).channels];

describe('admin.tenant_auto_repinned channels', () => {
  it('is an incident, like its sibling admin.tenant_storage_failover', () => {
    expect(category?.cls).toBe('incident');
    expect(ALL_CATEGORIES.find((c) => c.id === 'admin.tenant_storage_failover')?.cls).toBe('incident');
  });

  it('reaches the operator off the panel — email and ntfy', () => {
    expect(seeded('incident')).toEqual(expect.arrayContaining(['in_app', 'email', 'ntfy']));
  });

  it('migration 0197 sets what the seeder stores now, only where it stored the old value', () => {
    const sql = readFileSync(
      new URL('../../../db/migrations/0197_tenant_auto_repinned_incident_channels.sql', import.meta.url),
      'utf8',
    );
    const arrays = [...sql.matchAll(/ARRAY\[([^\]]*)\]/g)]
      .map((m) => [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]));
    expect(arrays).toEqual([seeded('incident'), seeded('ambient')]);
  });
});
