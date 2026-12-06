/**
 * "Running again", in the shape the outage was reported. Production, a server
 * outage of about two hours: four tenants got five per-tenant recovery notices
 * saying "after 1-2 min", because the server's return had changed the
 * episodes' reason and restarted their clock.
 */
import { describe, expect, it } from 'vitest';
import { dueRecoveryGroups, recoveryNotice, RECOVERY_BATCH_WAIT_MS, type PendingRecovery } from './workload-recovery.js';

const T0 = Date.parse('2026-01-05T16:42:00Z');
const at = (m: number) => new Date(T0 + m * 60_000).toISOString();
const row = (tenant: string, workload: string, backAt: number, group = 'node:node-d'): PendingRecovery => ({
  tenantId: `id-${tenant}`, tenantName: tenant, workload, group, since: at(0), clearedAt: at(backAt),
});

describe('dueRecoveryGroups', () => {
  it('waits while an announced episode of the group is still down', () => {
    const due = dueRecoveryGroups([row('Kay', 'website', 120)], new Set(['node:node-d']), T0 + 121 * 60_000);
    expect(due.size).toBe(0);
  });

  it('announces a group once nothing in it is down', () => {
    const due = dueRecoveryGroups([row('Kay', 'website', 120), row('Kay', 'moodle', 121)], new Set(), T0 + 122 * 60_000);
    expect([...due.keys()]).toEqual(['node:node-d']);
    expect(due.get('node:node-d')).toHaveLength(2);
  });

  it('announces what is back once the first recovery has waited the batch time', () => {
    const now = T0 + 120 * 60_000 + RECOVERY_BATCH_WAIT_MS;
    expect(dueRecoveryGroups([row('Kay', 'website', 120)], new Set(['node:node-d']), now).size).toBe(1);
    expect(dueRecoveryGroups([row('Kay', 'website', 120)], new Set(['node:node-d']), now - 1).size).toBe(0);
  });

  it('a still-down episode of another group holds nothing', () => {
    const due = dueRecoveryGroups([row('Kay', 'website', 120, 'tenant:id-Kay')], new Set(['node:node-d']), T0 + 121 * 60_000);
    expect([...due.keys()]).toEqual(['tenant:id-Kay']);
  });
});

describe('recoveryNotice', () => {
  it('★ one notice for the server group, the whole downtime, one tenant copy each', () => {
    const n = recoveryNotice('node:node-d', [
      row('Global Edge', 'website', 119), row('Global Edge', 'moodle-app', 120), row('KAYEC', 'nextcloud', 120),
    ]);
    expect(n.subject).toBe('Tenants pinned to node-d');
    expect(n.lines).toEqual(['Global Edge: website, moodle-app', 'KAYEC: nextcloud']);
    expect(n.downMinutes).toBe(120);
    expect(n.downSince).toBe(at(0));
    expect(n.tenants.map((t) => [t.tenantId, t.workloads])).toEqual([
      ['id-Global Edge', ['website', 'moodle-app']], ['id-KAYEC', ['nextcloud']],
    ]);
  });

  it('★ a relapse within the hour reports the time down, not the time it ran in between', () => {
    // Lab DEV: refused 2.5 min, ran 4 min, refused 9.5 min; "running again after 16 min".
    const n = recoveryNotice('tenant:id-Kay', [{ ...row('Kay', 'e2e-quota', 16, 'tenant:id-Kay'), upSeconds: 240 }]);
    expect(n.downMinutes).toBe(12);
    expect(n.downSince).toBe(at(0));
  });

  it('a group counts only the time ALL of it ran: one relapse does not shorten an outage the rest sat through', () => {
    const n = recoveryNotice('node:node-d', [
      { ...row('Kay', 'website', 120), upSeconds: 30 * 60 }, row('Kay', 'moodle', 120),
    ]);
    expect(n.downMinutes).toBe(120);
  });

  it('a tenant group lists workloads under the tenant name', () => {
    const n = recoveryNotice('tenant:id-Kay', [row('Kay', 'website', 30, 'tenant:id-Kay')]);
    expect(n.subject).toBe('Kay');
    expect(n.lines).toEqual(['website']);
  });

  it('a later batch of the same group gets its own dedupe key; the same batch the same one', () => {
    const a = recoveryNotice('node:node-d', [row('Kay', 'website', 120)]);
    const b = recoveryNotice('node:node-d', [row('Kay', 'moodle', 140)]);
    expect(a.dedupeKey).not.toBe(b.dedupeKey);
    expect(recoveryNotice('node:node-d', [row('Kay', 'website', 120)]).dedupeKey).toBe(a.dedupeKey);
    expect(a.dedupeKey.length).toBeLessThanOrEqual(128);
  });
});
