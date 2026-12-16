/**
 * Platform → Limits & Regional: Snapshot Retention. Stored in hours, edited in
 * days or hours; Save must send the hours the field shows, never more than
 * the contract's 30-day ceiling.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import LimitsPage from '@/pages/platform/LimitsPage';

const mutate = vi.fn();
// One stable object per stored value, as React Query's cached data is: a fresh
// object each render would re-run the page's "load stored values" effect.
const STATE = vi.hoisted(() => ({ stored: 48 }));
const BY_VALUE = vi.hoisted(() => new Map<number, unknown>());
function settingsFor(hours: number) {
  if (!BY_VALUE.has(hours)) {
    BY_VALUE.set(hours, {
      isLoading: false,
      isError: false,
      error: null,
      data: {
        data: {
          apiRateLimit: 100,
          snapshotExpiryHours: hours,
          deletedTenantBundleRetentionDays: 30,
          fileTrashRetentionDays: 14,
          tenantAppDiskLimitMb: 3072,
          tenantDatabaseDiskLimitMb: 8192,
          timezone: 'UTC',
          currency: 'USD',
        },
      },
    });
  }
  return BY_VALUE.get(hours);
}
vi.mock('@/hooks/use-system-settings', () => ({
  useSystemSettings: () => settingsFor(STATE.stored),
  useUpdateSystemSettings: () => ({ mutate, isPending: false }),
}));
vi.mock('@insula/ui-shared/components/TimezoneSelect', () => ({ default: () => null }));
vi.mock('@/components/CurrencySelect', () => ({ default: () => null }));

const input = () => screen.getByTestId('snapshot-expiry-input');
const unit = () => screen.getByTestId('snapshot-expiry-unit');
const save = () => fireEvent.click(screen.getByTestId('save-limits'));
const sentHours = () => mutate.mock.calls.at(-1)?.[0].snapshotExpiryHours;

describe('LimitsPage — snapshot retention', () => {
  beforeEach(() => {
    mutate.mockClear();
    STATE.stored = 48;
  });

  it('a whole number of days opens in days', () => {
    render(<LimitsPage />);
    expect(unit()).toHaveValue('days');
    expect(input()).toHaveValue(2);
  });

  it('any other value opens in hours', () => {
    STATE.stored = 36;
    render(<LimitsPage />);
    expect(unit()).toHaveValue('hours');
    expect(input()).toHaveValue(36);
  });

  it('30 days saves as 720 hours', () => {
    render(<LimitsPage />);
    fireEvent.change(input(), { target: { value: '30' } });
    save();
    expect(sentHours()).toBe(720);
  });

  it('never goes past 30 days, in either unit', () => {
    render(<LimitsPage />);
    fireEvent.change(input(), { target: { value: '45' } });
    expect(input()).toHaveValue(30);
    fireEvent.change(unit(), { target: { value: 'hours' } });
    expect(input()).toHaveValue(720);
    fireEvent.change(input(), { target: { value: '1000' } });
    expect(input()).toHaveValue(720);
    save();
    expect(sentHours()).toBe(720);
  });

  it('never goes below 1 hour or 1 day', () => {
    render(<LimitsPage />);
    for (const v of ['0', '-3', '']) {
      fireEvent.change(input(), { target: { value: v } });
      expect(input()).toHaveValue(1);
    }
    save();
    expect(sentHours()).toBe(24);
    fireEvent.change(unit(), { target: { value: 'hours' } });
    fireEvent.change(input(), { target: { value: '0' } });
    save();
    expect(sentHours()).toBe(1);
  });

  it('the 30-day default opens as 30 days', () => {
    STATE.stored = 720;
    render(<LimitsPage />);
    expect(unit()).toHaveValue('days');
    expect(input()).toHaveValue(30);
  });

  it('switching units never changes the value', () => {
    render(<LimitsPage />);
    fireEvent.change(unit(), { target: { value: 'hours' } });
    expect(input()).toHaveValue(48);
    fireEvent.change(unit(), { target: { value: 'days' } });
    expect(input()).toHaveValue(2);
    save();
    expect(sentHours()).toBe(48);
  });

  it('days are not offered for a value that is not whole days', () => {
    STATE.stored = 36;
    render(<LimitsPage />);
    const days = screen.getByRole('option', { name: 'days' }) as HTMLOptionElement;
    expect(days.disabled).toBe(true);
    fireEvent.change(input(), { target: { value: '72' } });
    expect(days.disabled).toBe(false);
  });

  it('a fraction is cut to a whole number, which the API requires', () => {
    STATE.stored = 36;
    render(<LimitsPage />);
    fireEvent.change(input(), { target: { value: '12.7' } });
    save();
    expect(sentHours()).toBe(12);
  });
});
