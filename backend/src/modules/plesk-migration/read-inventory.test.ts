import { describe, it, expect } from 'vitest';
import type { PleskInventory } from '@insula/api-contracts';
import { readInventory } from './routes.js';

const stored = (subscription: object) => ({
  pleskVersion: null, osVersion: null, passwordStorage: null,
  subscriptions: [{
    name: 'example.test', sysUser: null, domains: [], databases: [], mailboxes: [],
    cronCount: 0, mailBytes: null, ...subscription,
  }],
}) as unknown as PleskInventory;

describe('readInventory', () => {
  it('fills in fields a snapshot from an older release does not have', () => {
    expect(readInventory(stored({}))?.subscriptions[0]?.cronLines).toEqual([]);
  });

  it('answers a damaged snapshot as it is stored', () => {
    const damaged = stored({ mailBytes: 'many' });
    expect(readInventory(damaged)).toBe(damaged);
  });

  it('answers null for a discovery without a snapshot', () => {
    expect(readInventory(null)).toBeNull();
  });
});
