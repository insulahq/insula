/**
 * What a finished resize leaves on the tenant row. A size equal to the
 * plan's must not become a custom limit: a plan change's grow used to pin it,
 * and moving back to a smaller plan then kept the bigger volume and asked
 * nothing.
 */
import { describe, it, expect, vi } from 'vitest';
import { persistResizedSize } from './service.js';

function dbWithPlanGi(planGi: string | null) {
  const set = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
  const where = vi.fn().mockResolvedValue(planGi === null ? [] : [{ planGi }]);
  const db = {
    select: vi.fn().mockReturnValue({ from: vi.fn().mockReturnValue({ innerJoin: vi.fn().mockReturnValue({ where }) }) }),
    update: vi.fn().mockReturnValue({ set }),
  };
  return { db: db as unknown as Parameters<typeof persistResizedSize>[0], set };
}

describe('persistResizedSize', () => {
  it('a size equal to the plan\'s keeps the tenant on its plan (no override)', async () => {
    const { db, set } = dbWithPlanGi('3.00');
    await persistResizedSize(db, 't1', 3072);
    expect(set).toHaveBeenCalledWith({ storageLimitOverride: null });
  });

  it('any other size is recorded as the tenant\'s own limit', async () => {
    const { db, set } = dbWithPlanGi('2.00');
    await persistResizedSize(db, 't1', 3072);
    expect(set).toHaveBeenCalledWith({ storageLimitOverride: '3.00' });
  });

  it('keeps two decimals for a size that is not whole GiB', async () => {
    const { db, set } = dbWithPlanGi('2.00');
    await persistResizedSize(db, 't1', 2500);
    expect(set).toHaveBeenCalledWith({ storageLimitOverride: '2.44' });
  });

  it('records the size when the plan cannot be read', async () => {
    const { db, set } = dbWithPlanGi(null);
    await persistResizedSize(db, 't1', 3072);
    expect(set).toHaveBeenCalledWith({ storageLimitOverride: '3.00' });
  });
});
