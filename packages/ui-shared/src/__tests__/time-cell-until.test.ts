/**
 * The Expires column. A snapshot kept 30 days must read "in 30d" right after it
 * is taken, also when the browser's clock is a little behind the server's: the
 * formatter used to round up at every unit, which made that "in 31d".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatRelativeUntil } from '../components/ui/TimeCell';

const NOW = Date.parse('2026-11-29T00:00:00Z');
const at = (ms: number) => new Date(NOW + ms).toISOString();
const S = 1_000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;

describe('formatRelativeUntil', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['30 days and a second (browser behind the server)', 30 * D + S, 'in 30d'],
    ['a second short of 30 days', 30 * D - S, 'in 30d'],
    ['2 days and a minute', 2 * D + M, 'in 2d'],
    ['40 hours', 40 * H, 'in 2d'],
    ['30 hours', 30 * H, 'in 1d'],
    ['23 h 40 min', 23 * H + 40 * M, 'in 1d'],
    ['90 minutes', 90 * M, 'in 2h'],
    ['59 min 30 s', 59 * M + 30 * S, 'in 1h'],
    ['5 minutes', 5 * M, 'in 5m'],
    ['10 seconds', 10 * S, 'in 1m'],
  ])('%s → %s', (_, ms, text) => {
    expect(formatRelativeUntil(at(ms))).toBe(text);
  });

  it('says expired once the time has passed, and — without a time', () => {
    expect(formatRelativeUntil(at(-S))).toBe('expired');
    expect(formatRelativeUntil(null)).toBe('—');
  });
});
