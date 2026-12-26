/**
 * Round-4 Phase C: tenant-panel subscription viewing hook.
 *
 * Backend endpoint: `GET /api/v1/tenants/:id/subscription` — now
 * accessible to tenant_admin + tenant_user (scoped to the
 * authenticated tenant's own id via requireTenantAccess).
 *
 * PATCH remains admin/billing-only, so there is no mutation hook
 * here.
 */

import type { SubscriptionResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export function useSubscription(tenantId: string | undefined) {
  return useQuery({
    queryKey: ['subscription', tenantId],
    queryFn: () =>
      apiFetch<{ data: SubscriptionResponse }>(`/api/v1/tenants/${tenantId}/subscription`),
    enabled: Boolean(tenantId),
    staleTime: 60_000,
  });
}
