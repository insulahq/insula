import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  ApiEnvelope,
  CreateSftpUserInput,
  RotateSftpPasswordInput,
  SftpAuditLogEntry,
  SftpConnectionInfo,
  SftpPasswordResponse,
  SftpUserSavedResponse,
  SftpUserWithKeysResponse,
  UpdateSftpUserInput,
} from '@insula/api-contracts';

export function useSftpUsers(tenantId: string | undefined) {
  return useQuery({
    queryKey: ['sftp-users', tenantId],
    queryFn: () => apiFetch<ApiEnvelope<readonly SftpUserWithKeysResponse[]>>(`/api/v1/tenants/${tenantId}/sftp-users`),
    enabled: Boolean(tenantId),
  });
}

export function useCreateSftpUser(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateSftpUserInput) =>
      apiFetch<ApiEnvelope<SftpUserSavedResponse>>(`/api/v1/tenants/${tenantId}/sftp-users`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['sftp-users', tenantId] }); },
  });
}

export function useUpdateSftpUser(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, input }: { userId: string; input: UpdateSftpUserInput }) =>
      apiFetch<ApiEnvelope<SftpUserSavedResponse>>(`/api/v1/tenants/${tenantId}/sftp-users/${userId}`, {
        method: 'PATCH',
        body: JSON.stringify(input),
      }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['sftp-users', tenantId] }); },
  });
}

export function useDeleteSftpUser(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (userId: string) =>
      apiFetch<void>(`/api/v1/tenants/${tenantId}/sftp-users/${userId}`, { method: 'DELETE' }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['sftp-users', tenantId] }); },
  });
}

export function useRotateSftpPassword(tenantId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ userId, input }: { userId: string; input?: RotateSftpPasswordInput }) =>
      apiFetch<ApiEnvelope<SftpPasswordResponse>>(`/api/v1/tenants/${tenantId}/sftp-users/${userId}/rotate-password`, {
        method: 'POST',
        body: JSON.stringify(input ?? {}),
      }),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['sftp-users', tenantId] }); },
  });
}

export function useSftpConnectionInfo(tenantId: string | undefined) {
  return useQuery({
    queryKey: ['sftp-connection-info', tenantId],
    queryFn: () => apiFetch<ApiEnvelope<SftpConnectionInfo>>(`/api/v1/tenants/${tenantId}/sftp-users/connection-info`),
    enabled: Boolean(tenantId),
  });
}

export function useSftpAuditLog(tenantId: string | undefined, limit = 50, offset = 0) {
  return useQuery({
    queryKey: ['sftp-audit', tenantId, limit, offset],
    queryFn: () => apiFetch<ApiEnvelope<readonly SftpAuditLogEntry[]>>(`/api/v1/tenants/${tenantId}/sftp-audit?limit=${limit}&offset=${offset}`),
    enabled: Boolean(tenantId),
  });
}
