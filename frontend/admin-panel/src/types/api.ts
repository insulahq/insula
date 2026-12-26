// Re-export shared contract types (single source of truth)
export type {
  TenantResponse as Tenant,
  TenantListResponse,
  DomainResponse as Domain,
  DomainListResponse,
  PaginationMeta,
  CronJobResponse as CronJob,
  CronJobListResponse,
  DashboardResponse as DashboardMetrics,
  MetricsResponse,
  SubscriptionResponse,
  HostingPlan,
  DnsRecordResponse,
  HostingSettingsResponse,
  ProtectedDirectoryResponse,
  ProtectedDirectoryUserResponse,
  TlsSettingsResponse,
} from '@insula/api-contracts';

export { MAX_PAGE_LIMIT } from '@insula/api-contracts';

// Generic paginated response for hooks — also from contracts
export type { PaginationMeta as PaginationInfo } from '@insula/api-contracts';

// Re-export deployment type from the new hook
export type { Deployment } from '@/hooks/use-deployments';

// Re-export catalog entry type from the new hook
export type { CatalogEntry } from '@/hooks/use-catalog';

export type { PaginatedResponse } from '@insula/api-contracts';
