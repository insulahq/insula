import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeploymentNetworkAccessResponse } from '@insula/api-contracts';
import NetworkAccessSection from '../components/NetworkAccessSection';

const state = vi.hoisted(() => ({ config: null as unknown }));

vi.mock('@/hooks/use-deployment-network-access', () => ({
  useDeploymentNetworkAccess: () => ({ data: state.config, isLoading: false }),
  useUpsertDeploymentNetworkAccess: () => ({ mutateAsync: vi.fn(), isPending: false, error: null }),
}));
vi.mock('@/hooks/use-ziti-providers', () => ({
  useZitiProviders: () => ({ data: [{ id: 'zp-1', name: 'corp', controllerUrl: 'https://ctrl.example.test' }] }),
}));
vi.mock('@/hooks/use-zrok-providers', () => ({ useZrokProviders: () => ({ data: [] }) }));

function config(over: Partial<DeploymentNetworkAccessResponse>): DeploymentNetworkAccessResponse {
  return {
    deploymentId: 'dep-1',
    mode: 'tunneler',
    zitiProviderId: 'zp-1',
    zitiServiceName: 'blog-svc',
    zrokProviderId: null,
    zrokShareToken: null,
    passIdentityHeaders: true,
    provisioned: true,
    lastError: null,
    lastReconciledAt: null,
    publicIngressSuppressed: true,
    zitiHost: { address: 'blog.tenant-a.svc.cluster.local', port: 8080 },
    ...over,
  };
}

function renderSection() {
  return render(
    <MemoryRouter>
      <NetworkAccessSection tenantId="t-1" deploymentId="dep-1" deploymentName="blog" />
    </MemoryRouter>,
  );
}

describe('NetworkAccessSection — Ziti tunneler', () => {
  beforeEach(() => { state.config = null; });

  it('tells the tenant where their Ziti service must forward to', () => {
    state.config = config({});
    renderSection();
    expect(screen.getByTestId('network-ziti-host-address')).toHaveTextContent('blog.tenant-a.svc.cluster.local');
    expect(screen.getByTestId('network-ziti-host-port')).toHaveTextContent('8080');
    expect(screen.getByTestId('network-ziti-host')).toHaveTextContent('blog-svc');
  });

  it('says so when the app has no port to forward to', () => {
    state.config = config({ zitiHost: null });
    renderSection();
    expect(screen.getByTestId('network-ziti-host')).toHaveTextContent(/no web port/);
    expect(screen.queryByTestId('network-ziti-host-address')).toBeNull();
  });

  it('offers no identity-header forwarding — the tunneler forwards TCP and cannot add headers', () => {
    state.config = config({});
    renderSection();
    expect(screen.queryByText(/Forward mesh identity headers/)).toBeNull();
  });

  it('a public app on a domain a Ziti-mode app uses is told why it is not public', () => {
    state.config = config({ mode: 'public', zitiProviderId: null, zitiServiceName: null, provisioned: false, zitiHost: null });
    renderSection();
    expect(screen.getByTestId('network-access-shared-domain')).toHaveTextContent(/shares a\s+domain with an app in Ziti mode/);
  });
});
