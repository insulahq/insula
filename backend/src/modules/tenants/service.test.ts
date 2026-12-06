import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock the system-settings module so each createTenant call gets a
// deterministic timezone fallback without relying on the real module's
// in-memory cache (which leaks across test cases).
vi.mock('../system-settings/service.js', () => ({
  getSettings: vi.fn().mockResolvedValue({ id: 'system', timezone: 'UTC', platformName: 'X', apiRateLimit: 100 }),
}));

// bcrypt at cost 12 is ~400-550ms PER CALL on this hardware, and `createTenant`
// hashes the auto-created tenant login's password on every path. Seven
// createTenant tests in this file paid ~3.5s of pure CPU for a hash no assertion
// here ever looks at — and CPU is exactly what is scarce when 20 vitest workers
// run at once, which is when this file was timing out. Production cost stays 12.
vi.mock('bcrypt', () => ({
  default: {
    hash: vi.fn().mockResolvedValue('$2b$12$test-hash-not-asserted-on'),
    compare: vi.fn().mockResolvedValue(true),
  },
}));

// ── The shrink pre-flight's three dynamic imports ───────────────────────────
//
// `updateTenant`'s destructive-shrink branch dry-runs the resize through
// `resolveSnapshotStoreForClass` → `resizeDryRunMib`, both of which need a real
// kube apiserver. Unmocked in a unit test there is none, so every call spent
// ~4.5 SECONDS on connect attempts before failing — against sibling tests that
// run in 0-15ms. That is a wall-clock dependency: under a loaded 20-worker pool
// it crosses the 15s testTimeout and the file flakes.
//
// It also meant the shrink test passed for the wrong reason. The pre-flight
// *failed*, `catch` swallowed it, and the assertion ("does not throw
// STORAGE_RESIZE_REQUIRED") held — so the test would have stayed green if the
// entire dry-run had been deleted. Mocking it makes the path succeed, which is
// both instant and assertable.
const mockResolveSnapshotStore = vi.fn();
const mockResizeDryRunMib = vi.fn();
vi.mock('../storage-lifecycle/snapshot-store.js', () => ({
  resolveSnapshotStoreForClass: (...args: unknown[]) => mockResolveSnapshotStore(...args),
}));
vi.mock('../storage-lifecycle/service.js', () => ({
  resizeDryRunMib: (...args: unknown[]) => mockResizeDryRunMib(...args),
  resizeTenant: vi.fn().mockResolvedValue(undefined),
  archiveTenant: vi.fn().mockResolvedValue(undefined),
  restoreArchivedTenant: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../k8s-provisioner/k8s-client.js', () => ({
  createK8sClients: vi.fn(() => ({})),
}));
// `applyResourceQuota` fires on ANY limits change and talks to the apiserver;
// its failure is swallowed, so unmocked it only ever contributed latency.
vi.mock('../k8s-provisioner/service.js', () => ({
  applyResourceQuota: vi.fn().mockResolvedValue(undefined),
  runProvisionNamespace: vi.fn().mockResolvedValue(undefined),
  PROVISION_STEPS: [],
  buildStepsLog: vi.fn(() => []),
  mirrorProvisioningToTaskTracker: vi.fn().mockResolvedValue(undefined),
}));

beforeEach(() => {
  // Default: a store is assigned and the shrink fits. Individual tests
  // override to drive the rejection paths.
  mockResolveSnapshotStore.mockReset().mockResolvedValue({ store: { kind: 'test' } });
  mockResizeDryRunMib.mockReset().mockResolvedValue({ willFit: true });
});

import { createTenant, getTenantById, getTenantDetail, listTenants, resolveUserDisplayName, updateTenant, deleteTenant } from './service.js';
import { ApiError } from '../../shared/errors.js';

/** The tenant's lock (tenant-lock.ts) is a lease row: here it is always free. */
const leaseFree = () => vi.fn().mockResolvedValue({ rows: [{ setting_key: 'lease' }] });

// Helper to build a chainable mock db
function createMockDb(overrides: {
  selectResult?: unknown[];
  insertResult?: unknown;
  updateResult?: unknown;
  deleteResult?: unknown;
} = {}) {
  const { selectResult = [], insertResult = undefined, updateResult = undefined, deleteResult = undefined } = overrides;

  const whereFn = vi.fn().mockResolvedValue(selectResult);
  const fromFn = vi.fn().mockReturnValue({ where: whereFn, orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(selectResult) }) });
  const selectFn = vi.fn().mockReturnValue({ from: fromFn });

  const insertValues = vi.fn().mockResolvedValue(insertResult);
  const insertFn = vi.fn().mockReturnValue({ values: insertValues });

  const updateWhere = vi.fn().mockResolvedValue(updateResult);
  const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
  const updateFn = vi.fn().mockReturnValue({ set: updateSet });

  const deleteWhere = vi.fn().mockResolvedValue(deleteResult);
  const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

  return {
    select: selectFn,
    insert: insertFn,
    update: updateFn,
    delete: deleteFn,
    execute: leaseFree(),
    _whereFn: whereFn,
  } as unknown as Parameters<typeof createTenant>[0] & { _whereFn: ReturnType<typeof vi.fn> };
}

describe('getTenantById', () => {
  it('should return tenant when found', async () => {
    const tenant = { id: 'c1', name: 'Acme' };
    const db = createMockDb({ selectResult: [tenant] });

    const result = await getTenantById(db, 'c1');
    // toTenantResponse() reshapes the row: adds nested billingAddress
    // (null when any of the four billing_* columns is unset).
    expect(result).toEqual({ ...tenant, billingAddress: null });
  });

  it('should throw TENANT_NOT_FOUND when not found', async () => {
    const db = createMockDb({ selectResult: [] });

    await expect(getTenantById(db, 'missing')).rejects.toThrow(ApiError);
    await expect(getTenantById(db, 'missing')).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
      status: 404,
    });
  });
});

/**
 * A db whose successive `select()` calls answer with successive results —
 * enough for reads that issue a fixed sequence of selects. Every chain shape
 * used by the reads under test (`where`, `where().limit`, `leftJoin().where()
 * .orderBy().limit`) resolves to that call's result.
 */
function sequencedSelectDb(results: unknown[][]) {
  let call = 0;
  const calls: Array<{ leftJoined: boolean; selection: unknown }> = [];
  const select = vi.fn((selection?: unknown) => {
    const result = results[call] ?? [];
    call += 1;
    const record = { leftJoined: false, selection };
    calls.push(record);
    const terminal = Object.assign(Promise.resolve(result), {
      limit: vi.fn().mockResolvedValue(result),
      orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(result) }),
    });
    const chain = {
      where: vi.fn().mockReturnValue(terminal),
      leftJoin: vi.fn(() => {
        record.leftJoined = true;
        return chain;
      }),
    };
    return { from: vi.fn().mockReturnValue(chain) };
  });
  return { db: { select } as unknown as Parameters<typeof createTenant>[0], calls };
}

describe('getTenantDetail — Created By as a person', () => {
  it('adds the creating user\'s full name', async () => {
    const { db } = sequencedSelectDb([
      [{ id: 'c1', name: 'Acme', createdBy: 'u1' }],
      [{ fullName: 'Ada Lovelace', email: 'ada@example.test' }],
    ]);
    const result = await getTenantDetail(db, 'c1');
    expect(result).toMatchObject({ id: 'c1', createdBy: 'u1', createdByName: 'Ada Lovelace' });
  });

  it('falls back to the email when the name is blank', async () => {
    const { db } = sequencedSelectDb([[{ fullName: '   ', email: 'ops@example.test' }]]);
    await expect(resolveUserDisplayName(db, 'u1')).resolves.toBe('ops@example.test');
  });

  it('is null when the creator is not a user (system process, or deleted)', async () => {
    const { db: noUser } = sequencedSelectDb([[]]);
    await expect(resolveUserDisplayName(noUser, 'system')).resolves.toBeNull();

    // Unset never queries at all.
    const { db: unset, calls } = sequencedSelectDb([]);
    await expect(resolveUserDisplayName(unset, null)).resolves.toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('still 404s for a missing tenant', async () => {
    const { db } = sequencedSelectDb([[]]);
    await expect(getTenantDetail(db, 'missing')).rejects.toMatchObject({ code: 'TENANT_NOT_FOUND' });
  });
});

describe('listTenants — the Plan column', () => {
  it('joins the plan and returns its name on every row', async () => {
    const rows = [
      { id: 't1', name: 'A', createdAt: new Date('2026-01-01'), planName: 'Starter' },
      { id: 't2', name: 'B', createdAt: new Date('2026-01-02'), planName: null },
    ];
    const { db, calls } = sequencedSelectDb([rows, [{ count: 2 }]]);
    const result = await listTenants(db, { limit: 20 });

    expect(result.data.map((r) => r.planName)).toEqual(['Starter', null]);
    expect(result.pagination.total_count).toBe(2);
    // The rows query is the joined one, and it selects a planName column.
    expect(calls[0].leftJoined).toBe(true);
    expect(Object.keys(calls[0].selection as Record<string, unknown>)).toContain('planName');
  });
});

/**
 * Drive a full `createTenant` against the chainable-mock db and hand
 * back every row it tried to insert, in order: [0] the tenants row,
 * [1] the auto-provisioned tenant_admin users row.
 *
 * Select results fire in the order the service issues them:
 *   1. plan validation  2. region validation
 *   3. created-tenant read-back  4. existing-user check (empty = free)
 */
async function runCreateTenant(
  input: Parameters<typeof createTenant>[1],
): Promise<{ insertValuesCalls: Array<Record<string, unknown>> }> {
  const selects: unknown[][] = [
    [{ id: 'plan' }],
    [{ id: 'region' }],
    [{ id: 'c-new', name: input.name, timezone: 'UTC' }],
    [],
  ];
  const makeWhereResult = () => {
    const value = selects.shift() ?? [];
    const promise = Promise.resolve(value);
    (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
    return promise;
  };
  const whereFn = vi.fn().mockImplementation(makeWhereResult);
  const fromFn = vi.fn().mockReturnValue({ where: whereFn });
  const selectFn = vi.fn().mockReturnValue({ from: fromFn });

  const insertValuesCalls: Array<Record<string, unknown>> = [];
  const insertValues = vi.fn((row: Record<string, unknown>) => {
    insertValuesCalls.push(row);
    return Promise.resolve(undefined);
  });
  const insertFn = vi.fn().mockReturnValue({ values: insertValues });

  const db = {
    select: selectFn,
    insert: insertFn,
  } as unknown as Parameters<typeof createTenant>[0];

  await createTenant(db, input, 'creator');

  // Guard against a silently short-circuited create: if the service
  // bailed before the users insert, every assertion on
  // `insertValuesCalls[1]` would read `undefined` and vacuously pass.
  if (insertValuesCalls.length < 2) {
    throw new Error(
      `createTenant inserted ${insertValuesCalls.length} row(s); expected the tenant row AND the tenant_admin user row`,
    );
  }
  return { insertValuesCalls };
}

describe('createTenant', () => {
  it('applies the system default timezone when input does not specify one', async () => {
    // Selects fire in order:
    //   1. plan validation     → return [planRow] (must exist)
    //   2. region validation   → return [regionRow]
    //   3. systemSettings      → return [systemDefault]
    //   4. created tenant read → return [createdTenant]
    //   5. existing-user check → return []  (no conflict)
    // getSettings is mocked at the module level → returns 'UTC'.
    const createdTenant = { id: 'c-new', name: 'NC', timezone: 'UTC' };
    const selects: unknown[][] = [[{ id: 'plan' }], [{ id: 'region' }], [createdTenant], []];
    // The new validation chains end with `.limit(1)` while older sites
    // resolve directly off `.where(...)`. Make the where-result both a
    // Promise (thenable) AND carry a `.limit()` that returns the same
    // value, so both shapes work.
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const insertValuesCalls: Array<Record<string, unknown>> = [];
    const insertValues = vi.fn((row: Record<string, unknown>) => {
      insertValuesCalls.push(row);
      return Promise.resolve(undefined);
    });
    const insertFn = vi.fn().mockReturnValue({ values: insertValues });

    const db = {
      select: selectFn,
      insert: insertFn,
    } as unknown as Parameters<typeof createTenant>[0];

    await createTenant(db, {
      name: 'NC',
      primary_email: 'admin@nc.com',
      contact_name: 'Test Contact',
      phone_e164: '+14155552671',
      billing_address: { street_address: '123 Main St', postal_address: 'PO Box 1', city: 'SF', country: 'US' },
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
    }, 'creator');

    const tenantRow = insertValuesCalls[0];
    expect(tenantRow.timezone).toBe('UTC');
  });

  it('keeps explicit timezone input when provided', async () => {
    const createdTenant = { id: 'c-new', name: 'NC', timezone: 'America/Los_Angeles' };
    const selects: unknown[][] = [[{ id: 'plan' }], [{ id: 'region' }], [createdTenant], []];
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const insertValuesCalls: Array<Record<string, unknown>> = [];
    const insertValues = vi.fn((row: Record<string, unknown>) => {
      insertValuesCalls.push(row);
      return Promise.resolve(undefined);
    });
    const insertFn = vi.fn().mockReturnValue({ values: insertValues });

    const db = {
      select: selectFn,
      insert: insertFn,
    } as unknown as Parameters<typeof createTenant>[0];

    await createTenant(db, {
      name: 'NC',
      primary_email: 'admin@nc.com',
      contact_name: 'Test Contact',
      phone_e164: '+14155552671',
      billing_address: { street_address: '123 Main St', postal_address: 'PO Box 1', city: 'SF', country: 'US' },
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
      timezone: 'America/Los_Angeles',
    }, 'creator');

    expect(insertValuesCalls[0].timezone).toBe('America/Los_Angeles');
  });

  /**
   * The auto-provisioned tenant_admin login belongs to a PERSON, so
   * it carries `contact_name`. It used to be seeded with the
   * organisation name, which then surfaced as the user's full name in
   * the team list, the audit-log actor column, and mail headers.
   */
  it('names the auto-created tenant login after the contact, not the organisation', async () => {
    const { insertValuesCalls } = await runCreateTenant({
      name: 'Acme Corp',
      primary_email: 'admin@acme.test',
      contact_name: 'Jane Doe',
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
    });

    // [0] is the tenants row, [1] is the users row.
    expect(insertValuesCalls[0].name).toBe('Acme Corp');
    expect(insertValuesCalls[0].contactName).toBe('Jane Doe');
    expect(insertValuesCalls[1].fullName).toBe('Jane Doe');
    expect(insertValuesCalls[1].roleName).toBe('tenant_admin');
  });

  it('falls back to the organisation name when contact_name is omitted', async () => {
    // `contact_name` is optional at the API layer (scripted callers
    // may omit it) and `users.full_name` is NOT NULL, so the fallback
    // has to be a real value rather than an empty string.
    const { insertValuesCalls } = await runCreateTenant({
      name: 'Acme Corp',
      primary_email: 'admin@acme.test',
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
    });

    expect(insertValuesCalls[0].contactName).toBeNull();
    expect(insertValuesCalls[1].fullName).toBe('Acme Corp');
  });

  it('should insert and return created tenant', async () => {
    const createdTenant = {
      id: 'new-uuid',
      name: 'New Corp',
      primaryEmail: 'admin@newcorp.com',
      status: 'pending',
    };

    const insertValues = vi.fn().mockResolvedValue(undefined);
    const insertFn = vi.fn().mockReturnValue({ values: insertValues });

    // Selects (with getSettings mocked): plan, region, created
    // tenant, existing-user (empty = no conflict).
    const selects: unknown[][] = [[{ id: 'plan' }], [{ id: 'region' }], [createdTenant], []];
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn,
      insert: insertFn,
    } as unknown as Parameters<typeof createTenant>[0];

    const input = {
      name: 'New Corp',
      primary_email: 'admin@newcorp.com',
      contact_name: 'Test Contact',
      phone_e164: '+14155552671',
      billing_address: { street_address: '123 Main St', postal_address: 'PO Box 1', city: 'SF', country: 'US' },
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
    };

    const result = await createTenant(db, input, 'creator-1');
    expect(result).toMatchObject(createdTenant);
    expect(result._generatedPassword).toBeDefined();
    expect(result._clientUserId).toBeDefined();
    expect(insertFn).toHaveBeenCalled();
  });

  it('preserves tenantIdOverride + namespaceOverride (DR re-create)', async () => {
    const overrideId = '11111111-2222-4333-8444-555555555555';
    const overrideNs = 'tenant-acme-deadbeef';
    const createdTenant = { id: overrideId, name: 'Acme', status: 'pending' };
    // With an override, the FIRST select is the duplicate-id check
    // (empty = free), THEN plan, region, created-tenant, existing-user.
    const selects: unknown[][] = [[], [{ id: 'plan' }], [{ id: 'region' }], [createdTenant], []];
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const insertValuesCalls: Array<Record<string, unknown>> = [];
    const insertValues = vi.fn((row: Record<string, unknown>) => {
      insertValuesCalls.push(row);
      return Promise.resolve(undefined);
    });
    const insertFn = vi.fn().mockReturnValue({ values: insertValues });

    const db = { select: selectFn, insert: insertFn } as unknown as Parameters<typeof createTenant>[0];

    const result = await createTenant(db, {
      name: 'Acme',
      primary_email: 'admin@acme.test',
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
    }, 'system', { tenantIdOverride: overrideId, namespaceOverride: overrideNs });

    // The inserted tenant row carries the preserved id + namespace, NOT a
    // freshly-generated pair.
    expect(insertValuesCalls[0].id).toBe(overrideId);
    expect(insertValuesCalls[0].kubernetesNamespace).toBe(overrideNs);
    expect(result.id).toBe(overrideId);
  });

  it('skipAdminUser (DR re-create) inserts ONLY the tenant row, no placeholder user', async () => {
    const overrideId = '11111111-2222-4333-8444-555555555555';
    const createdTenant = { id: overrideId, name: 'Acme', status: 'pending' };
    // With skipAdminUser the flow early-returns after the tenant insert, so
    // there is NO existing-user probe: dup-id check, plan, region, created.
    const selects: unknown[][] = [[], [{ id: 'plan' }], [{ id: 'region' }], [createdTenant]];
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const insertValuesCalls: Array<Record<string, unknown>> = [];
    const insertValues = vi.fn((row: Record<string, unknown>) => {
      insertValuesCalls.push(row);
      return Promise.resolve(undefined);
    });
    const insertFn = vi.fn().mockReturnValue({ values: insertValues });
    const db = { select: selectFn, insert: insertFn } as unknown as Parameters<typeof createTenant>[0];

    const result = await createTenant(db, {
      name: 'Acme',
      primary_email: 'admin@acme.test',
      plan_id: '550e8400-e29b-41d4-a716-446655440000',
      region_id: '550e8400-e29b-41d4-a716-446655440001',
    }, 'system', { tenantIdOverride: overrideId, namespaceOverride: 'tenant-acme-deadbeef', skipAdminUser: true });

    // Exactly ONE insert (the tenants row) — no user insert that would later
    // collide with the config-tables restore of the original users.
    expect(insertValuesCalls).toHaveLength(1);
    expect(insertValuesCalls[0].id).toBe(overrideId);
    expect(result._generatedPassword).toBe('');
    expect(result._clientUserId).toBe('');
  });

  it('throws TENANT_ID_EXISTS when tenantIdOverride already exists', async () => {
    const overrideId = '11111111-2222-4333-8444-555555555555';
    // Duplicate-id check returns a row → conflict.
    const selects: unknown[][] = [[{ id: overrideId }]];
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const db = { select: selectFn, insert: vi.fn() } as unknown as Parameters<typeof createTenant>[0];

    await expect(createTenant(db, {
      name: 'Acme', primary_email: 'admin@acme.test', plan_id: '550e8400-e29b-41d4-a716-446655440000',
    }, 'system', { tenantIdOverride: overrideId })).rejects.toMatchObject({ code: 'TENANT_ID_EXISTS', status: 409 });
  });

  it('throws INVALID_TENANT_ID_OVERRIDE for a non-UUID override', async () => {
    const db = { select: vi.fn(), insert: vi.fn() } as unknown as Parameters<typeof createTenant>[0];
    await expect(createTenant(db, {
      name: 'Acme', primary_email: 'admin@acme.test', plan_id: '550e8400-e29b-41d4-a716-446655440000',
    }, 'system', { tenantIdOverride: 'not-a-uuid' })).rejects.toMatchObject({ code: 'INVALID_TENANT_ID_OVERRIDE' });
    // The UUID guard fires before any DB call.
    expect((db as unknown as { select: ReturnType<typeof vi.fn> }).select).not.toHaveBeenCalled();
  });

  it('throws INVALID_PLAN_ID when plan does not exist', async () => {
    const selects: unknown[][] = [[]]; // empty plan lookup
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const db = { select: selectFn, insert: vi.fn() } as unknown as Parameters<typeof createTenant>[0];
    await expect(createTenant(db, {
      name: 'X', primary_email: 'x@x.test',
      contact_name: 'Test Contact',
      phone_e164: '+14155552671',
      billing_address: { street_address: '123 Main St', postal_address: 'PO Box 1', city: 'SF', country: 'US' },
      plan_id: '00000000-0000-0000-0000-000000000000',
      region_id: '00000000-0000-0000-0000-000000000001',
    }, 'creator')).rejects.toMatchObject({ code: 'INVALID_PLAN_ID', status: 400 });
  });

  it('throws INVALID_REGION_ID when region does not exist', async () => {
    const selects: unknown[][] = [[{ id: 'plan' }], []]; // plan ok, region empty
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const db = { select: selectFn, insert: vi.fn() } as unknown as Parameters<typeof createTenant>[0];
    await expect(createTenant(db, {
      name: 'X', primary_email: 'x@x.test',
      contact_name: 'Test Contact',
      phone_e164: '+14155552671',
      billing_address: { street_address: '123 Main St', postal_address: 'PO Box 1', city: 'SF', country: 'US' },
      plan_id: '00000000-0000-0000-0000-000000000000',
      region_id: '00000000-0000-0000-0000-000000000001',
    }, 'creator')).rejects.toMatchObject({ code: 'INVALID_REGION_ID', status: 400 });
  });

  it('throws EMAIL_IN_USE when email already taken AND rolls back the tenant row', async () => {
    // Selects (getSettings mocked): plan, region, tenant read, existing-user collision.
    const createdTenant = { id: 'c-new', name: 'NC' };
    const selects: unknown[][] = [[{ id: 'plan' }], [{ id: 'region' }], [createdTenant], [{ id: 'preexisting-user' }]];
    const makeWhereResult = () => {
      const value = selects.shift() ?? [];
      const promise = Promise.resolve(value);
      (promise as unknown as { limit: (n: number) => Promise<unknown> }).limit = () => Promise.resolve(value);
      return promise;
    };
    const whereFn = vi.fn().mockImplementation(makeWhereResult);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const insertValues = vi.fn().mockResolvedValue(undefined);
    const insertFn = vi.fn().mockReturnValue({ values: insertValues });
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });
    const db = { select: selectFn, insert: insertFn, delete: deleteFn } as unknown as Parameters<typeof createTenant>[0];
    const err = await createTenant(db, {
      name: 'X', primary_email: 'taken@x.test',
      contact_name: 'Test Contact',
      phone_e164: '+14155552671',
      billing_address: { street_address: '123 Main St', postal_address: 'PO Box 1', city: 'SF', country: 'US' },
      plan_id: '00000000-0000-0000-0000-000000000000',
      region_id: '00000000-0000-0000-0000-000000000001',
    }, 'creator').catch((e: unknown) => e);
    // Duplicate owner email is a CLIENT fault: must be an ApiError(409), not a
    // plain Error that falls through to a misleading 500.
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: 'EMAIL_IN_USE', status: 409 });
    // Verify the rollback fired.
    expect(deleteFn).toHaveBeenCalled();
  });
});

describe('updateTenant', () => {
  it('should update and return the tenant', async () => {
    const existingTenant = {
      id: 'c1',
      name: 'Acme',
      status: 'active',
      createdAt: new Date(),
    };

    // getTenantById (first call) returns existing, then updateTenant reads again
    let callCount = 0;
    const whereFn = vi.fn().mockImplementation(() => {
      callCount++;
      return Promise.resolve([existingTenant]);
    });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const updateFn = vi.fn().mockReturnValue({ set: updateSet });

    const db = {
      select: selectFn,
      update: updateFn,
    } as unknown as Parameters<typeof updateTenant>[0];

    const result = await updateTenant(db, 'c1', { name: 'Acme Updated' });
    expect(result).toEqual({ ...existingTenant, billingAddress: null });
    expect(updateFn).toHaveBeenCalled();
  });

  it('writes the contact name, phone, billing address and time zone it accepts', async () => {
    const existingTenant = { id: 'c1', name: 'Acme', status: 'active' };
    const whereFn = vi.fn().mockResolvedValue([existingTenant]);
    const selectFn = vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereFn }) });
    const updateSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    const db = {
      select: selectFn,
      update: vi.fn().mockReturnValue({ set: updateSet }),
    } as unknown as Parameters<typeof updateTenant>[0];

    await updateTenant(db, 'c1', {
      contact_name: 'Ada Example',
      phone_e164: '+14155552671',
      billing_address: { street_address: '1 Main St', postal_address: 'PO Box 1', city: 'Springfield', country: 'US' },
      timezone: 'Europe/Berlin',
    });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({
      contactName: 'Ada Example',
      phoneE164: '+14155552671',
      billingStreetAddress: '1 Main St',
      billingPostalAddress: 'PO Box 1',
      billingCity: 'Springfield',
      billingCountry: 'US',
      timezone: 'Europe/Berlin',
    }));
  });

  it('refuses a time zone the runtime does not know, before writing anything', async () => {
    const whereFn = vi.fn().mockResolvedValue([{ id: 'c1', name: 'Acme', status: 'active' }]);
    const selectFn = vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ where: whereFn }) });
    const updateFn = vi.fn();
    const db = { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateTenant>[0];

    await expect(updateTenant(db, 'c1', { timezone: 'Mars/Olympus_Mons' }))
      .rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', status: 400 });
    // An offset is not a zone name, even where the runtime would take it.
    await expect(updateTenant(db, 'c1', { timezone: '+01:00' }))
      .rejects.toMatchObject({ code: 'INVALID_FIELD_VALUE', status: 400 });
    expect(updateFn).not.toHaveBeenCalled();
  });

  it('should skip db update when no fields provided', async () => {
    const existingTenant = { id: 'c1', name: 'Acme' };

    const whereFn = vi.fn().mockResolvedValue([existingTenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const updateFn = vi.fn();

    const db = {
      select: selectFn,
      update: updateFn,
    } as unknown as Parameters<typeof updateTenant>[0];

    const result = await updateTenant(db, 'c1', {});
    expect(result).toEqual({ ...existingTenant, billingAddress: null });
    expect(updateFn).not.toHaveBeenCalled();
  });

  // Storage policy: shrink stays explicit (require POST /storage/resize),
  // grow is auto-triggered through the online-grow path. These tests
  // pin the dispatch logic in updateTenant.
  describe('storage size change dispatch', () => {
    function makeStorageMockDb(existingStorageGi: number | null, planStorageGi: number, provisioningStatus = 'provisioned') {
      // First select: tenants (getTenantById). Return one row.
      // Second select: hostingPlans (resolve plan storage). Return plan.
      // Subsequent selects: more tenants lookups (no-op for our purpose).
      const existingTenant = {
        id: 'c1',
        name: 'Acme',
        planId: 'plan-1',
        storageLimitOverride: existingStorageGi != null ? existingStorageGi.toFixed(2) : null,
        kubernetesNamespace: 'tenant-acme',
        cpuLimitOverride: null,
        memoryLimitOverride: null,
        storageTier: 'local',
        status: 'active',
        provisioningStatus,
      };
      const planRow = { id: 'plan-1', storageLimit: String(planStorageGi) };

      // Track call order so we can return tenants vs plans appropriately.
      let selectCall = 0;
      const whereFn = vi.fn().mockImplementation(() => {
        selectCall++;
        // Heuristic: even calls = tenants lookup, odd = plan lookup.
        // Both updateTenant code paths read tenants first then hostingPlans.
        return Promise.resolve(selectCall % 2 === 1 ? [existingTenant] : [planRow]);
      });
      const fromFn = vi.fn().mockReturnValue({
        where: whereFn,
        orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([existingTenant]) }),
      });
      const selectFn = vi.fn().mockReturnValue({ from: fromFn });

      const updateWhere = vi.fn().mockResolvedValue(undefined);
      const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
      const updateFn = vi.fn().mockReturnValue({ set: updateSet });
      const insertValues = vi.fn().mockResolvedValue(undefined);
      const insertFn = vi.fn().mockReturnValue({ values: insertValues });

      return {
        db: {
          select: selectFn,
          update: updateFn,
          insert: insertFn,
          transaction: vi.fn().mockImplementation(async (cb: (tx: unknown) => unknown) => cb({
            select: selectFn,
            update: updateFn,
            insert: insertFn,
          })),
        } as unknown as Parameters<typeof updateTenant>[0],
        existingTenant,
        updateSet,
      };
    }

    it('rejects shrink (target MiB < current MiB) with STORAGE_RESIZE_REQUIRED', async () => {
      const { db } = makeStorageMockDb(10, 10); // override = 10 GiB, plan = 10 GiB
      // Try to shrink to 5 GiB (less than 10 GiB).
      await expect(
        updateTenant(db, 'c1', { storage_limit_override: 5 }),
      ).rejects.toMatchObject({
        code: 'STORAGE_RESIZE_REQUIRED',
        status: 409,
      });
    });

    it('rejects shrink via plan_id change to smaller plan', async () => {
      // existing: override=null, plan=20 → currentMib = 20 GiB
      // target: switch to plan with 10 GiB (override stays null)
      // Plan mock returns 10 GiB on the SECOND lookup of plans.
      const existingTenant = {
        id: 'c1',
        planId: 'plan-old',
        storageLimitOverride: null,
        kubernetesNamespace: 'tenant-acme',
        storageTier: 'local',
        status: 'active',
      };

      const oldPlan = { id: 'plan-old', storageLimit: '20' };
      const newPlan = { id: 'plan-new', storageLimit: '10' };

      let call = 0;
      const whereFn = vi.fn().mockImplementation(() => {
        call++;
        if (call === 1) return Promise.resolve([existingTenant]); // getTenantById
        if (call === 2) return Promise.resolve([oldPlan]);        // current plan lookup
        if (call === 3) return Promise.resolve([newPlan]);        // new plan lookup
        return Promise.resolve([existingTenant]);
      });
      const fromFn = vi.fn().mockReturnValue({
        where: whereFn,
        orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([existingTenant]) }),
      });
      const selectFn = vi.fn().mockReturnValue({ from: fromFn });
      const updateFn = vi.fn().mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) });
      const db = { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateTenant>[0];

      await expect(
        updateTenant(db, 'c1', { plan_id: 'plan-new' }),
      ).rejects.toMatchObject({
        code: 'STORAGE_RESIZE_REQUIRED',
      });
    });

    it('shrink with confirm_destructive_shrink:true: bypasses STORAGE_RESIZE_REQUIRED reject', async () => {
      const { db } = makeStorageMockDb(10, 10);
      // 10 GiB → 5 GiB is a shrink. Without the flag this throws
      // STORAGE_RESIZE_REQUIRED; with the flag the early reject is skipped and
      // the dispatch falls through to the pre-flight dry-run.
      const result = await updateTenant(db, 'c1', {
        storage_limit_override: 5,
        confirm_destructive_shrink: true,
      });
      expect(result).toBeDefined();
      // The pre-flight must actually RUN. This used to be untestable: the
      // dry-run's k8s call failed, `catch` swallowed it, and the assertion
      // above held — so deleting the entire pre-flight would not have failed
      // this test. With the imports mocked, the call is observable.
      expect(mockResizeDryRunMib).toHaveBeenCalledTimes(1);
      // 5 GiB, in MiB — the shrink target, not the current size.
      expect(mockResizeDryRunMib).toHaveBeenCalledWith(expect.anything(), 'c1', 5 * 1024);
    });

    it('shrink: a dry-run that says it will NOT fit rejects with RESIZE_UNSAFE', async () => {
      // The path this covers was unreachable before the pre-flight's imports
      // were mocked — the dry-run never got far enough to return a verdict, so
      // the one case where a destructive shrink must be REFUSED had no test.
      const { db } = makeStorageMockDb(10, 10);
      mockResizeDryRunMib.mockResolvedValue({ willFit: false, rejectReason: 'used 8 GiB > target 5 GiB' });

      await expect(
        updateTenant(db, 'c1', { storage_limit_override: 5, confirm_destructive_shrink: true }),
      ).rejects.toMatchObject({ code: 'RESIZE_UNSAFE' });
    });

    it('shrink: refuses BEFORE writing the override when the dry-run rejects', async () => {
      // Ordering is the whole point of running the dry-run early: a write that
      // lands before the rejection leaves the override at the smaller value
      // while the PVC stays large, and every later PATCH then mis-classifies
      // grow vs shrink.
      const { db, updateSet } = makeStorageMockDb(10, 10);
      mockResizeDryRunMib.mockResolvedValue({ willFit: false, rejectReason: 'too small' });

      await expect(
        updateTenant(db, 'c1', { storage_limit_override: 5, confirm_destructive_shrink: true }),
      ).rejects.toMatchObject({ code: 'RESIZE_UNSAFE' });
      expect(updateSet).not.toHaveBeenCalled();
    });

    it('grow path: lets PATCH succeed without throwing (auto-resize is best-effort and offline test env skips it)', async () => {
      const { db } = makeStorageMockDb(10, 10);

      // 10 GiB → 20 GiB is a grow. The auto-resize step tries to import
      // the storage-lifecycle service and resolveSnapshotStore; in this
      // unit test there's no real DB or k8s, so the import path either
      // resolves or fails — either way, the catch block must swallow
      // it and let the PATCH succeed. This is the contract: the
      // policy decision (grow allowed) doesn't depend on the
      // orchestrator actually starting.
      const result = await updateTenant(db, 'c1', { storage_limit_override: 20 });
      // The contract this test asserts is "grow doesn't throw" — the
      // mock's select-call heuristic flips between tenants/plans based
      // on call ordinal, so the exact returned row id can shift when
      // the production path adds DB reads (e.g. resizeDryRunMib's PVC
      // read + fallback). The id assertion would couple the test to
      // mock internals, so we only check truthiness here.
      expect(result).toBeDefined();
    });

    it('defers the grow when the tenant is not yet provisioned (PATCH still succeeds, override persisted)', async () => {
      // Firing a resize before the PVC exists poisons the storage state
      // (Longhorn webhook rejects → failed → blocks future grows). When not
      // provisioned, updateTenant must persist the override but NOT dispatch
      // the resize — the PATCH still succeeds.
      const { db, updateSet } = makeStorageMockDb(10, 10, 'provisioning');
      const result = await updateTenant(db, 'c1', { storage_limit_override: 20 });
      expect(result).toBeDefined();
      expect(updateSet).toHaveBeenCalled(); // override written to the row
    });
  });
});

describe('deleteTenant', () => {
  // The automatic sweep's delete: its list of due tenants may be hours old, so
  // the delete checks again, under the tenant's lock, that this one still is.
  describe('only if still archived for long enough (the automatic sweep)', () => {
    const LIMIT = new Date('2026-03-01T00:00:00.000Z');
    const attempt = async (row: Record<string, unknown>) => {
      const db = createMockDb({ selectResult: [{ id: 'c1', kubernetesNamespace: 'tenant-c1', ...row }] });
      const outcome = await deleteTenant(db, 'c1', undefined, { onlyIfArchivedBefore: LIMIT }).then(() => 'deleted', (err: unknown) => err);
      return { outcome, deleted: (db as unknown as { delete: ReturnType<typeof vi.fn> }).delete.mock.calls.length > 0 };
    };

    it.each([
      ['restored since: no longer archived', { status: 'active', archivedAt: new Date('2026-01-01'), state: 'idle' }],
      ['archived again since: not for long enough', { status: 'archived', archivedAt: new Date('2026-03-02'), state: 'idle' }],
      ['archived exactly at the limit', { status: 'archived', archivedAt: LIMIT, state: 'idle' }],
      ['no archive date on record', { status: 'archived', archivedAt: null, state: 'idle' }],
      // Not due beats busy: a tenant that is no longer due is simply left alone.
      ['restored since, and busy', { status: 'active', archivedAt: new Date('2026-01-01'), state: 'resizing' }],
    ])('refuses a tenant %s, and deletes nothing', async (_why, row) => {
      const { outcome, deleted } = await attempt(row);
      expect(outcome).toBeInstanceOf(ApiError);
      expect(outcome).toMatchObject({ code: 'NO_LONGER_DUE', status: 409 });
      expect(deleted).toBe(false);
    });

    it.each(['restoring', 'failed'])('refuses a due tenant whose storage state is %s, naming the state, and deletes nothing', async (state) => {
      const { outcome, deleted } = await attempt({ status: 'archived', archivedAt: new Date('2026-01-01'), state });
      expect(outcome).toMatchObject({ code: 'STORAGE_OP_IN_PROGRESS', status: 409, details: { currentState: state } });
      expect(deleted).toBe(false);
    });

    it('refuses a due tenant an admin has taken out of the automation since, and deletes nothing', async () => {
      const { outcome, deleted } = await attempt({ status: 'archived', archivedAt: new Date('2026-01-01'), state: 'idle', exempt: true });
      expect(outcome).toMatchObject({ code: 'NO_LONGER_DUE', status: 409 });
      expect((outcome as ApiError).message).toContain('kept out');
      expect(deleted).toBe(false);
    });

    it('deletes a tenant that is still archived, since before the limit, with nothing under way', async () => {
      const { outcome, deleted } = await attempt({ status: 'archived', archivedAt: new Date('2026-02-28T23:59:59.000Z'), state: 'idle' });
      expect(outcome).toBe('deleted');
      expect(deleted).toBe(true);
    });

    it('an operator\'s delete asks none of this — not of a tenant kept out of the automation either', async () => {
      const db = createMockDb({ selectResult: [{ id: 'c1', kubernetesNamespace: 'tenant-c1', status: 'active', archivedAt: null, state: 'restoring', exempt: true }] });
      await deleteTenant(db, 'c1');
      expect((db as unknown as { delete: ReturnType<typeof vi.fn> }).delete).toHaveBeenCalled();
    });
  });

  it('should delete tenant regardless of status', async () => {
    const tenant = { id: 'c1', status: 'active' };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn,
      delete: deleteFn,
      execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    await deleteTenant(db, 'c1');
    expect(deleteFn).toHaveBeenCalled();
  });

  it('should delete archived tenant', async () => {
    const tenant = { id: 'c1', status: 'archived' };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn,
      delete: deleteFn,
      execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    await deleteTenant(db, 'c1');
    expect(deleteFn).toHaveBeenCalled();
  });

  it('should throw TENANT_NOT_FOUND when tenant does not exist', async () => {
    const db = createMockDb({ selectResult: [] });

    await expect(deleteTenant(db, 'missing')).rejects.toMatchObject({
      code: 'TENANT_NOT_FOUND',
    });
  });

  it('should delete k8s namespace for provisioned tenant', async () => {
    const tenant = {
      id: 'c1',
      status: 'active',
      kubernetesNamespace: 'tenant-acme-abc12345',
      provisioningStatus: 'provisioned',
    };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn,
      delete: deleteFn,
      execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    const mockDeleteNamespace = vi.fn().mockResolvedValue(undefined);
    const k8sTenants = {
      core: { deleteNamespace: mockDeleteNamespace },
    } as unknown as Parameters<typeof deleteTenant>[2];

    await deleteTenant(db, 'c1', k8sTenants);
    expect(mockDeleteNamespace).toHaveBeenCalledWith({ name: 'tenant-acme-abc12345' });
    expect(deleteFn).toHaveBeenCalled();
  });

  it('attempts k8s namespace cleanup even for pending/provisioning tenants (regression: prevents orphan leak)', async () => {
    // IMAP Phase 2: before this fix, deleteTenant only touched the
    // namespace when provisioningStatus === 'provisioned'. Clients
    // created and immediately deleted (e.g. smoke tests) left
    // orphaned namespaces behind forever. Now we attempt cleanup
    // whenever we know the namespace name, regardless of status.
    const tenant = {
      id: 'c1',
      status: 'pending',
      kubernetesNamespace: 'tenant-acme-abc12345',
      provisioningStatus: 'pending',
    };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn,
      delete: deleteFn,
      execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    const mockDeleteNamespace = vi.fn().mockResolvedValue(undefined);
    const k8sTenants = {
      core: { deleteNamespace: mockDeleteNamespace },
    } as unknown as Parameters<typeof deleteTenant>[2];

    await deleteTenant(db, 'c1', k8sTenants);
    expect(mockDeleteNamespace).toHaveBeenCalledWith({ name: 'tenant-acme-abc12345' });
    expect(deleteFn).toHaveBeenCalled();
  });

  it('attempts k8s namespace cleanup for provisioning tenants (half-provisioned)', async () => {
    const tenant = {
      id: 'c1',
      status: 'pending',
      kubernetesNamespace: 'tenant-acme-abc12345',
      provisioningStatus: 'provisioning',
    };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });
    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn, delete: deleteFn, execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    const mockDeleteNamespace = vi.fn().mockResolvedValue(undefined);
    const k8sTenants = {
      core: { deleteNamespace: mockDeleteNamespace },
    } as unknown as Parameters<typeof deleteTenant>[2];

    await deleteTenant(db, 'c1', k8sTenants);
    expect(mockDeleteNamespace).toHaveBeenCalledWith({ name: 'tenant-acme-abc12345' });
  });

  it('swallows 404 from namespace delete (already-deleted namespace)', async () => {
    // A common case when the smoke test cleanup races with a prior
    // cleanup pass, or when provisioning never actually created the
    // namespace yet.
    const tenant = {
      id: 'c1',
      status: 'pending',
      kubernetesNamespace: 'tenant-acme-abc12345',
      provisioningStatus: 'pending',
    };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });
    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const db = {
      select: selectFn, delete: deleteFn, execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    const notFoundErr = Object.assign(new Error('namespaces "x" not found'), { statusCode: 404 });
    const mockDeleteNamespace = vi.fn().mockRejectedValue(notFoundErr);
    const k8sTenants = {
      core: { deleteNamespace: mockDeleteNamespace },
    } as unknown as Parameters<typeof deleteTenant>[2];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await deleteTenant(db, 'c1', k8sTenants);
    // Delete still proceeds even when namespace delete fails
    expect(deleteFn).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('attempts k8s namespace cleanup even for pending tenants, swallowing 404', async () => {
    // After the cascades refactor, `tenants.kubernetesNamespace` is
    // notNull with a default, so we no longer gate the k8s call on a
    // truthy check. applyDeleted always calls deleteNamespace and
    // handles 404 (never-provisioned) as a no-op so DB delete still
    // proceeds.
    const tenant = {
      id: 'c1',
      status: 'pending',
      kubernetesNamespace: 'tenant-never-provisioned',
      provisioningStatus: 'pending',
    };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });
    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    const db = {
      select: selectFn, delete: deleteFn, execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    const mockDeleteNamespace = vi.fn().mockRejectedValue(Object.assign(new Error('not found'), { statusCode: 404 }));
    const k8sTenants = {
      core: { deleteNamespace: mockDeleteNamespace },
    } as unknown as Parameters<typeof deleteTenant>[2];

    await deleteTenant(db, 'c1', k8sTenants);
    expect(mockDeleteNamespace).toHaveBeenCalled();
    expect(deleteFn).toHaveBeenCalled();
  });

  it('should handle k8s namespace deletion failure gracefully', async () => {
    const tenant = {
      id: 'c1',
      status: 'active',
      kubernetesNamespace: 'tenant-acme-abc12345',
      provisioningStatus: 'provisioned',
    };
    const deleteWhere = vi.fn().mockResolvedValue(undefined);
    const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = {
      select: selectFn,
      delete: deleteFn,
      execute: leaseFree(),
    } as unknown as Parameters<typeof deleteTenant>[0];

    const mockDeleteNamespace = vi.fn().mockRejectedValue(new Error('k8s API unreachable'));
    const k8sTenants = {
      core: { deleteNamespace: mockDeleteNamespace },
    } as unknown as Parameters<typeof deleteTenant>[2];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await deleteTenant(db, 'c1', k8sTenants);
    expect(mockDeleteNamespace).toHaveBeenCalled();
    // Log prefix moved to the unified cascades module.
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[cascades.applyDeleted] deleteNamespace tenant-acme-abc12345'),
    );
    // DB deletion should still proceed
    expect(deleteFn).toHaveBeenCalled();

    warnSpy.mockRestore();
  });
});

describe('getTenantStoragePlacement', () => {
  beforeEach(async () => {
    // Phase 4 cache is module-level — reset between tests so a prior
    // test's response doesn't short-circuit the next test.
    const mod = await import('./service.js');
    mod.__resetStoragePlacementCacheForTests();
  });

  it('returns storage health fields populated from Longhorn Volume CR', async () => {
    const { getTenantStoragePlacement } = await import('./service.js');

    const tenant = {
      id: 'c1',
      kubernetesNamespace: 'tenant-acme-abc12345',
    };
    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = { select: selectFn } as unknown as Parameters<typeof getTenantStoragePlacement>[0];

    const k8s = {
      core: {
        listNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({
          items: [{
            metadata: { name: 'tenant-acme-abc12345-storage' },
            spec: { volumeName: 'pvc-fake-uuid' },
          }],
        }),
        listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
        listPersistentVolume: vi.fn().mockResolvedValue({
          items: [{
            metadata: { name: 'pvc-fake-uuid' },
            spec: { csi: { volumeAttributes: { fsType: 'xfs' } } },
          }],
        }),
      },
      custom: {
        listNamespacedCustomObject: vi.fn().mockImplementation(({ plural }: { plural: string }) => {
          if (plural === 'replicas') {
            return Promise.resolve({
              items: [
                { spec: { volumeName: 'pvc-fake-uuid', nodeID: 'node-a' }, status: { currentState: 'running' } },
                { spec: { volumeName: 'pvc-fake-uuid', nodeID: 'node-b' }, status: { currentState: 'running' } },
              ],
            });
          }
          return Promise.resolve({
            items: [{
              metadata: { name: 'pvc-fake-uuid' },
              spec: { size: '10737418240', numberOfReplicas: 2, frontend: 'blockdev' },
              status: {
                state: 'attached',
                robustness: 'healthy',
                actualSize: 41943040, // ~40 MiB — XFS empty volume
                lastBackupAt: '2026-04-26T22:01:14Z',
                frontend: 'blockdev',
                conditions: [
                  { type: 'Scheduled', status: 'True' },           // healthy → filtered out
                  { type: 'Restore', status: 'False' },           // not active → filtered out
                  { type: 'OfflineRebuilding', status: 'True', reason: 'AutoRebuild', message: 'rebuilding' },
                ],
              },
            }],
          });
        }),
      },
    } as unknown as Parameters<typeof getTenantStoragePlacement>[2];

    const result = await getTenantStoragePlacement(db, 'c1', k8s);
    expect(result.pvcs).toHaveLength(1);
    const row = result.pvcs[0];
    expect(row.pvcName).toBe('tenant-acme-abc12345-storage');
    expect(row.fsType).toBe('xfs');
    expect(row.replicasHealthy).toBe(2);
    expect(row.replicasExpected).toBe(2);
    expect(row.lastBackupAt).toBe('2026-04-26T22:01:14Z');
    expect(row.frontendState).toBe('blockdev');
    // Scheduled==True is healthy and filtered; only OfflineRebuilding remains.
    expect(row.engineConditions).toHaveLength(1);
    expect(row.engineConditions[0].type).toBe('OfflineRebuilding');
    expect(row.engineConditions[0].reason).toBe('AutoRebuild');
    expect(row.replicaNodes).toEqual(['node-a', 'node-b']);
    expect(row.allocatedBytes).toBe(41943040);
  });

  it('falls back to fsType:null when PV list fails', async () => {
    const { getTenantStoragePlacement } = await import('./service.js');

    const tenant = { id: 'c1', kubernetesNamespace: 'ns1' };
    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const db = { select: vi.fn().mockReturnValue({ from: fromFn }) } as unknown as Parameters<typeof getTenantStoragePlacement>[0];

    const k8s = {
      core: {
        listNamespacedPersistentVolumeClaim: vi.fn().mockResolvedValue({
          items: [{ metadata: { name: 'ns1-storage' }, spec: { volumeName: 'pvc-x' } }],
        }),
        listNamespacedPod: vi.fn().mockResolvedValue({ items: [] }),
        listPersistentVolume: vi.fn().mockRejectedValue(new Error('forbidden')),
      },
      custom: {
        listNamespacedCustomObject: vi.fn().mockResolvedValue({ items: [] }),
      },
    } as unknown as Parameters<typeof getTenantStoragePlacement>[2];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = await getTenantStoragePlacement(db, 'c1', k8s);
    warnSpy.mockRestore();
    expect(result.pvcs[0].fsType).toBeNull();
  });

  it('returns empty pvcs when tenant has no namespace', async () => {
    const { getTenantStoragePlacement } = await import('./service.js');

    const tenant = { id: 'c1', kubernetesNamespace: null };
    const whereFn = vi.fn().mockResolvedValue([tenant]);
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const db = { select: vi.fn().mockReturnValue({ from: fromFn }) } as unknown as Parameters<typeof getTenantStoragePlacement>[0];

    const k8s = {} as unknown as Parameters<typeof getTenantStoragePlacement>[2];
    const result = await getTenantStoragePlacement(db, 'c1', k8s);
    expect(result.pvcs).toEqual([]);
  });
});
