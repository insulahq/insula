import { describe, it, expect, vi } from 'vitest';
import type { NoticeOutcome } from '../notifications/events.js';
import {
  DOWN_GRACE_MS,
  parseOutage,
  readReloaderState,
  runReloaderTick,
  type ReloaderOutage,
  type ReloaderState,
} from './scheduler.js';

/** A cluster and a settings row that live across ticks. */
function world() {
  const w = {
    state: 'up' as ReloaderState,
    now: Date.parse('2030-01-01T00:00:00Z'),
    outage: null as ReloaderOutage | null,
    notifyDown: vi.fn(async (): Promise<NoticeOutcome> => 'told'),
    notifyRecovered: vi.fn(async (): Promise<NoticeOutcome> => 'told'),
    tick: async () => {},
  };
  w.tick = () => runReloaderTick({
    readState: async () => w.state,
    readOutage: async () => w.outage,
    writeOutage: async (o) => { w.outage = o; },
    clearOutage: async () => { w.outage = null; },
    notifyDown: w.notifyDown,
    notifyRecovered: w.notifyRecovered,
    now: () => new Date(w.now),
  });
  return w;
}

describe('runReloaderTick', () => {
  it('alerts once when Reloader stays down, and once when it is back', async () => {
    const w = world();
    w.state = 'down';
    await w.tick();
    expect(w.notifyDown).not.toHaveBeenCalled();
    w.now += DOWN_GRACE_MS;
    await w.tick();
    await w.tick();
    expect(w.notifyDown).toHaveBeenCalledTimes(1);

    w.state = 'up';
    await w.tick();
    await w.tick();
    expect(w.notifyRecovered).toHaveBeenCalledTimes(1);
    expect(w.outage).toBeNull();
  });

  it('says nothing about a short restart', async () => {
    const w = world();
    w.state = 'down';
    await w.tick();
    w.now += DOWN_GRACE_MS - 1;
    await w.tick();
    w.state = 'up';
    await w.tick();
    expect(w.notifyDown).not.toHaveBeenCalled();
    expect(w.notifyRecovered).not.toHaveBeenCalled();
    expect(w.outage).toBeNull();
  });

  it('treats a missing Reloader as an outage', async () => {
    const w = world();
    w.state = 'missing';
    await w.tick();
    w.now += DOWN_GRACE_MS;
    await w.tick();
    expect(w.notifyDown).toHaveBeenCalledWith('missing', expect.anything());
  });

  it('keeps an open outage when the cluster cannot be read', async () => {
    const w = world();
    w.state = 'down';
    await w.tick();
    const open = w.outage;
    w.state = 'unknown';
    w.now += DOWN_GRACE_MS;
    await w.tick();
    expect(w.outage).toBe(open);
    expect(w.notifyDown).not.toHaveBeenCalled();
  });

  it('sends either notice again when its dispatch failed', async () => {
    const w = world();
    w.state = 'down';
    await w.tick();
    w.now += DOWN_GRACE_MS;
    w.notifyDown.mockResolvedValueOnce('failed');
    await w.tick();
    expect(w.outage?.alertedAt).toBeNull();
    await w.tick();
    expect(w.notifyDown).toHaveBeenCalledTimes(2);

    w.state = 'up';
    w.notifyRecovered.mockResolvedValueOnce('failed');
    await w.tick();
    expect(w.outage).not.toBeNull();
    await w.tick();
    expect(w.notifyRecovered).toHaveBeenCalledTimes(2);
    expect(w.outage).toBeNull();
  });
});

describe('readReloaderState', () => {
  const log = { warn: vi.fn() };
  const apps = (read: () => Promise<unknown>) => ({ readNamespacedDeployment: read }) as never;

  it.each([
    ['up', async () => ({ status: { readyReplicas: 1 } })],
    ['down', async () => ({ status: {} })],
    ['missing', async () => { throw Object.assign(new Error('gone'), { code: 404 }); }],
    ['unknown', async () => { throw new Error('timeout'); }],
  ] as const)('reads %s', async (expected, read) => {
    expect(await readReloaderState(apps(read), log)).toBe(expected);
  });
});

describe('parseOutage', () => {
  it('ignores a row it did not write', () => {
    for (const bad of [null, '', 'x', 'null', '{}', '{"downSince":"never"}']) expect(parseOutage(bad)).toBeNull();
  });
});
