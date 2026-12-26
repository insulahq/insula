import { describe, it, expect, vi } from 'vitest';
import { MAIL_SERVICE_PORTS } from '@insula/api-contracts';
import { enableEmailForDomain, disableEmailForDomain, getEmailDomain, listEmailDomains, updateEmailDomain, getEmailDomainDisablePreview, isMailStackUnconfigured, getEmailConnectionInfo } from './service.js';
import { getDefaultWebmailUrl } from '../webmail-settings/service.js';

// Mock DKIM generation
vi.mock('./dkim.js', () => ({
  generateDkimKeyPair: () => ({
    privateKey: '-----BEGIN PRIVATE KEY-----\nMOCK_PRIVATE\n-----END PRIVATE KEY-----',
    publicKey: '-----BEGIN PUBLIC KEY-----\nMOCK_PUBLIC\n-----END PUBLIC KEY-----',
  }),
  formatDkimDnsValue: (pub: string) => 'v=DKIM1; k=rsa; p=MOCK_PUBLIC',
}));

// Mock encrypt
vi.mock('../oidc/crypto.js', () => ({
  encrypt: (plaintext: string, _key: string) => `encrypted:${plaintext.slice(0, 10)}`,
}));

// Mock getTenantById (used by the assertTenantActive guard). Default: active.
vi.mock('../tenants/service.js', () => ({
  getTenantById: vi.fn().mockResolvedValue({ id: 'c1', status: 'active' }),
}));

// Mock DNS provisioning
vi.mock('./dns-provisioning.js', () => ({
  provisionEmailDns: vi.fn().mockResolvedValue(undefined),
  deprovisionEmailDns: vi.fn().mockResolvedValue(undefined),
}));

// Mock getActiveServersForDomain so it returns a primary+managed server
// for 'primary' mode tests and empty for 'cname' mode tests.
vi.mock('../dns-servers/service.js', () => ({
  getActiveServersForDomain: vi.fn().mockResolvedValue([
    { id: 'srv1', providerType: 'powerdns', enabled: 1, role: 'primary' },
  ]),
}));

// Mock notifications (fire-and-forget; must not throw)
vi.mock('../notifications/events.js', () => ({
  notifyTenantEmailBootstrapped: vi.fn().mockResolvedValue(undefined),
}));

// enableEmailForDomain refuses a NEW enable when the tenant's effective
// mailbox allowance is 0. Default to a normal plan allowance so every
// pre-existing test keeps exercising the enable path; the disabled case
// overrides this per-test.
vi.mock('../mailboxes/limit.js', () => ({
  getTenantMailboxLimit: vi.fn().mockResolvedValue({ limit: 50, source: 'plan' }),
}));

// Mock webmail-settings so getMailServerHostname resolves without a real DB
vi.mock('../webmail-settings/service.js', () => ({
  getMailServerHostname: vi.fn().mockResolvedValue('mail.example.com'),
  getDefaultWebmailUrl: vi.fn().mockResolvedValue('https://webmail.example.com'),
}));

const DOMAIN = { id: 'd1', tenantId: 'c1', domainName: 'example.com' };
const EMAIL_DOMAIN = {
  id: 'ed1',
  domainId: 'd1',
  tenantId: 'c1',
  enabled: 1,
  // M13: dkimSelector / dkimPrivateKeyEncrypted / dkimPublicKey dropped (migration 0075).
  catchAllAddress: null,
  mxProvisioned: 1,
  spfProvisioned: 1,
  dkimProvisioned: 1,
  dmarcProvisioned: 1,
  createdAt: new Date(),
  updatedAt: new Date(),
};

function createMockDb(options: {
  domainResult?: unknown[];
  emailDomainResult?: unknown[];
  insertResult?: unknown;
  mailboxCountResult?: unknown[];
  // dnsMode used when the domains-dnsMode select is called during enableEmailForDomain
  dnsMode?: string;
} = {}) {
  const {
    domainResult = [DOMAIN],
    emailDomainResult = [],
    mailboxCountResult = [{ count: 0 }],
    dnsMode = 'primary',
  } = options;

  let selectCallCount = 0;
  const whereFn = vi.fn().mockImplementation(() => {
    selectCallCount++;
    // 1. domain ownership check (verifyDomainOwnership) — returns full domain row incl. dnsMode
    if (selectCallCount === 1) return Promise.resolve(domainResult.map((d) => ({ ...(d as object), dnsMode })));
    // 2. email domain existence check
    if (selectCallCount === 2) return Promise.resolve(emailDomainResult);
    // 3. re-fetch email domain after insert
    return Promise.resolve(emailDomainResult.length > 0 ? emailDomainResult : [EMAIL_DOMAIN]);
  });

  const innerJoinWhere = vi.fn().mockImplementation(() => {
    return Promise.resolve(emailDomainResult);
  });
  const innerJoinFn = vi.fn().mockReturnValue({ where: innerJoinWhere });
  const fromFn = vi.fn().mockImplementation(() => ({
    where: whereFn,
    innerJoin: innerJoinFn,
  }));
  const selectFn = vi.fn().mockReturnValue({ from: fromFn });

  // Track which tables were inserted into by capturing arguments to insertFn
  const insertedTables: unknown[] = [];
  const insertValues = vi.fn().mockResolvedValue(undefined);
  const insertFn = vi.fn().mockImplementation((table: unknown) => {
    insertedTables.push(table);
    return { values: insertValues };
  });

  const updateWhere = vi.fn().mockResolvedValue(undefined);
  const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
  const updateFn = vi.fn().mockReturnValue({ set: updateSet });

  const deleteWhere = vi.fn().mockResolvedValue(undefined);
  const deleteFn = vi.fn().mockReturnValue({ where: deleteWhere });

  // db.transaction(callback) — yields a tx handle that exposes the same
  // insert/select/update/delete methods. We pass `db` itself as the tx so
  // calls inside the callback are recorded by the same mocks. Mirrors
  // Drizzle's transaction signature `<T>(cb: (tx: this) => Promise<T>) => Promise<T>`.
  const transactionFn = vi.fn().mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
    return cb(dbObj);
  });

  // limit() chained off where() — returns the same Promise so existing
  // tests that don't .limit() keep working.
  const originalWhere = whereFn.getMockImplementation();
  whereFn.mockImplementation((...args: unknown[]) => {
    const result = originalWhere ? originalWhere(...args) : Promise.resolve([]);
    // Wrap so .limit(n) returns the same data
    if (result && typeof (result as { then?: unknown }).then === 'function') {
      const promise = result as Promise<unknown[]>;
      // Attach .limit so callers like recovery branch work
      (promise as Promise<unknown[]> & { limit?: (n: number) => Promise<unknown[]> }).limit = (_n: number) => promise;
      return promise;
    }
    return result;
  });

  const dbObj = {
    select: selectFn,
    insert: insertFn,
    update: updateFn,
    delete: deleteFn,
    transaction: transactionFn,
    _mocks: { selectFn, insertFn, updateFn, deleteFn, whereFn, insertValues, transactionFn },
    _insertedTables: insertedTables,
  };
  return dbObj as unknown as Parameters<typeof enableEmailForDomain>[0] & {
    _mocks: Record<string, ReturnType<typeof vi.fn>>;
    _insertedTables: unknown[];
  };
}

describe('enableEmailForDomain', () => {
  it('should generate DKIM keys and create email domain record', async () => {
    const db = createMockDb();
    const result = await enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64));

    expect(result).toBeDefined();
    expect((db as any)._mocks.insertFn).toHaveBeenCalled();
  });

  it('inserts only the email_domains row (no email_dkim_keys — M12: Stalwart owns DKIM)', async () => {
    const { emailDomains: edTable } = await import('../../db/schema.js');
    const db = createMockDb({ dnsMode: 'primary' });
    await enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64));

    // M12: only one insert — email_dkim_keys table is retired.
    expect((db as any)._mocks.insertFn).toHaveBeenCalledTimes(1);

    const insertedTable = (db as any)._insertedTables[0];
    expect(insertedTable).toBe(edTable);
  });

  it('should return existing record when already enabled (idempotent)', async () => {
    const db = createMockDb({ emailDomainResult: [EMAIL_DOMAIN] });
    const result = await enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64));

    expect(result).toBeDefined();
    expect(result.domainName).toBe('example.com');
    // insert should not be called for idempotent case
    expect((db as any)._mocks.insertFn).not.toHaveBeenCalled();
  });

  it('should throw DOMAIN_NOT_FOUND for non-existent domain', async () => {
    const db = createMockDb({ domainResult: [] });
    await expect(
      enableEmailForDomain(db, 'c1', 'missing', {}, '0'.repeat(64)),
    ).rejects.toMatchObject({
      code: 'DOMAIN_NOT_FOUND',
      status: 404,
    });
  });

  // The test env has no Stalwart admin creds, so getJmapSession throws the
  // "admin password is not configured" error → isMailStackUnconfigured ⇒
  // graceful skip (no mail stack). This is the ONLY case where enable
  // succeeds without a Stalwart domain — and it's why the 11 tests above
  // pass without a live Stalwart. A configured-but-unreachable Stalwart
  // instead throws MAIL_SERVER_ERROR (proven by the integration harness).
  it('skips Stalwart provisioning (no throw) when the mail stack is unconfigured', async () => {
    const db = createMockDb();
    const result = await enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64));
    expect(result).toBeDefined(); // returns the row; stalwartDomainId stays null
  });

  // per-tenant webmail.<clientdomain> now defaults OFF.
  // Verify the insert + DNS provisioning both honour the flag in
  // both directions (omitted → 0, explicit true → 1).
  it('defaults webmailEnabled=0 when webmail_enabled omitted from input', async () => {
    const dnsMod = await import('./dns-provisioning.js');
    const provisionSpy = vi.mocked(dnsMod.provisionEmailDns);
    provisionSpy.mockClear();

    const db = createMockDb();
    await enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64));

    // emailDomains insert payload — webmailEnabled must be 0.
    const insertCall = (db as any)._mocks.insertValues.mock.calls[0][0];
    expect(insertCall.webmailEnabled).toBe(0);

    // provisionEmailDns must be called with webmailEnabled:false so
    // no webmail.<clientdomain> CNAME is published.
    expect(provisionSpy).toHaveBeenCalled();
    const lastArg = provisionSpy.mock.calls.at(-1)?.[7];
    expect(lastArg).toEqual({ webmailEnabled: false });
  });

  it('honours webmail_enabled:true opt-in (insert + DNS both set)', async () => {
    const dnsMod = await import('./dns-provisioning.js');
    const provisionSpy = vi.mocked(dnsMod.provisionEmailDns);
    provisionSpy.mockClear();

    vi.mocked(getDefaultWebmailUrl).mockResolvedValueOnce('https://webmail.platform.test');
    const db = createMockDb();
    await enableEmailForDomain(
      db,
      'c1',
      'd1',
      { webmail_enabled: true } as any,
      '0'.repeat(64),
    );

    const insertCall = (db as any)._mocks.insertValues.mock.calls[0][0];
    expect(insertCall.webmailEnabled).toBe(1);

    // At the platform webmail host, as the webmail toggle publishes it — it
    // used to point at the mail host when set at enable time.
    const lastArg = provisionSpy.mock.calls.at(-1)?.[7];
    expect(lastArg).toEqual({ webmailEnabled: true, webmailHostname: 'webmail.platform.test' });
  });

  it('publishes no webmail CNAME that would point at its own name', async () => {
    const dnsMod = await import('./dns-provisioning.js');
    const provisionSpy = vi.mocked(dnsMod.provisionEmailDns);
    provisionSpy.mockClear();
    const db = createMockDb();
    // The domain IS the platform domain: webmail.<domain> is the webmail host.
    await enableEmailForDomain(db, 'c1', 'd1', { webmail_enabled: true } as any, '0'.repeat(64));
    expect(provisionSpy.mock.calls.at(-1)?.[7]).toEqual({ webmailEnabled: false, webmailHostname: undefined });
  });

  // A tenant allocated 0 mailboxes has mail switched off. Enabling email on
  // a domain would publish MX/SPF/DMARC and register the domain in Stalwart
  // for an account that cannot create a single mailbox — DNS would advertise
  // mail that bounces.
  it('refuses a NEW enable when the tenant mailbox allowance is 0', async () => {
    const { getTenantMailboxLimit } = await import('../mailboxes/limit.js');
    vi.mocked(getTenantMailboxLimit).mockResolvedValueOnce({ limit: 0, source: 'tenant_override' });
    // These module mocks are shared across the whole file and are NOT reset
    // between tests, so their call history is a lifetime counter, not the
    // state of this test. Clear before asserting "never called".
    const { provisionEmailDns } = await import('./dns-provisioning.js');
    vi.mocked(provisionEmailDns).mockClear();

    const db = createMockDb();
    await expect(
      enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64)),
    ).rejects.toMatchObject({
      code: 'CLIENT_MAILBOX_LIMIT_REACHED',
      status: 409,
      message: 'Email hosting is disabled for this account',
    });

    // Nothing was written and no DNS was published — the refusal has to
    // happen BEFORE the side effects, or a disabled tenant still ends up
    // with mail records in its zone.
    expect((db as any)._mocks.insertFn).not.toHaveBeenCalled();
    expect(vi.mocked(provisionEmailDns)).not.toHaveBeenCalled();
  });

  // A row that exists without a stalwartDomainId is a half-finished enable
  // that was authorised when it started. Blocking the retry would strand it
  // with DB state and no Stalwart domain, forever.
  it('still completes an in-flight enable (existing row, no stalwartDomainId) at allowance 0', async () => {
    const { getTenantMailboxLimit } = await import('../mailboxes/limit.js');
    vi.mocked(getTenantMailboxLimit).mockResolvedValue({ limit: 0, source: 'tenant_override' });

    const db = createMockDb({
      emailDomainResult: [{ ...EMAIL_DOMAIN, stalwartDomainId: null }],
    });
    await expect(
      enableEmailForDomain(db, 'c1', 'd1', {}, '0'.repeat(64)),
    ).resolves.toBeDefined();

    vi.mocked(getTenantMailboxLimit).mockResolvedValue({ limit: 50, source: 'plan' });
  });

});

describe('isMailStackUnconfigured', () => {
  // The gate that decides skip-vs-throw: ONLY a genuinely-absent mail
  // stack (admin creds unset) is a legitimate skip; everything else is a
  // real failure the operator must see.
  it('is TRUE only for the "admin password is not configured" error (no mail stack)', () => {
    expect(isMailStackUnconfigured(new Error('Stalwart admin password is not configured (env...)'))).toBe(true);
  });

  it('is FALSE for a reachable-but-failing Stalwart (these must surface as errors)', () => {
    expect(isMailStackUnconfigured(new Error('JMAP session fetch failed: HTTP 503'))).toBe(false);
    expect(isMailStackUnconfigured(new Error('fetch failed'))).toBe(false); // connection refused
    expect(isMailStackUnconfigured(new Error('JMAP session did not match the protocol shape'))).toBe(false);
    expect(isMailStackUnconfigured(new Error('Stalwart JMAP session advertises no principals account'))).toBe(false);
  });

  it('is FALSE for non-Error throwables', () => {
    expect(isMailStackUnconfigured('some string')).toBe(false);
    expect(isMailStackUnconfigured(null)).toBe(false);
  });
});

describe('disableEmailForDomain', () => {
  it('should delete email domain record', async () => {
    const db = createMockDb({ emailDomainResult: [EMAIL_DOMAIN] });
    await disableEmailForDomain(db, 'c1', 'd1');
    expect((db as any)._mocks.deleteFn).toHaveBeenCalled();
  });

  it('should throw EMAIL_DOMAIN_NOT_FOUND when not enabled', async () => {
    const db = createMockDb({ emailDomainResult: [] });
    await expect(disableEmailForDomain(db, 'c1', 'd1')).rejects.toMatchObject({
      code: 'EMAIL_DOMAIN_NOT_FOUND',
      status: 404,
    });
  });
});

describe('getEmailDomain', () => {
  it('should throw DOMAIN_NOT_FOUND for invalid domain', async () => {
    const db = createMockDb({ domainResult: [] });
    await expect(getEmailDomain(db, 'c1', 'missing')).rejects.toMatchObject({
      code: 'DOMAIN_NOT_FOUND',
      status: 404,
    });
  });
});

describe('listEmailDomains', () => {
  it('should return email domains for tenant', async () => {
    const emailDomainWithJoin = { ...EMAIL_DOMAIN, domainName: 'example.com', mailboxCount: 0 };
    const innerJoinWhere = vi.fn().mockResolvedValue([emailDomainWithJoin]);
    const innerJoinFn = vi.fn().mockReturnValue({ where: innerJoinWhere });
    const fromFn = vi.fn().mockReturnValue({ innerJoin: innerJoinFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = { select: selectFn } as unknown as Parameters<typeof listEmailDomains>[0];
    const results = await listEmailDomains(db, 'c1');

    expect(results).toHaveLength(1);
    expect(results[0].domainName).toBe('example.com');
  });
});

describe('updateEmailDomain', () => {
  it('updates the settings and answers with the email domain, its domain name included', async () => {
    let selectCallCount = 0;
    const whereFn = vi.fn().mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) return Promise.resolve([DOMAIN]);
      if (selectCallCount === 2) return Promise.resolve([EMAIL_DOMAIN]);
      return Promise.resolve([DOMAIN]);
    });
    const saved = { ...EMAIL_DOMAIN, domainName: 'example.com', catchAllAddress: 'postmaster@example.com' };
    const innerJoin = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([saved]) });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn, innerJoin });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const updateWhere = vi.fn().mockResolvedValue(undefined);
    const updateSet = vi.fn().mockReturnValue({ where: updateWhere });
    const updateFn = vi.fn().mockReturnValue({ set: updateSet });

    const db = { select: selectFn, update: updateFn } as unknown as Parameters<typeof updateEmailDomain>[0];
    const result = await updateEmailDomain(db, 'c1', 'd1', {
      catch_all_address: 'postmaster@example.com',
    });

    expect(result).toMatchObject({ domainName: 'example.com', catchAllAddress: 'postmaster@example.com' });
    expect(updateFn).toHaveBeenCalled();
  });

  it('should throw EMAIL_DOMAIN_NOT_FOUND when not enabled', async () => {
    let selectCallCount = 0;
    const whereFn = vi.fn().mockImplementation(() => {
      selectCallCount++;
      if (selectCallCount === 1) return Promise.resolve([DOMAIN]);
      return Promise.resolve([]);
    });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });

    const db = { select: selectFn } as unknown as Parameters<typeof updateEmailDomain>[0];
    await expect(
      updateEmailDomain(db, 'c1', 'd1', { catch_all_address: 'postmaster@example.com' }),
    ).rejects.toMatchObject({
      code: 'EMAIL_DOMAIN_NOT_FOUND',
      status: 404,
    });
  });
});

// ─── Round-4 Phase 1: getEmailDomainDisablePreview ─────────────────

describe('getEmailDomainDisablePreview', () => {
  function buildPreviewDb(rows: {
    domain?: unknown[];
    emailDomain?: unknown[];
    mailboxes?: unknown[];
    aliases?: unknown[];
    /** @deprecated M12: email_dkim_keys retired; this field is ignored. */
    dkimKeys?: unknown[];
    dnsRecords?: unknown[];
  }) {
    let n = 0;
    // M12: dkimRows is now hardcoded to [] in the service; no DB query.
    const seq = [
      rows.domain ?? [DOMAIN], // verifyDomainOwnership
      rows.emailDomain ?? [], // join select for ed
      rows.mailboxes ?? [],
      rows.aliases ?? [],
      rows.dnsRecords ?? [],
    ];
    const whereFn = vi.fn().mockImplementation(() => Promise.resolve(seq[n++] ?? []));
    const innerJoinWhere = vi.fn().mockImplementation(() => Promise.resolve(seq[n++] ?? []));
    const innerJoinFn = vi.fn().mockReturnValue({ where: innerJoinWhere });
    const fromFn = vi.fn().mockReturnValue({ where: whereFn, innerJoin: innerJoinFn });
    const selectFn = vi.fn().mockReturnValue({ from: fromFn });
    return { select: selectFn } as unknown as Parameters<typeof getEmailDomainDisablePreview>[0];
  }

  it('returns the full enumeration of resources to be deleted when webmail is enabled', async () => {
    const db = buildPreviewDb({
      domain: [DOMAIN],
      emailDomain: [{ id: 'ed1', webmailEnabled: 1, domainName: 'example.com' }],
      mailboxes: [
        { id: 'mb1', fullAddress: 'alice@example.com' },
        { id: 'mb2', fullAddress: 'bob@example.com' },
      ],
      aliases: [{ id: 'a1', sourceAddress: 'info@example.com' }],
      dkimKeys: [{ id: 'k1', selector: 'default', status: 'active' }],
      dnsRecords: [
        { id: 'r1', type: 'MX', name: 'example.com', value: 'mail.example.com' },
        { id: 'r2', type: 'A', name: 'mail.example.com', value: '1.2.3.4' },
        { id: 'r3', type: 'A', name: 'webmail.example.com', value: '1.2.3.4' },
        { id: 'r4', type: 'TXT', name: 'example.com', value: 'v=spf1 mx ~all' },
        { id: 'r5', type: 'TXT', name: '_dmarc.example.com', value: 'v=DMARC1; p=quarantine' },
        { id: 'r6', type: 'TXT', name: 'default._domainkey.example.com', value: 'v=DKIM1; p=...' },
        { id: 'r7', type: 'TXT', name: '_mta-sts.example.com', value: 'v=STSv1; id=abc' },
        // Non-email rows that must be FILTERED OUT
        { id: 'r8', type: 'A', name: 'www.example.com', value: '1.2.3.4' },
        { id: 'r9', type: 'CNAME', name: 'mta-sts.example.com', value: 'host' },
        { id: 'r10', type: 'SRV', name: '_imaps._tcp.example.com', value: '0 1 993 host' },
      ],
    });

    const preview = await getEmailDomainDisablePreview(db, 'c1', 'd1');

    expect(preview.emailDomainId).toBe('ed1');
    expect(preview.domainName).toBe('example.com');
    expect(preview.mailboxes).toHaveLength(2);
    expect(preview.mailboxes[0].fullAddress).toBe('alice@example.com');
    expect(preview.aliases).toHaveLength(1);
    // M12: email_dkim_keys retired — dkimKeys always returns []
    expect(preview.dkimKeys).toHaveLength(0);
    // 7 email records (MX, A mail, A webmail, SPF, DMARC, DKIM, MTA-STS); www, CNAME, SRV filtered out
    expect(preview.dnsRecords).toHaveLength(7);
    // Purpose mapping
    expect(preview.dnsRecords.find((r) => r.type === 'MX')?.purpose).toBe('mx');
    expect(preview.dnsRecords.find((r) => r.name === 'mail.example.com')?.purpose).toBe('mail_host');
    expect(preview.dnsRecords.find((r) => r.name === 'webmail.example.com')?.purpose).toBe('webmail');
    expect(preview.dnsRecords.find((r) => r.name === 'example.com' && r.type === 'TXT')?.purpose).toBe('spf');
    expect(preview.dnsRecords.find((r) => r.name === '_dmarc.example.com')?.purpose).toBe('dmarc');
    expect(preview.dnsRecords.find((r) => r.name === 'default._domainkey.example.com')?.purpose).toBe('dkim');
    expect(preview.dnsRecords.find((r) => r.name === '_mta-sts.example.com')?.purpose).toBe('mta_sts');

    expect(preview.webmailHostname).toBe('webmail.example.com');
  });

  it('returns null webmailHostname when webmail is disabled', async () => {
    const db = buildPreviewDb({
      domain: [DOMAIN],
      emailDomain: [{ id: 'ed1', webmailEnabled: 0, domainName: 'example.com' }],
      mailboxes: [],
      aliases: [],
      dkimKeys: [],
      dnsRecords: [],
    });

    const preview = await getEmailDomainDisablePreview(db, 'c1', 'd1');
    expect(preview.webmailHostname).toBeNull();
  });

  it('throws EMAIL_DOMAIN_NOT_FOUND when no email_domain row exists', async () => {
    const db = buildPreviewDb({
      domain: [DOMAIN],
      emailDomain: [],
    });

    await expect(getEmailDomainDisablePreview(db, 'c1', 'd1'))
      .rejects.toMatchObject({ code: 'EMAIL_DOMAIN_NOT_FOUND', status: 404 });
  });
});

describe('getEmailConnectionInfo', () => {
  // getEmailDomain runs: verifyDomainOwnership (select→from→where), then a
  // joined email-domain select, then the mailbox count.
  function connectionInfoDb(emailDomainRow: Record<string, unknown>) {
    const whereFn = vi.fn().mockResolvedValue([DOMAIN]);
    const innerJoinWhere = vi.fn().mockResolvedValue([emailDomainRow]);
    const innerJoinFn = vi.fn().mockReturnValue({ where: innerJoinWhere });

    let fromCall = 0;
    const fromFn = vi.fn().mockImplementation(() => {
      fromCall++;
      // 1st: ownership check. 2nd: joined email-domain row. 3rd: mailbox count.
      if (fromCall === 3) return { where: vi.fn().mockResolvedValue([{ count: 0 }]) };
      return { where: whereFn, innerJoin: innerJoinFn };
    });

    return { select: vi.fn().mockReturnValue({ from: fromFn }) } as unknown as Parameters<
      typeof getEmailConnectionInfo
    >[0];
  }

  it('returns the platform mail hostname, the shared port table and the webmail URL', async () => {
    const db = connectionInfoDb({ ...EMAIL_DOMAIN, domainName: 'example.com', webmailEnabled: 0 });

    const info = await getEmailConnectionInfo(db, 'c1', 'd1');

    expect(info.domainName).toBe('example.com');
    expect(info.mailServerHostname).toBe('mail.example.com');
    expect(info.webmailUrl).toBe('https://webmail.example.com');
    // Ports are the shared contract table verbatim — never re-declared here.
    expect(info.ports).toEqual([...MAIL_SERVICE_PORTS]);
  });

  it('returns the vanity webmail host only when the domain has webmail enabled', async () => {
    const off = await getEmailConnectionInfo(
      connectionInfoDb({ ...EMAIL_DOMAIN, domainName: 'example.com', webmailEnabled: 0 }),
      'c1', 'd1',
    );
    expect(off.webmailHostname).toBeNull();

    const on = await getEmailConnectionInfo(
      connectionInfoDb({ ...EMAIL_DOMAIN, domainName: 'example.com', webmailEnabled: 1 }),
      'c1', 'd1',
    );
    expect(on.webmailHostname).toBe('webmail.example.com');
  });

  it('normalises a blank operator-configured webmail URL to null', async () => {
    vi.mocked(getDefaultWebmailUrl).mockResolvedValueOnce('   ');
    const info = await getEmailConnectionInfo(
      connectionInfoDb({ ...EMAIL_DOMAIN, domainName: 'example.com', webmailEnabled: 0 }),
      'c1', 'd1',
    );
    expect(info.webmailUrl).toBeNull();
  });
});
