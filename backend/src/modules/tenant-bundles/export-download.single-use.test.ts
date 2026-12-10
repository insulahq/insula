/**
 * The token-authenticated bundle download spends its link before it reads
 * anything. Source-level, like import-routes.access.test.ts: the handler
 * streams from a backup store a unit test cannot stand up; the claim itself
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

  it('claims the link after verifying it and before touching the bundle', () => {
    const verify = body.indexOf('verifyExportToken(');
    const claim = body.indexOf('claimLinkToken(');
    const read = body.indexOf('bundleReadStore(');
    expect(verify).toBeGreaterThan(-1);
    expect(claim).toBeGreaterThan(verify);
    expect(read).toBeGreaterThan(claim);
    expect(body).toMatch(/if \(!\(await claimLinkToken\([^)]*\)\)\) \{\s*throw new ApiError\('TOKEN_USED'/);
  });
});
