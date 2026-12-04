/**
 * What GET /tenants/:tenantId/resource-usage reports: the tenant's namespace
 * quotas, used vs hard, as Kubernetes quantity strings ("500m", "4Gi").
 *
 * The namespace carries TWO quotas (k8s-provisioner/service.ts): `<ns>-quota`
 * (scoped to tenant-default Pods: CPU and memory) and `<ns>-storage-quota`
 * (namespace-wide: `requests.storage`). The route read storage from the first
 * one only, where current namespaces no longer have it, so storage read "0"
 * of "0". Storage now comes from the storage quota, and from the pod quota
 * only in a namespace that still has the older single-quota shape.
 */

/** The part of a ResourceQuota this reads. */
export interface QuotaStatus {
  readonly used?: Record<string, string>;
  readonly hard?: Record<string, string>;
}

export interface UsedOfLimit {
  readonly used: string;
  readonly limit: string;
}

export interface ResourceUsage {
  readonly cpu: UsedOfLimit;
  readonly memory: UsedOfLimit;
  readonly storage: UsedOfLimit;
}

/**
 * `pods` is `<ns>-quota` and `storage` is `<ns>-storage-quota`; either is null
 * when the namespace has no such quota (read as zeros: no quota, not no use).
 */
export function resourceUsageFrom(pods: QuotaStatus | null, storage: QuotaStatus | null): ResourceUsage {
  const used = pods?.used ?? {};
  const hard = pods?.hard ?? {};
  const storageQuota = storage?.hard?.['requests.storage'] !== undefined ? storage : pods;
  return {
    // `requests.cpu`: the pod quota no longer carries `limits.cpu`, which
    // charged every container its whole ceiling.
    cpu: {
      used: used['requests.cpu'] ?? used['limits.cpu'] ?? '0',
      limit: hard['requests.cpu'] ?? hard['limits.cpu'] ?? '0',
    },
    memory: { used: used['limits.memory'] ?? '0', limit: hard['limits.memory'] ?? '0' },
    storage: {
      used: storageQuota?.used?.['requests.storage'] ?? '0',
      limit: storageQuota?.hard?.['requests.storage'] ?? '0',
    },
  };
}
