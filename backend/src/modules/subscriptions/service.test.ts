import { describe, it, expect, vi } from 'vitest';

// Phase 4: stub the notification helpers so the service tests don't
// cascade into the real dispatcher (which would consume db.select
// calls and break the carefully ordered fakes in this file).
const notifyChangedMock = vi.fn().mockResolvedValue(undefined);
const notifyRenewedMock = vi.fn().mockResolvedValue(undefined);
vi.mock('../notifications/events.js', () => ({
  notifyTenantSubscriptionChanged: (...args: unknown[]) => notifyChangedMock(...args),
  notifyTenantSubscriptionRenewed: (...args: unknown[]) => notifyRenewedMock(...args),
}));

// getSettings hits the DB on a cold cache, which would consume the carefully
// sequenced select() fakes below. Mock it so it returns a fixed system flag
// (custom deployments enabled) without touching the mock db.
const getSettingsMock = vi.fn().mockResolvedValue({ customDeploymentsEnabled: true });
vi.mock('../system-settings/service.js', () => ({
  getSettings: (...args: unknown[]) => getSettingsMock(...args),
}));

// The column writes, quota, storage and lifecycle all belong to the tenant
// update; these tests check what the subscription layer hands it.
const updateTenantMock = vi.fn().mockResolvedValue({});
vi.mock('../tenants/service.js', () => ({
  updateTenant: (...args: unknown[]) => updateTenantMock(...args),
}));

const { getSubscription, updateSubscription, isCustomContainersAllowedByPlan } = await import('./service.js');
const { ApiError } = await import('../../shared/errors.js');

function createMockDb(tenantResult: unknown[] = [], planResult: unknown[] = []) {
  let selectCallCount = 0;

  const whereFn = vi.fn().mockImplementation(() => {
    selectCallCount++;
    // First select: tenants table. Second select: hostingPlans table.
    if (selectCallCount % 2 === 1) return Promise.resolve(tenantResult);
    return Promise.resolve(planResult);
  });
  const fromFn = vi.fn().mockReturnValue({ where: whereFn });
  const selectFn = vi.fn().mockReturnValue({ from: fromFn });

  const updateWhere = vi.fn().mockResolvedValue(undefined);
  const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
  const updateFn = vi.fn().mockReturnValue({ set: updateSet });

  return {
    select: selectFn,
    update: updateFn,
    _updateFn: updateFn,
    _updateSet: updateSet,
  } as unknown as Parameters<typeof getSubscription>[0] & {
    _updateFn: ReturnType<typeof vi.fn>;
    _updateSet: ReturnType<typeof vi.fn>;
  };
}

describe('getSubscription', () => {
  it('should throw TENANT_NOT_FOUND when tenant missing', async () => {
    const db = createMockDb([], []);

    await expect(getSubscription(db, 'missing')).rejects.toThrow(ApiError);
    await expect(getSubscription(db, 'missing')).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
      status: 404,
    });
  });

  it('should return subscription with plan when found', async () => {
    const tenant = {
      id: 'c1',
      planId: 'p1',
      status: 'active',
      subscriptionExpiresAt: new Date('2027-01-01'),
      createdAt: new Date('2026-01-01'),
    };
    const plan = { id: 'p1', name: 'Basic', code: 'basic' };

    const db = createMockDb([tenant], [plan]);
    const result = await getSubscription(db, 'c1');

    expect(result.tenant_id).toBe('c1');
    expect(result.plan).toEqual(plan);
    expect(result.status).toBe('active');
  });

  it('should return null plan when no plan found', async () => {
    const tenant = {
      id: 'c1',
      planId: 'p1',
      status: 'active',
      subscriptionExpiresAt: null,
      createdAt: new Date('2026-01-01'),
    };

    const db = createMockDb([tenant], []);
    const result = await getSubscription(db, 'c1');

    expect(result.plan).toBeNull();
  });

  it('effective allowCustomContainers = system AND (override ?? plan)', async () => {
    getSettingsMock.mockResolvedValue({ customDeploymentsEnabled: true });
    const base = { id: 'c1', planId: 'p1', status: 'active', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01') };

    // plan allows, no override → true
    let r = await getSubscription(createMockDb([{ ...base, allowCustomContainersOverride: null }], [{ id: 'p1', allowCustomContainers: true }]), 'c1');
    expect(r.allowCustomContainers).toBe(true);

    // plan disallows, no override → false
    r = await getSubscription(createMockDb([{ ...base, allowCustomContainersOverride: null }], [{ id: 'p1', allowCustomContainers: false }]), 'c1');
    expect(r.allowCustomContainers).toBe(false);

    // plan disallows, override TRUE → true (per-tenant grant)
    r = await getSubscription(createMockDb([{ ...base, allowCustomContainersOverride: true }], [{ id: 'p1', allowCustomContainers: false }]), 'c1');
    expect(r.allowCustomContainers).toBe(true);

    // plan allows, override FALSE → false (per-tenant revoke)
    r = await getSubscription(createMockDb([{ ...base, allowCustomContainersOverride: false }], [{ id: 'p1', allowCustomContainers: true }]), 'c1');
    expect(r.allowCustomContainers).toBe(false);
  });

  it('system-wide kill-switch OFF forces allowCustomContainers false even when plan+override allow', async () => {
    getSettingsMock.mockResolvedValueOnce({ customDeploymentsEnabled: false });
    const tenant = { id: 'c1', planId: 'p1', status: 'active', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01'), allowCustomContainersOverride: true };
    const r = await getSubscription(createMockDb([tenant], [{ id: 'p1', allowCustomContainers: true }]), 'c1');
    expect(r.allowCustomContainers).toBe(false);
  });
});

describe('isCustomContainersAllowedByPlan', () => {
  // NOTE: this function SELECTs projected aliases — tenant `{ planId, override }`
  // and plan `{ allow }` — so the mock rows use those alias keys, not the
  // full-column names (the mock db returns rows verbatim, no projection).
  it('resolves override ?? plan (NOT including the system kill-switch)', async () => {
    // override null → inherit plan (true)
    let ok = await isCustomContainersAllowedByPlan(createMockDb([{ planId: 'p1', override: null }], [{ allow: true }]), 'c1');
    expect(ok).toBe(true);

    // override null → inherit plan (false)
    ok = await isCustomContainersAllowedByPlan(createMockDb([{ planId: 'p1', override: null }], [{ allow: false }]), 'c1');
    expect(ok).toBe(false);

    // override FALSE beats plan true
    ok = await isCustomContainersAllowedByPlan(createMockDb([{ planId: 'p1', override: false }], [{ allow: true }]), 'c1');
    expect(ok).toBe(false);

    // override TRUE beats plan false
    ok = await isCustomContainersAllowedByPlan(createMockDb([{ planId: 'p1', override: true }], [{ allow: false }]), 'c1');
    expect(ok).toBe(true);
  });

  it('missing plan row → treated as not allowed', async () => {
    const ok = await isCustomContainersAllowedByPlan(createMockDb([{ planId: 'p1', override: null }], []), 'c1');
    expect(ok).toBe(false);
  });
});

describe('updateSubscription', () => {
  it('should throw TENANT_NOT_FOUND when tenant missing', async () => {
    const db = createMockDb([], []);

    await expect(updateSubscription(db, 'missing', { plan_id: 'p2' })).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
    });
  });

  it('should update plan_id', async () => {
    const tenant = {
      id: 'c1',
      name: 'Acme',
      planId: 'p1',
      status: 'active',
      subscriptionExpiresAt: null,
      createdAt: new Date('2026-01-01'),
    };
    const plan = { id: 'p2', name: 'Pro' };
    const oldPlan = { id: 'p1', name: 'Free' };

    // Phase 4: updateSubscription now also queries old + new plan
    // names for the subscription.changed notification payload before
    // the final getSubscription. Sequence:
    //   1. select tenant (pre-update snapshot)
    //   2. update
    //   3. select oldPlan
    //   4. select newPlan
    //   5. select tenant (getSubscription)
    //   6. select plan (getSubscription)
    let selectCallCount = 0;
    const results = [tenant, oldPlan, plan, tenant, plan];

    const whereFn = vi.fn().mockImplementation(() => {
      const result = results[selectCallCount] ?? [];
      selectCallCount++;
      return Promise.resolve([result]);
    });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const updateFn = vi.fn().mockReturnValue({ set: updateSet });

    const db = {
      select: selectFn,
      update: updateFn,
    } as unknown as Parameters<typeof getSubscription>[0];

    updateTenantMock.mockClear();
    const result = await updateSubscription(db, 'c1', { plan_id: 'p2' }, { triggeredByUserId: 'u1' });
    expect(result.tenant_id).toBe('c1');
    // Through the tenant update (quota, storage), never a column write here.
    expect(updateFn).not.toHaveBeenCalled();
    expect(updateTenantMock).toHaveBeenCalledWith(db, 'c1', { plan_id: 'p2' }, {
      triggeredByUserId: 'u1',
      suppressTenantNotification: false,
    });
  });

  it('fires subscription.changed when plan_id changes', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'active', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01') };
    const oldPlan = { id: 'p1', name: 'Free' };
    const newPlan = { id: 'p2', name: 'Pro' };
    let i = 0;
    const results: unknown[] = [tenant, oldPlan, newPlan, tenant, newPlan];
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve([results[i++]]));
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const updateFn = vi.fn().mockReturnValue({ set: () => ({ where: () => Promise.resolve(undefined) }) });
    const db = { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateSubscription>[0];

    notifyChangedMock.mockClear();
    notifyRenewedMock.mockClear();
    await updateSubscription(db, 'c1', { plan_id: 'p2' });
    expect(notifyChangedMock).toHaveBeenCalledTimes(1);
    expect(notifyChangedMock).toHaveBeenCalledWith(expect.anything(), 'c1', expect.objectContaining({
      tenantName: 'Acme', oldPlanName: 'Free', newPlanName: 'Pro',
    }));
    expect(notifyRenewedMock).not.toHaveBeenCalled();
  });

  it('fires subscription.renewed when expires_at advances', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'active', subscriptionExpiresAt: new Date('2026-06-01T00:00:00Z'), createdAt: new Date('2026-01-01') };
    const plan = { id: 'p1', name: 'Free' };
    let i = 0;
    const results: unknown[] = [tenant, tenant, plan];
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve([results[i++]]));
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const updateFn = vi.fn().mockReturnValue({ set: () => ({ where: () => Promise.resolve(undefined) }) });
    const db = { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateSubscription>[0];

    notifyChangedMock.mockClear();
    notifyRenewedMock.mockClear();
    await updateSubscription(db, 'c1', { subscription_expires_at: '2026-12-01T00:00:00Z' });
    expect(notifyRenewedMock).toHaveBeenCalledTimes(1);
    expect(notifyRenewedMock).toHaveBeenCalledWith(expect.anything(), 'c1', expect.objectContaining({
      tenantName: 'Acme', newExpiresAt: '2026-12-01T00:00:00.000Z',
    }));
    expect(notifyChangedMock).not.toHaveBeenCalled();
  });

  it('does NOT fire renewed when expires_at moves BACKWARDS', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'active', subscriptionExpiresAt: new Date('2026-12-01T00:00:00Z'), createdAt: new Date('2026-01-01') };
    const plan = { id: 'p1', name: 'Free' };
    let i = 0;
    const results: unknown[] = [tenant, tenant, plan];
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve([results[i++]]));
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const updateFn = vi.fn().mockReturnValue({ set: () => ({ where: () => Promise.resolve(undefined) }) });
    const db = { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateSubscription>[0];

    notifyRenewedMock.mockClear();
    await updateSubscription(db, 'c1', { subscription_expires_at: '2026-06-01T00:00:00Z' });
    expect(notifyRenewedMock).not.toHaveBeenCalled();
  });

  it('should skip update when no fields provided', async () => {
    const tenant = {
      id: 'c1',
      planId: 'p1',
      status: 'active',
      subscriptionExpiresAt: null,
      createdAt: new Date('2026-01-01'),
    };
    const plan = { id: 'p1', name: 'Basic' };

    const db = createMockDb([tenant], [plan]);
    // Access the inner _updateFn for verification
    const updateFn = (db as unknown as { _updateFn: ReturnType<typeof vi.fn> })._updateFn;

    updateTenantMock.mockClear();
    await updateSubscription(db, 'c1', { notes: 'memo only' });
    expect(updateFn).not.toHaveBeenCalled();
    expect(updateTenantMock).not.toHaveBeenCalled();
  });

  function dbForTenant(tenant: Record<string, unknown>, plan: Record<string, unknown>) {
    const results: unknown[] = [tenant, tenant, plan];
    let i = 0;
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve([results[i++]]));
    return {
      select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereFn }) }),
      update: vi.fn(),
    } as unknown as Parameters<typeof updateSubscription>[0];
  }

  it('hands a status change to the tenant lifecycle, with the operator\'s notify choice', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'active', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01') };
    updateTenantMock.mockClear();
    await updateSubscription(dbForTenant(tenant, { id: 'p1' }), 'c1', { status: 'suspended', notify_tenant: false });
    expect(updateTenantMock).toHaveBeenCalledWith(expect.anything(), 'c1', { status: 'suspended' }, {
      triggeredByUserId: null,
      suppressTenantNotification: true,
    });
  });

  it('passes a confirmed shrink through and answers with the resize operation', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'active', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01') };
    const results: unknown[] = [tenant, { id: 'p1', name: 'Big' }, { id: 'p2', name: 'Small' }, tenant, { id: 'p2' }];
    let i = 0;
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve([results[i++]]));
    const db = { select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereFn }) }) } as unknown as Parameters<typeof updateSubscription>[0];
    updateTenantMock.mockClear();
    updateTenantMock.mockResolvedValueOnce({ storageShrinkOperationId: 'op-1' });

    const result = await updateSubscription(db, 'c1', { plan_id: 'p2', confirm_destructive_shrink: true });
    expect(updateTenantMock).toHaveBeenCalledWith(db, 'c1', { plan_id: 'p2', confirm_destructive_shrink: true }, expect.anything());
    expect(result.storage_operation_id).toBe('op-1');
  });

  it('answers with the operation a status change started, not only a resize', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'suspended', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01') };
    updateTenantMock.mockResolvedValueOnce({ storageArchiveOperationId: 'op-archive' });
    const result = await updateSubscription(dbForTenant(tenant, { id: 'p1' }), 'c1', { status: 'archived' });
    expect(result.storage_operation_id).toBe('op-archive');
  });

  it('tells the tenant nothing when the tenant update refuses the change', async () => {
    const tenant = { id: 'c1', name: 'Acme', planId: 'p1', status: 'active', subscriptionExpiresAt: null, createdAt: new Date('2026-01-01') };
    notifyChangedMock.mockClear();
    updateTenantMock.mockRejectedValueOnce(new ApiError('STORAGE_RESIZE_REQUIRED', 'Shrinking storage is destructive', 409));

    await expect(updateSubscription(dbForTenant(tenant, { id: 'p1' }), 'c1', { plan_id: 'p2' }))
      .rejects.toMatchObject({ code: 'STORAGE_RESIZE_REQUIRED', status: 409 });
    expect(notifyChangedMock).not.toHaveBeenCalled();
  });
});

describe('do not inform the tenant', () => {
  /** Same shape as the plan-change test above: tenant, oldPlan, newPlan, … */
  function dbForPlanChange() {
    const tenant = { id: 'c1', name: 'Example Ltd', planId: 'p1', subscriptionExpiresAt: null };
    const results: unknown[] = [tenant, { id: 'p1', name: 'Basic' }, { id: 'p2', name: 'Pro' }, tenant, { id: 'p2', name: 'Pro' }];
    let i = 0;
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve([results[i++]]));
    const selectFn = vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereFn }) });
    const updateFn = vi.fn().mockReturnValue({ set: () => ({ where: () => Promise.resolve(undefined) }) });
    return { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateSubscription>[0];
  }

  it('sends nothing when the operator unticks it', async () => {
    // Operator requirement: correcting a mistyped renewal date
    // should not mail the customer about it.
    notifyChangedMock.mockClear();
    notifyRenewedMock.mockClear();
    await updateSubscription(dbForPlanChange(), 'c1', { plan_id: 'p2', notify_tenant: false });
    expect(notifyChangedMock).not.toHaveBeenCalled();
    expect(notifyRenewedMock).not.toHaveBeenCalled();
  });

  it('still notifies when the flag is ABSENT — an old client must not silence it', async () => {
    // Positive control and compatibility guarantee in one: a client predating
    // the field sends nothing, and "nothing" has to keep meaning "tell them".
    notifyChangedMock.mockClear();
    await updateSubscription(dbForPlanChange(), 'c1', { plan_id: 'p2' });
    expect(notifyChangedMock).toHaveBeenCalledTimes(1);
  });

  it('notifies when the operator explicitly leaves it ticked', async () => {
    notifyChangedMock.mockClear();
    await updateSubscription(dbForPlanChange(), 'c1', { plan_id: 'p2', notify_tenant: true });
    expect(notifyChangedMock).toHaveBeenCalledTimes(1);
  });
});
