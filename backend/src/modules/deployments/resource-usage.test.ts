import { describe, expect, it } from 'vitest';
import { resourceUsageFrom } from './resource-usage.js';

const pods = {
  used: { 'requests.cpu': '750m', 'limits.memory': '1Gi' },
  hard: { 'requests.cpu': '2', 'limits.memory': '4Gi' },
};

describe('resourceUsageFrom', () => {
  it('reads storage from the storage quota, where current namespaces keep it', () => {
    const storage = { used: { 'requests.storage': '3Gi' }, hard: { 'requests.storage': '10Gi' } };
    expect(resourceUsageFrom(pods, storage)).toEqual({
      cpu: { used: '750m', limit: '2' },
      memory: { used: '1Gi', limit: '4Gi' },
      storage: { used: '3Gi', limit: '10Gi' },
    });
  });

  it('falls back to the pod quota in a namespace with the older single-quota shape', () => {
    const legacy = {
      used: { ...pods.used, 'requests.storage': '1Gi' },
      hard: { ...pods.hard, 'requests.storage': '5Gi' },
    };
    expect(resourceUsageFrom(legacy, null).storage).toEqual({ used: '1Gi', limit: '5Gi' });
  });

  it('reads the older limits.cpu when requests.cpu is absent', () => {
    const old = { used: { 'limits.cpu': '1' }, hard: { 'limits.cpu': '4' } };
    expect(resourceUsageFrom(old, null).cpu).toEqual({ used: '1', limit: '4' });
  });

  it('reports zeros when the namespace has no quota at all', () => {
    expect(resourceUsageFrom(null, null)).toEqual({
      cpu: { used: '0', limit: '0' },
      memory: { used: '0', limit: '0' },
      storage: { used: '0', limit: '0' },
    });
  });
});
