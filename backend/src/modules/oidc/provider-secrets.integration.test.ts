import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { isDbAvailable, runMigrations, cleanTables, closeTestDb, getTestDb } from '../../test-helpers/db.js';
import { buildTestApp, generateToken } from '../../test-helpers/app.js';
import { dnsServers, oidcProviders } from '../../db/schema.js';

const dbAvailable = await isDbAvailable();

/**
 * Credentials an operator enters are write-only: neither the list nor the
 * answer to creating or editing hands them back, not even encrypted.
 */
describe.skipIf(!dbAvailable)('Stored credentials stay out of the answers (integration)', () => {
  let app: FastifyInstance;
  let token: string;

  const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object) => {
    const res = await app.inject({ method, url: `/api/v1/admin/${path}`, headers: { authorization: `Bearer ${token}` }, payload });
    expect(res.statusCode, `${method} ${path}: ${res.body.slice(0, 400)}`).toBeLessThan(300);
    expect(res.body).not.toMatch(/encrypted|s3cret-value/i);
    return res.json().data;
  };

  beforeAll(async () => {
    await runMigrations();
    app = await buildTestApp();
    token = generateToken(app, { role: 'super_admin' });
  });

  afterAll(async () => {
    await app.close();
    await closeTestDb();
  });

  beforeEach(async () => {
    await cleanTables();
    await getTestDb().delete(oidcProviders);
    await getTestDb().delete(dnsServers);
  });

  it('a sign-in provider: created, listed, edited', async () => {
    const issuer = 'https://idp.example.test';
    const discovery = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
      issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/keys`,
    }));
    const created = await call('POST', 'oidc/providers', {
      display_name: 'Example', issuer_url: issuer, client_id: 'panel', client_secret: 's3cret-value', panel_scope: 'admin',
    });
    expect(created.clientId).toBe('panel');
    expect(await call('GET', 'oidc/providers')).toHaveLength(1);
    expect((await call('PATCH', `oidc/providers/${created.id}`, { display_name: 'Changed' })).displayName).toBe('Changed');
    discovery.mockRestore();
  });

  it('a DNS server: created, listed, edited', async () => {
    const id = crypto.randomUUID();
    await getTestDb().insert(dnsServers).values({
      id, displayName: 'Example', providerType: 'mock', connectionConfigEncrypted: 's3cret-value', lastHealthCheck: new Date(),
    });
    await call('POST', 'dns-servers', { display_name: 'Second', provider_type: 'mock', connection_config: { api_key: 's3cret-value' } });
    expect(await call('GET', 'dns-servers')).toHaveLength(2);
    expect((await call('PATCH', `dns-servers/${id}`, { display_name: 'Changed' })).displayName).toBe('Changed');
  });
});
