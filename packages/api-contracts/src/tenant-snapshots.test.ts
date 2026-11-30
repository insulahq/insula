import { describe, it, expect } from 'vitest';
import {
  DEFAULT_SNAPSHOT_EXPIRY_HOURS,
  MAX_SNAPSHOT_EXPIRY_HOURS,
  MIN_SNAPSHOT_EXPIRY_HOURS,
  formatSnapshotExpiry,
} from './tenant-snapshots.js';
import { updateSystemSettingsSchema } from './system-settings.js';

describe('formatSnapshotExpiry', () => {
  it.each([
    [720, '30 days'],
    [48, '2 days'],
    [24, '1 day'],
    [36, '36 hours'],
    [12, '12 hours'],
    [1, '1 hour'],
  ])('%i h reads as %s', (hours, text) => {
    expect(formatSnapshotExpiry(hours)).toBe(text);
  });
});

describe('snapshot expiry bounds', () => {
  it('defaults to 30 days, which is also the longest an admin may set', () => {
    expect(DEFAULT_SNAPSHOT_EXPIRY_HOURS).toBe(30 * 24);
    expect(MAX_SNAPSHOT_EXPIRY_HOURS).toBe(DEFAULT_SNAPSHOT_EXPIRY_HOURS);
  });

  it('the settings PATCH accepts 1 hour to 30 days and nothing outside', () => {
    const ok = (h: number) => updateSystemSettingsSchema.safeParse({ snapshotExpiryHours: h }).success;
    expect(ok(MIN_SNAPSHOT_EXPIRY_HOURS)).toBe(true);
    expect(ok(MAX_SNAPSHOT_EXPIRY_HOURS)).toBe(true);
    expect(ok(0)).toBe(false);
    expect(ok(MAX_SNAPSHOT_EXPIRY_HOURS + 1)).toBe(false);
    expect(ok(1.5)).toBe(false);
  });
});
