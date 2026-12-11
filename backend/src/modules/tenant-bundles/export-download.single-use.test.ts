/**
 * The token-authenticated bundle download spends its link once the bundle is
 * found and readable, and before it streams any of it. Source-level, like
 * import-routes.access.test.ts: the handler streams from a backup store a
 * unit test cannot stand up; the claim itself
 * is exercised against Postgres in shared/spent-link-tokens.integration.test.ts
 * and end to end on DEV.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(join(HERE, 'routes.ts'), 'utf8');
const handler = SRC.slice(SRC.indexOf("'/admin/tenant-bundles/exports/:token'"));
const body = handler.slice(0, handler.indexOf('\n  );\n'));

describe('bundle download links are single-use', () => {
  it('finds the handler', () => {
    expect(body.length).toBeGreaterThan(200);
  });

  it('claims the link after the bundle is found, and before streaming it', () => {
    const verify = body.indexOf('verifyExportToken(');
    const lookup = body.indexOf('store.open(');
    const claim = body.indexOf('claimLinkToken(');
    const stream = body.indexOf('streamZipExport(');
    expect(verify).toBeGreaterThan(-1);
    expect(lookup).toBeGreaterThan(verify);
    // A link that only met a missing bundle is not spent.
    expect(claim).toBeGreaterThan(lookup);
    expect(stream).toBeGreaterThan(claim);
    expect(body.indexOf('streamEncryptedExport(')).toBeGreaterThan(claim);
    expect(body).toMatch(/if \(!\(await claimLinkToken\([^)]*\)\)\) \{\s*throw new ApiError\('TOKEN_USED'/);
  });
});
