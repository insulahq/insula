import { describe, it, expect, vi } from 'vitest';
import { verifyPassword, hashNewPassword, authenticateUser } from './service.js';
import { ApiError } from '../../shared/errors.js';

describe('verifyPassword', () => {
  it('should return true for matching password and hash', async () => {
    const password = 'my-secret-password';
    const hash = await hashNewPassword(password);
    expect(await verifyPassword(password, hash)).toBe(true);
  });

  it('should return false for wrong password', async () => {
    const hash = await hashNewPassword('correct-password');
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
  });

  it('should return false for empty password against valid hash', async () => {
    const hash = await hashNewPassword('some-password');
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('should verify legacy SHA-256 hashes for migration', async () => {
    const { createHash } = await import('crypto');
    const legacyHash = createHash('sha256').update('legacy-pass').digest('hex');
    expect(await verifyPassword('legacy-pass', legacyHash)).toBe(true);
    expect(await verifyPassword('wrong-pass', legacyHash)).toBe(false);
  });
});

describe('hashNewPassword', () => {
  it('should produce a bcrypt hash string', async () => {
    const hash = await hashNewPassword('test');
    expect(hash).toMatch(/^\$2[aby]\$/);
  });

  it('should produce different hashes for the same input (salted)', async () => {
    const hash1 = await hashNewPassword('deterministic');
    const hash2 = await hashNewPassword('deterministic');
    expect(hash1).not.toBe(hash2);
  });

  it('should produce different hashes for different inputs', async () => {
    const hash1 = await hashNewPassword('password-a');
    const hash2 = await hashNewPassword('password-b');
    expect(hash1).not.toBe(hash2);
  });
});

/** db.update() for authenticateUser: awaited directly, or with .returning() (an attempt reserved). */
function updatableDb() {
  return vi.fn().mockReturnValue({
    set: vi.fn().mockReturnValue({
      where: vi.fn(() => ({
        returning: async () => [{ id: 'reserved' }],
        then: (res: (v: unknown) => unknown) => Promise.resolve(undefined).then(res),
      })),
    }),
  });
}

describe('authenticateUser', () => {
  async function createMockDb(usersList: Array<Record<string, unknown>>) {
    // An update is awaited directly (last-login stamp, giving an attempt
    // back) or with .returning() (reserving a sign-in attempt: one row = an
    // attempt was left).
    const updateSet = vi.fn().mockReturnValue({
      where: vi.fn(() => ({
        returning: async () => [{ id: 'reserved' }],
        then: (res: (v: unknown) => unknown) => Promise.resolve(undefined).then(res),
      })),
    });
    const updateFn = vi.fn().mockReturnValue({ set: updateSet });

    return {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          // The user lookup chains .orderBy() before .limit() (case-insensitive
          // match, exact preferred); the tenant lookup goes straight to .limit().
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue(usersList) }),
            limit: vi.fn().mockResolvedValue(usersList),
          }),
        }),
      }),
      update: updateFn,
    } as unknown as Parameters<typeof authenticateUser>[0];
  }

  it('should throw INVALID_TOKEN when user not found', async () => {
    const db = await createMockDb([]);

    await expect(authenticateUser(db, 'unknown@example.com', 'pass', 'test-source'))
      .rejects.toThrow(ApiError);
    await expect(authenticateUser(db, 'unknown@example.com', 'pass', 'test-source'))
      .rejects.toMatchObject({ code: 'INVALID_TOKEN', status: 401 });
  });

  it('should throw INVALID_TOKEN when user has no password hash', async () => {
    const db = await createMockDb([{
      id: 'u1',
      email: 'user@example.com',
      passwordHash: null,
      fullName: 'Test User',
      roleName: 'admin',
      status: 'active',
    }]);

    await expect(authenticateUser(db, 'user@example.com', 'pass', 'test-source'))
      .rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('should throw INVALID_TOKEN when password is wrong', async () => {
    const db = await createMockDb([{
      id: 'u1',
      email: 'user@example.com',
      passwordHash: await hashNewPassword('correct-password'),
      fullName: 'Test User',
      roleName: 'admin',
      status: 'active',
    }]);

    await expect(authenticateUser(db, 'user@example.com', 'wrong-password', 'test-source'))
      .rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('should throw INVALID_TOKEN when user is not active', async () => {
    const password = 'my-password';
    const db = await createMockDb([{
      id: 'u1',
      email: 'user@example.com',
      passwordHash: await hashNewPassword(password),
      fullName: 'Test User',
      roleName: 'admin',
      status: 'disabled',
    }]);

    await expect(authenticateUser(db, 'user@example.com', password, 'test-source'))
      .rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it('should refuse with TENANT_ARCHIVED when the user.s tenant is archived — the account is closed, not the password wrong', async () => {
    const password = 'my-password';
    const userRow = {
      id: 'u1',
      email: 'tenant-admin@example.com',
      passwordHash: await hashNewPassword(password),
      fullName: 'Tenant Admin',
      roleName: 'tenant_admin',
      panel: 'tenant',
      tenantId: 'c1',
      status: 'active',
    };
    // Two consecutive selects: 1) users 2) tenants(status). The mock returns
    // the user row first, then a tenant row marked archived.
    const limit = vi.fn()
      .mockResolvedValueOnce([userRow])
      .mockResolvedValueOnce([{ status: 'archived' }]);
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit }), limit }),
        }),
      }),
      update: updatableDb(),
    } as unknown as Parameters<typeof authenticateUser>[0];

    await expect(authenticateUser(db, 'tenant-admin@example.com', password, 'test-source'))
      .rejects.toMatchObject({ code: 'TENANT_ARCHIVED', status: 403 });
  });

  it('should still authenticate when the user.s tenant is suspended (only archived blocks login)', async () => {
    const password = 'my-password';
    const userRow = {
      id: 'u2',
      email: 'tenant-admin@example.com',
      passwordHash: await hashNewPassword(password),
      fullName: 'Tenant Admin',
      roleName: 'tenant_admin',
      panel: 'tenant',
      tenantId: 'c2',
      status: 'active',
    };
    const limit = vi.fn()
      .mockResolvedValueOnce([userRow])
      .mockResolvedValueOnce([{ status: 'suspended' }]);
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({ orderBy: vi.fn().mockReturnValue({ limit }), limit }),
        }),
      }),
      update: updatableDb(),
    } as unknown as Parameters<typeof authenticateUser>[0];

    const result = await authenticateUser(db, 'tenant-admin@example.com', password, 'test-source');
    expect(result.id).toBe('u2');
    expect(result.tenantId).toBe('c2');
  });

  it('should return user data and update last login on success', async () => {
    const password = 'my-password';
    const updateFn = updatableDb();

    const successRows = [{
        id: 'u1',
        email: 'user@example.com',
        passwordHash: await hashNewPassword(password),
        fullName: 'Test User',
        roleName: 'super_admin',
        panel: 'admin',
        tenantId: null,
        status: 'active',
    }];
    const limitFn = vi.fn().mockResolvedValue(successRows);
    const db = {
      select: vi.fn().mockReturnValue({
        from: vi.fn().mockReturnValue({
          // .orderBy() is chained by the case-insensitive user lookup.
          where: vi.fn().mockReturnValue({
            orderBy: vi.fn().mockReturnValue({ limit: limitFn }),
            limit: limitFn,
          }),
        }),
      }),
      update: updateFn,
    } as unknown as Parameters<typeof authenticateUser>[0];

    const result = await authenticateUser(db, 'user@example.com', password, 'test-source');

    expect(result).toEqual({
      id: 'u1',
      email: 'user@example.com',
      fullName: 'Test User',
      role: 'super_admin',
      panel: 'admin',
      tenantId: undefined,
    });
    expect(updateFn).toHaveBeenCalled();
  });
});
