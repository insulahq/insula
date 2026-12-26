// Re-export shared contract types (single source of truth)
export type {
  DomainResponse as Domain,
  DomainListResponse,
  CronJobResponse as CronJob,
  CronJobListResponse,
  DeploymentResponse as Deployment,
  DeploymentListResponse,
  PaginationMeta,
  DnsRecordResponse,
  HostingSettingsResponse,
  ProtectedDirectoryResponse,
  ProtectedDirectoryUserResponse,
  CatalogEntryResponse as CatalogEntry,
  CatalogEntryVersionResponse,
  DeploymentUpgradeResponse,
  Parameter,
  DeletePreviewResponse,
  DeletePreviewRoute,
  StorageFolder,
  StorageFolderListResponse,
} from '@insula/api-contracts';

export { MAX_PAGE_LIMIT } from '@insula/api-contracts';

export type { PaginatedResponse } from '@insula/api-contracts';
