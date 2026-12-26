import type { SftpUserResponse } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type { PaginatedResponse } from '@/types/api';
import { resortPlaceholder } from '@/hooks/resort-placeholder';

/** One SFTP account with the tenant that owns it. */
export interface AdminSftpUser {
  readonly id: string;
  readonly tenantId: string;
  readonly username: string;
  readonly homePath: string;
  readonly description: string | null;
  readonly enabled: number;
  readonly lastLoginAt: string | null;
  readonly createdAt: string;
  readonly tenantName: string | null;
}

interface UseSftpUsersParams {
  readonly limit?: number;
  readonly cursor?: string;
  readonly search?: string;
  /**
   * `field:asc|desc` — the server orders (and pages) the whole list by it.
   */
  readonly sort?: string;
}

/**
 * Every SFTP account.
 *
 * The listing is operator-only at the API — the blanket tenant
 * hooks on that route file do not restrict an `/admin/*` path, so it names
 * `requireRole` itself. Worth knowing here: a tenant-panel caller gets 403,
 * not an empty list.
 */
export function useSftpUsers(params: UseSftpUsersParams = {}) {
  const { limit, cursor, search, sort } = params;
  const qs = new URLSearchParams();
  if (limit) qs.set('limit', String(limit));
  if (cursor) qs.set('cursor', cursor);
  if (search) qs.set('search', search);
  if (sort) qs.set('sort', sort);

  const q = qs.toString();

  return useQuery({
    queryKey: ['sftp-users', 'all', { limit, cursor, search, sort }],
    queryFn: () => apiFetch<PaginatedResponse<AdminSftpUser>>(`/api/v1/admin/sftp-users${q ? `?${q}` : ''}`),
    ...resortPlaceholder<PaginatedResponse<AdminSftpUser>>({ limit, search }, sort, cursor),
  });
}

/** One tenant's SFTP accounts: all of them, without paging. */
export function useTenantSftpUsers(tenantId: string) {
  return useQuery({
    queryKey: ['sftp-users', tenantId],
    queryFn: () => apiFetch<{ data: readonly SftpUserResponse[] }>(`/api/v1/tenants/${tenantId}/sftp-users`),
  });
}
