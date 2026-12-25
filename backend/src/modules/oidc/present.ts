import type { oidcProviders } from '../../db/schema.js';

/** A provider as the API shows it: without the client secret, encrypted or not. */
export function presentOidcProvider(p: typeof oidcProviders.$inferSelect) {
  return {
    id: p.id,
    displayName: p.displayName,
    issuerUrl: p.issuerUrl,
    clientId: p.clientId,
    panelScope: p.panelScope,
    enabled: Boolean(p.enabled),
    backchannelLogoutEnabled: Boolean(p.backchannelLogoutEnabled),
    autoProvision: Boolean(p.autoProvision),
    defaultRole: p.defaultRole,
    trustUnverifiedEmail: Boolean(p.trustUnverifiedEmail),
    additionalClaims: p.additionalClaims ?? [],
    displayOrder: p.displayOrder,
    discoveryMetadata: p.discoveryMetadata,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}
