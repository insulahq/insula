import { describe, it, expect } from 'vitest';
import { bundleBrowseDomainsResponseSchema } from '@insula/api-contracts';
import { domainsInDump } from './shared.js';

const ID = '6f1c1f0e-6a55-4d0f-9a35-3d1f3b8b7c11';

describe('domainsInDump', () => {
  it('names each domain, read from the column of the dump', () => {
    const domains = domainsInDump({ tables: { domains: [{ id: ID, tenant_id: 't1', domain_name: 'shop.example.test' }] } });
    expect(domains).toEqual([{ id: ID, hostname: 'shop.example.test' }]);
    expect(() => bundleBrowseDomainsResponseSchema.parse({ bundleId: 'b1', domains })).not.toThrow();
  });

  it('answers an empty list for a bundle without domains', () => {
    expect(domainsInDump({ tables: {} })).toEqual([]);
  });
});
