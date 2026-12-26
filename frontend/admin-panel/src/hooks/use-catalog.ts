import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  ApiEnvelope,
  CatalogEntryListResponse,
  CatalogEntryResponse,
  CatalogEntryVersionResponse,
  UpdateCatalogBadgesRequest,
} from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

export type CatalogEntry = CatalogEntryResponse;
export type CatalogEntryVersion = CatalogEntryVersionResponse;

export function useCatalog(type?: string) {
  const params = new URLSearchParams();
  if (type) params.set('type', type);
  params.set('limit', '100');
  const qs = params.toString();

  return useQuery({
    queryKey: ['catalog', type],
    queryFn: () => apiFetch<CatalogEntryListResponse>(`/api/v1/catalog?${qs}`),
    staleTime: 60_000,
  });
}

export function useCatalogEntry(id: string | undefined) {
  return useQuery({
    queryKey: ['catalog', id],
    queryFn: () => apiFetch<ApiEnvelope<CatalogEntry>>(`/api/v1/catalog/${id}`),
    enabled: Boolean(id),
  });
}

export function useCatalogEntryVersions(entryId: string | undefined) {
  return useQuery({
    queryKey: ['catalog', entryId, 'versions'],
    queryFn: () => apiFetch<{ data: CatalogEntryVersion[] }>(`/api/v1/catalog/${entryId}/versions`),
    enabled: Boolean(entryId),
    staleTime: 300_000,
  });
}

export function useUpdateCatalogBadges() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ id, ...body }: UpdateCatalogBadgesRequest & { readonly id: string }) =>
      apiFetch<{ data: CatalogEntry }>(`/api/v1/admin/catalog/${id}/badges`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['catalog'] });
    },
  });
}
