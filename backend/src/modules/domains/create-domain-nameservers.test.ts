/**
 * A domain the platform would run a zone for, in a provider group with no
 * nameservers, is refused BEFORE its row is written. It used to be refused
 * after the insert, so the row stayed and the retry the error asked for
 * failed as a duplicate.
 */
import { describe, it, expect, vi } from 'vitest';

const nsHostnames: { value: string[] } = { value: [] };
vi.mock('../dns-servers/service.js', () => ({
  getActiveServersForDomain: vi.fn().mockResolvedValue([]),
  getActiveServersForDomainGroup: vi.fn().mockResolvedValue([{ id: 's1', providerType: 'powerdns', enabled: 1, role: 'primary' }]),
  getProviderForServer: vi.fn(),
  getDefaultGroup: vi.fn().mockResolvedValue(null),
  getPrimaryServersForGroup: vi.fn().mockResolvedValue([]),
  getActiveServers: vi.fn().mockResolvedValue([]),
  getProviderGroupById: vi.fn().mockImplementation(async () => ({ id: 'g1', nsHostnames: nsHostnames.value })),
}));
vi.mock('../tenants/service.js', () => ({
  // The system tenant skips the reserved-name and overlap checks, which are
  // not what this test is about.
  getTenantById: vi.fn().mockResolvedValue({ id: 't1', name: 'Example', status: 'active', isSystem: true }),
}));

const { createDomain } = await import('./service.js');

function trackingDb() {
  const transaction = vi.fn();
  const insert = vi.fn();
  return { db: { transaction, insert } as unknown as Parameters<typeof createDomain>[0], transaction, insert };
}

describe('createDomain with a provider group that has no nameservers', () => {
  it('refuses a primary domain and writes nothing', async () => {
    nsHostnames.value = [];
    const { db, transaction, insert } = trackingDb();
    await expect(createDomain(db, 't1', { domain_name: 'example.test', dns_mode: 'primary', dns_group_id: 'g1' } as never))
      .rejects.toMatchObject({ code: 'DNS_GROUP_MISSING_NAMESERVERS', status: 400 });
    expect(transaction).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });

  it('does not ask for nameservers when the customer runs the DNS (cname mode)', async () => {
    nsHostnames.value = [];
    const { db, transaction } = trackingDb();
    transaction.mockRejectedValueOnce(new Error('reached the insert'));
    await expect(createDomain(db, 't1', { domain_name: 'example.test', dns_mode: 'cname', dns_group_id: 'g1' } as never))
      .rejects.toThrow('reached the insert');
  });
});
