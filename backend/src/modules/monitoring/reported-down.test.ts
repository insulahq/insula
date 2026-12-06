import { describe, it, expect, vi } from 'vitest';
import { reportedDownServiceSource, serviceLabelsIn } from './reported-down.js';
import type { LiveRouteIndex } from '../traffic/live-ingress-routes.js';
import type { LiveRoute } from '../traffic/traefik-routes.js';

const route = (namespace: string, entryPoints: string[]): LiveRoute => ({
  namespace, objectName: 'site', entryPoints, match: 'Host(`a.example.test`)', backendService: 'site',
});

const DOWN_HTTPS = 'tenant-down-site-0123456789abcdef0123@kubernetescrd';
const DOWN_HTTP = 'tenant-down-site-http-0123456789abcdef01@kubernetescrd';
const UP_HTTPS = 'tenant-up-site-fedcba98765432100123@kubernetescrd';

const index: LiveRouteIndex = new Map([
  [DOWN_HTTPS, route('tenant-down', ['websecure'])],
  [DOWN_HTTP, route('tenant-down', ['web'])],
  [UP_HTTPS, route('tenant-up', ['websecure'])],
  // Not a label Traefik produces: never put into a PromQL regex.
  ['tenant-down-weird.*@kubernetescrd', route('tenant-down', ['websecure'])],
]);

describe('serviceLabelsIn', () => {
  it('selects the HTTPS routes of the reported namespaces, exactly', () => {
    expect(serviceLabelsIn(index, new Set(['tenant-down']))).toEqual([DOWN_HTTPS]);
  });

  it('selects nothing for a namespace with no routes, or no namespaces', () => {
    expect(serviceLabelsIn(index, new Set(['tenant-other']))).toEqual([]);
    expect(serviceLabelsIn(index, new Set())).toEqual([]);
  });
});

describe('reportedDownServiceSource', () => {
  const dbReturning = (namespaces: string[]) => ({
    execute: vi.fn(async () => ({ rows: namespaces.map((namespace) => ({ namespace })) })),
  });

  it('does not read the routes while no tenant is reported down', async () => {
    const routes = vi.fn(async () => index);
    const source = reportedDownServiceSource(dbReturning([]) as never, routes);
    expect(await source(420)).toEqual([]);
    expect(routes).not.toHaveBeenCalled();
  });

  it('maps the reported namespaces to their HTTPS route labels', async () => {
    const source = reportedDownServiceSource(dbReturning(['tenant-down']) as never, async () => index);
    expect(await source(420)).toEqual([DOWN_HTTPS]);
  });

  it('lets a failing route read reach the caller (the evaluator then counts every route)', async () => {
    const source = reportedDownServiceSource(dbReturning(['tenant-down']) as never, async () => { throw new Error('IngressRoute list timed out after 3000ms'); });
    await expect(source(420)).rejects.toThrow('timed out');
  });
});
