import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { CreateDnsProviderGroupRequest, CreateDnsServerRequest, DnsProviderGroupResponse, DnsServerResponse } from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

// ─── DNS Servers ────────────────────────────────────────────────────────────

export type DnsServer = DnsServerResponse;

export function useDnsServers() {
  return useQuery({
    queryKey: ['dns-servers'],
    queryFn: () => apiFetch<{ data: readonly DnsServer[] }>('/api/v1/admin/dns-servers'),
  });
}

/** Wire shape from @insula/api-contracts. */
type CreateDnsServerInput = CreateDnsServerRequest;

export function useCreateDnsServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDnsServerInput) =>
      apiFetch<{ data: DnsServer }>('/api/v1/admin/dns-servers', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['dns-servers'] });
      qc.invalidateQueries({ queryKey: ['dns-provider-groups'] });
    },
  });
}

export function useUpdateDnsServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: Partial<CreateDnsServerInput> & { id: string }) =>
      apiFetch<{ data: DnsServer }>(`/api/v1/admin/dns-servers/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['dns-servers'] });
      qc.invalidateQueries({ queryKey: ['dns-provider-groups'] });
    },
  });
}

export function useDeleteDnsServer() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/v1/admin/dns-servers/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['dns-servers'] });
      qc.invalidateQueries({ queryKey: ['dns-provider-groups'] });
    },
  });
}

export function useTestDnsServer() {
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ data: { status: string; message?: string; version?: string } }>(`/api/v1/admin/dns-servers/${id}/test`, { method: 'POST' }),
  });
}

// ─── DNS Provider Groups ────────────────────────────────────────────────────

export function useDnsProviderGroups() {
  return useQuery({
    queryKey: ['dns-provider-groups'],
    queryFn: () => apiFetch<{ data: readonly DnsProviderGroupResponse[] }>('/api/v1/admin/dns-provider-groups'),
  });
}

/** Wire shape from @insula/api-contracts. */
type CreateDnsProviderGroupInput = CreateDnsProviderGroupRequest;

export function useCreateDnsProviderGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateDnsProviderGroupInput) =>
      apiFetch<{ data: DnsProviderGroupResponse }>('/api/v1/admin/dns-provider-groups', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['dns-provider-groups'] }); },
  });
}

export function useUpdateDnsProviderGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...input }: Partial<CreateDnsProviderGroupInput> & { id: string }) =>
      apiFetch<{ data: DnsProviderGroupResponse }>(`/api/v1/admin/dns-provider-groups/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['dns-provider-groups'] }); },
  });
}

export function useDeleteDnsProviderGroup() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/v1/admin/dns-provider-groups/${id}`, { method: 'DELETE' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['dns-provider-groups'] }); },
  });
}
