import { describe, it, expect } from 'vitest';
import { redactUrl } from './redact-url.js';

describe('redactUrl', () => {
  it.each([
    ['/api/v1/system-backup/secrets/download/uuid.123.mac', '/api/v1/system-backup/secrets/download/[REDACTED]'],
    ['/api/v1/admin/tenant-bundles/exports/eyJ2IjoxfQ.mac', '/api/v1/admin/tenant-bundles/exports/[REDACTED]'],
    ['/api/v1/preview/tok123/', '/api/v1/preview/[REDACTED]/'],
    ['/api/v1/preview/tok123/assets/app.js?x=1', '/api/v1/preview/[REDACTED]/assets/app.js?x=1'],
    ['/api/v1/admin/nodes/n1/terminal/ws?sessionId=s&token=T&jwt=J&replica=r',
      '/api/v1/admin/nodes/n1/terminal/ws?sessionId=s&token=[REDACTED]&jwt=[REDACTED]&replica=[REDACTED]'],
    ['/api/v1/oidc/callback?code=C&state=S', '/api/v1/oidc/callback?code=[REDACTED]&state=[REDACTED]'],
    ['/login?login_code=X', '/login?login_code=[REDACTED]'],
    ['/api/v1/tenants?limit=10', '/api/v1/tenants?limit=10'],
    ['/api/v1/admin/tenant-bundles', '/api/v1/admin/tenant-bundles'],
  ])('%s', (input, expected) => {
    expect(redactUrl(input)).toBe(expected);
  });
});
