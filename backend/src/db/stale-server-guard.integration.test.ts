/**
 * The stale-server guard against a real PostgreSQL, real pg sockets and a
 * real pg-pool.
 *
 * Between the pool and the server sits a TCP relay that can "lose the node":
 * from then on it forwards nothing in either direction and closes nothing,
 * which is what a client sees when the node under its server dies or is cut
 * off. A query sent then hangs: nothing answers, nothing resets.
 *
 * The failover itself (a different server answering) cannot be staged with
 * one server, so the probe is scripted: the real server, then nothing, then
 * a different primary. Every connection records the identity the real server
 * gives it, and the guard must find and destroy exactly those.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import pg from 'pg';
import { isDbAvailable } from '../test-helpers/db.js';
import { createStaleServerGuard, identityOf, type ServerIdentity, type StaleServerGuardOptions } from './stale-server-guard.js';

const TEST_DB_URL = process.env.DATABASE_URL ?? 'postgresql://platform:local-dev-password@localhost:5432/platform_test';
const dbAvailable = await isDbAvailable();

interface Relay {
  readonly port: number;
  /** Stop forwarding on every open connection, without closing any. */
  loseNode(): void;
  close(): Promise<void>;
}

async function startRelay(target: URL): Promise<Relay> {
  const pairs: Array<{ client: net.Socket; upstream: net.Socket }> = [];
  let lost = false;
  const server = net.createServer((client) => {
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    pairs.push({ client, upstream });
    client.on('data', (chunk) => { if (!lost) upstream.write(chunk); });
    upstream.on('data', (chunk) => { if (!lost) client.write(chunk); });
    client.on('error', () => undefined);
    upstream.on('error', () => undefined);
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => { if (!lost) client.destroy(); });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    loseNode() { lost = true; },
    async close() {
      for (const { client, upstream } of pairs) { client.destroy(); upstream.destroy(); }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A pool wired the way db/index.ts wires the API's. */
function guardedPool(connectionString: string, max: number, options: StaleServerGuardOptions) {
  const guard = createStaleServerGuard(options);
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5_000, verify: guard.verify });
  pool.on('error', () => undefined);
  guard.attach(pool);
  return { pool, guard };
}

describe.skipIf(!dbAvailable)('stale-server guard on a real pool (integration)', () => {
  let relay: Relay;
  let viaRelay: string;
  let pool: pg.Pool | undefined;
  let realServer: ServerIdentity;
  const lines: string[] = [];

  beforeAll(async () => {
    const target = new URL(TEST_DB_URL);
    relay = await startRelay(target);
    const url = new URL(TEST_DB_URL);
    url.hostname = '127.0.0.1';
    url.port = String(relay.port);
    viaRelay = url.toString();

    const direct = new pg.Client({ connectionString: TEST_DB_URL });
    await direct.connect();
    const { rows } = await direct.query('SELECT inet_server_addr()::text AS addr, inet_server_port() AS port, '
      + 'pg_postmaster_start_time()::text AS started, pg_is_in_recovery() AS standby');
    await direct.end();
    realServer = identityOf(rows[0]);
  });

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    await relay?.close();
  });

  it('destroys the connections to the replaced server; hung queries fail at once and the pool recovers', async () => {
    const newPrimary: ServerIdentity = { key: 'replacement:5432@later', label: 'replacement:5432', primary: true };
    const answers: Array<ServerIdentity | null> = [realServer, null, newPrimary];
    const guarded = guardedPool(viaRelay, 4, {
      name: 'it',
      log: (line) => lines.push(line),
      probe: async () => (answers.length > 1 ? answers.shift()! : answers[0]),
    });
    pool = guarded.pool;
    const { guard } = guarded;

    // Three connections: two idle in the pool, one checked out with no
    // listener of its own, as a transaction holds it between statements.
    const held = await Promise.all([pool.connect(), pool.connect(), pool.connect()]);
    for (const c of held) await c.query('SELECT 1');
    held[0].release();
    held[1].release();
    const inTransaction = held[2];
    await inTransaction.query('BEGIN');
    expect(pool.totalCount).toBe(3);

    expect(await guard.check()).toBe(0); // the probe sees the real server

    relay.loseNode();
    const started = Date.now();
    const hung = pool.query('SELECT 1 AS one');
    const hungInTx = inTransaction.query('SELECT 2');
    const settled = { hung: false, hungInTx: false };
    void hung.then(() => { settled.hung = true; }, () => { settled.hung = true; });
    void hungInTx.then(() => { settled.hungInTx = true; }, () => { settled.hungInTx = true; });
    await new Promise((r) => setTimeout(r, 1_500));
    expect(settled).toEqual({ hung: false, hungInTx: false }); // nothing answers, nothing resets

    expect(await guard.check()).toBe(0); // the probe lost the server; nothing is closed on that alone
    const closed = await guard.check(); // a different primary answers
    expect(closed).toBe(3);

    await expect(hung).rejects.toThrow(/Connection terminated/);
    await expect(hungInTx).rejects.toThrow(/Connection terminated/);
    expect(Date.now() - started).toBeLessThan(5_000);

    // The transaction's owner finds out on its next statement, and the
    // pool drops the client when it is released.
    await expect(inTransaction.query('ROLLBACK')).rejects.toThrow(/not queryable/);
    inTransaction.release();

    // The relay forwards again for new connections: the pool opens fresh ones.
    const fresh = await startRelay(new URL(TEST_DB_URL));
    try {
      const viaFresh = new URL(TEST_DB_URL);
      viaFresh.hostname = '127.0.0.1';
      viaFresh.port = String(fresh.port);
      const pool2 = new pg.Pool({ connectionString: viaFresh.toString(), max: 2 });
      try {
        const { rows } = await pool2.query('SELECT 1 AS one');
        expect(rows[0].one).toBe(1);
      } finally {
        await pool2.end();
      }
    } finally {
      await fresh.close();
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(pool.totalCount).toBe(0);
    expect(lines.join('\n')).toMatch(/the primary is now replacement:5432/);
    expect(lines.join('\n')).toMatch(/closed 3 connection/);
    await guard.stop();
  });

  it('the default probe identifies the real server, and keeps one connection open for it', async () => {
    const probeLines: string[] = [];
    const { pool: direct, guard } = guardedPool(TEST_DB_URL, 2, { name: 'it-default', log: (l) => probeLines.push(l) });
    try {
      await direct.query('SELECT 1');
      expect(await guard.check()).toBe(0);
      expect(await guard.check()).toBe(0);
      expect(probeLines).toEqual([]);
    } finally {
      await guard.stop();
      await direct.end();
    }
  });
});
