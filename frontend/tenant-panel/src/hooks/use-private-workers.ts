import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import { applicationUsageKey } from '@/hooks/use-application-usage';
import type {
  ApiEnvelope,
  CreatePrivateWorkerInput,
  PrivateWorkerAuditListResponse,
  PrivateWorkerListResponse,
  PrivateWorkerResponse,
  PrivateWorkerSecretResponse,
} from '@insula/api-contracts';

// All envelopes follow the platform `{ data, error }` convention. The
// list / audit endpoints already return their own `{ items: [...] }`
// shape inside `data`, mirroring how the backend service layer wraps
// arrays elsewhere.

export function usePrivateWorkers(tenantId: string | undefined) {
  return useQuery({
    queryKey: ['private-workers', tenantId],
    queryFn: () =>
      apiFetch<ApiEnvelope<PrivateWorkerListResponse>>(
        `/api/v1/tenants/${tenantId}/private-workers`,
      ),
    enabled: Boolean(tenantId),
  });
}

export function usePrivateWorker(
  tenantId: string | undefined,
  workerId: string | undefined,
) {
  return useQuery({
    queryKey: ['private-workers', tenantId, workerId],
    queryFn: () =>
      apiFetch<ApiEnvelope<PrivateWorkerResponse>>(
        `/api/v1/tenants/${tenantId}/private-workers/${workerId}`,
      ),
    enabled: Boolean(tenantId) && Boolean(workerId),
  });
}

export function usePrivateWorkerAudit(
  tenantId: string | undefined,
  workerId: string | undefined,
  limit = 50,
) {
  return useQuery({
    queryKey: ['private-workers', tenantId, workerId, 'audit', limit],
    queryFn: () =>
      apiFetch<ApiEnvelope<PrivateWorkerAuditListResponse>>(
        `/api/v1/tenants/${tenantId}/private-workers/${workerId}/audit?limit=${limit}`,
      ),
    enabled: Boolean(tenantId) && Boolean(workerId),
  });
}

export function useCreatePrivateWorker(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePrivateWorkerInput) =>
      apiFetch<ApiEnvelope<PrivateWorkerSecretResponse>>(
        `/api/v1/tenants/${tenantId}/private-workers`,
        {
          method: 'POST',
          body: JSON.stringify(input),
        },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['private-workers', tenantId] });
      // A worker is an application on the subscription's limit.
      qc.invalidateQueries({ queryKey: applicationUsageKey(tenantId) });
    },
  });
}

export function useRotatePrivateWorker(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workerId: string) =>
      apiFetch<ApiEnvelope<PrivateWorkerSecretResponse>>(
        `/api/v1/tenants/${tenantId}/private-workers/${workerId}/rotate`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      ),
    onSuccess: (_data, workerId) => {
      qc.invalidateQueries({ queryKey: ['private-workers', tenantId] });
      qc.invalidateQueries({ queryKey: ['private-workers', tenantId, workerId] });
    },
  });
}

export function useRevokePrivateWorker(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workerId: string) =>
      apiFetch<ApiEnvelope<PrivateWorkerResponse>>(
        `/api/v1/tenants/${tenantId}/private-workers/${workerId}/revoke`,
        {
          method: 'POST',
          body: JSON.stringify({}),
        },
      ),
    onSuccess: (_data, workerId) => {
      qc.invalidateQueries({ queryKey: ['private-workers', tenantId] });
      qc.invalidateQueries({ queryKey: ['private-workers', tenantId, workerId] });
      // A revoked worker no longer counts against the application limit.
      qc.invalidateQueries({ queryKey: applicationUsageKey(tenantId) });
    },
  });
}

export function useDeletePrivateWorker(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (workerId: string) =>
      apiFetch<void>(
        `/api/v1/tenants/${tenantId}/private-workers/${workerId}`,
        { method: 'DELETE' },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['private-workers', tenantId] });
      qc.invalidateQueries({ queryKey: applicationUsageKey(tenantId) });
    },
  });
}
