import { describe, it, expect, vi } from 'vitest';
import { assertStorageShrinkAllowed, growFollowerVolumes, toMib, type PlanStorageFollower } from './storage-cascade.js';

const follower = (i: number, status = 'active'): PlanStorageFollower => ({ id: `t${i}`, name: `Tenant ${i}`, status });

describe('toMib', () => {
  it('compares plan sizes the way the tenant update does, in MiB', () => {
    expect(toMib('3')).toBe(3072);
    expect(toMib('3.00')).toBe(toMib(3));
    expect(toMib('2.44')).toBe(2499);
  });
});

describe('assertStorageShrinkAllowed', () => {
  it('lets a larger size through', () => {
    expect(() => assertStorageShrinkAllowed('2.00', '3', [follower(1)], false)).not.toThrow();
  });

  it('lets a smaller size through when no tenant follows the plan', () => {
    expect(() => assertStorageShrinkAllowed('3.00', '2', [], false)).not.toThrow();
  });

  it('lets a smaller size through when the tenants keep theirs', () => {
    expect(() => assertStorageShrinkAllowed('3.00', '2', [follower(1)], true)).not.toThrow();
  });

  it('refuses a smaller size while tenants follow the plan, naming them', () => {
    let err: unknown;
    try { assertStorageShrinkAllowed('3.00', '2', [follower(1), follower(2)], false); } catch (e) { err = e; }
    expect(err).toMatchObject({
      code: 'PLAN_STORAGE_SHRINK_AFFECTS_TENANTS',
      status: 409,
      details: { tenantCount: 2, currentGi: 3, targetGi: 2, tenants: [{ id: 't1', name: 'Tenant 1' }, { id: 't2', name: 'Tenant 2' }] },
    });
    expect((err as Error).message).toMatch(/^2 tenants on this plan have 3 GiB/);
    expect((err as { remediation?: string }).remediation).toMatch(/keep_tenant_storage: true/);
  });

  it('says "has" for one tenant and names at most 20', () => {
    let one: unknown;
    try { assertStorageShrinkAllowed('3', '2', [follower(1)], false); } catch (e) { one = e; }
    expect((one as Error).message).toMatch(/^1 tenant on this plan has 3 GiB/);
    let many: { details?: { tenantCount: number; tenants: unknown[] } } | undefined;
    try {
      assertStorageShrinkAllowed('3', '2', Array.from({ length: 25 }, (_, i) => follower(i)), false);
    } catch (e) { many = e as typeof many; }
    expect(many?.details?.tenantCount).toBe(25);
    expect(many?.details?.tenants).toHaveLength(20);
  });
});

describe('growFollowerVolumes', () => {
  it('starts a grow per tenant, skips archived ones, and reports the ones that did not start', async () => {
    const start = vi.fn(async (id: string) => {
      if (id === 't3') throw new Error('another storage operation is running');
      return {};
    });
    const res = await growFollowerVolumes([follower(1), follower(2, 'archived'), follower(3), follower(4, 'suspended')], start);
    expect(start.mock.calls.map((c) => c[0])).toEqual(['t1', 't3', 't4']);
    expect(res).toEqual({
      grown: 2,
      failed: [{ tenantId: 't3', name: 'Tenant 3', reason: 'another storage operation is running' }],
    });
  });

  it('does not count a volume that was already big enough', async () => {
    const res = await growFollowerVolumes([follower(1), follower(2)], async (id) => (id === 't2' ? { noop: true } : {}));
    expect(res).toEqual({ grown: 1, failed: [] });
  });
});
