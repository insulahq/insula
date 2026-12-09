import { describe, expect, it } from 'vitest';
import { zitiHostTargetFor } from './host-target.js';

describe('zitiHostTargetFor', () => {
  it('a single-component catalog app: the deployment-named Service and its ingress port', () => {
    expect(zitiHostTargetFor({
      namespace: 'tenant-a',
      deploymentName: 'blog',
      catalogEntry: { type: 'runtime', components: [{ name: 'web', ports: [{ port: 8080, ingress: true }] }] },
      customSpec: null,
    })).toEqual({ address: 'blog.tenant-a.svc.cluster.local', port: 8080 });
  });

  it('a multi-component app: the component that owns the ingress port', () => {
    expect(zitiHostTargetFor({
      namespace: 'tenant-a',
      deploymentName: 'shop',
      catalogEntry: {
        type: 'application',
        components: [
          { name: 'db', ports: [{ port: 5432 }] },
          { name: 'app', ports: [{ port: 3000, ingress: true }] },
        ],
      },
      customSpec: null,
    })).toEqual({ address: 'shop-app.tenant-a.svc.cluster.local', port: 3000 });
  });

  it('a database has nothing to host', () => {
    expect(zitiHostTargetFor({
      namespace: 'tenant-a',
      deploymentName: 'pg',
      catalogEntry: { type: 'database', components: [{ name: 'pg', ports: [{ port: 5432 }] }] },
      customSpec: null,
    })).toBeNull();
  });

  it('a custom deployment: the Service its ingress-eligible port gets, port suffix included', () => {
    expect(zitiHostTargetFor({
      namespace: 'tenant-a',
      deploymentName: 'api',
      catalogEntry: null,
      customSpec: {
        services: {
          main: { ports: [{ name: 'http', containerPort: 9000, exposeAsService: true, ingressEligible: true }] },
        },
      },
    })).toEqual({ address: 'api-http.tenant-a.svc.cluster.local', port: 9000 });
  });

  it('a custom deployment with no exposed ingress port has nothing to host', () => {
    expect(zitiHostTargetFor({
      namespace: 'tenant-a',
      deploymentName: 'worker',
      catalogEntry: null,
      customSpec: { services: { main: { ports: [{ name: 'metrics', containerPort: 9100, ingressEligible: false }] } } },
    })).toBeNull();
  });

  it('a custom deployment whose route is pinned to another port: that port, as the Ingress routes it', () => {
    expect(zitiHostTargetFor({
      namespace: 'tenant-a',
      deploymentName: 'api',
      catalogEntry: null,
      customSpec: {
        services: {
          main: {
            ports: [
              { name: 'http', containerPort: 9000, exposeAsService: true, ingressEligible: true },
              { name: 'admin', containerPort: 9001, exposeAsService: true, ingressEligible: true },
            ],
          },
        },
      },
      pinnedPort: 9001,
    })).toEqual({ address: 'api-admin.tenant-a.svc.cluster.local', port: 9001 });
  });
});
