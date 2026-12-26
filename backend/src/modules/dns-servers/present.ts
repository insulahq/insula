import type { dnsServers } from '../../db/schema.js';

/** A DNS server as the API shows it: without its connection credentials, encrypted or not. */
export function presentDnsServer(s: typeof dnsServers.$inferSelect) {
  return {
    id: s.id,
    displayName: s.displayName,
    providerType: s.providerType,
    zoneDefaultKind: s.zoneDefaultKind,
    groupId: s.groupId,
    role: s.role,
    isDefault: Boolean(s.isDefault),
    enabled: Boolean(s.enabled),
    lastHealthCheck: s.lastHealthCheck,
    lastHealthStatus: s.lastHealthStatus,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}
