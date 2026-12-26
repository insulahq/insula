import type { ActiveTasksSummary, ProvisioningStep, ProvisioningTaskResponse, ProvisioningTriggerResponse } from '@insula/api-contracts';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

// ─── Types ───────────────────────────────────────────────────────────────────

interface ActiveTask {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly type: string;
  readonly status: 'pending' | 'running' | 'completed' | 'failed';
  readonly currentStep: string | null;
  readonly completedSteps: number;
  readonly totalSteps: number;
}

// ─── Hooks ───────────────────────────────────────────────────────────────────

/** Poll active provisioning tasks for the header indicator */
export function useActiveTasks() {
  return useQuery({
    queryKey: ['provisioning-active-tasks'],
    queryFn: () => apiFetch<{ data: ActiveTasksSummary }>('/api/v1/admin/provisioning/tasks'),
    refetchInterval: 3_000, // Poll every 3s while tasks are active
    select: (res) => res.data,
  });
}

/** Get provisioning status for a specific tenant */
export function useProvisioningStatus(tenantId: string, enabled = true) {
  return useQuery({
    queryKey: ['provisioning-status', tenantId],
    queryFn: () => apiFetch<{ data: ProvisioningTaskResponse }>(`/api/v1/admin/tenants/${tenantId}/provision/status`),
    refetchInterval: 2_000, // Poll every 2s during provisioning
    enabled,
    select: (res) => res.data,
    retry: false, // Don't retry 404s
  });
}

/** Trigger namespace provisioning */
export function useTriggerProvisioning() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ tenantId, overrides }: { tenantId: string; overrides?: Record<string, string> }) =>
      apiFetch<{ data: ProvisioningTriggerResponse }>(`/api/v1/admin/tenants/${tenantId}/provision`, {
        method: 'POST',
        body: JSON.stringify({ overrides }),
      }),
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['provisioning-active-tasks'] });
      qc.invalidateQueries({ queryKey: ['provisioning-status', vars.tenantId] });
      qc.invalidateQueries({ queryKey: ['tenants'] });
    },
  });
}

/** Trigger decommission (delete K8s namespace) */
export function useTriggerDecommission() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tenantId: string) =>
      apiFetch<{ data: ProvisioningTriggerResponse }>(`/api/v1/admin/tenants/${tenantId}/decommission`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: (_data, tenantId) => {
      qc.invalidateQueries({ queryKey: ['provisioning-active-tasks'] });
      qc.invalidateQueries({ queryKey: ['provisioning-status', tenantId] });
      qc.invalidateQueries({ queryKey: ['tenants'] });
    },
  });
}

export type { ProvisioningTaskResponse, ProvisioningStep, ActiveTask, ActiveTasksSummary };
