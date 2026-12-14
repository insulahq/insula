/**
 * Close the pooled connections to a PostgreSQL server that has been replaced.
 *
 * When the server under a connection goes without closing it (its node died
 * or was cut off, and another instance took over as primary), the pool keeps
 * the socket. A query sent on it is retransmitted until the kernel gives up
 * (tcp_retries2, about 15 minutes), and every request that draws that client
 * hangs as long. With a pool of 25 the API is down for those 15 minutes,
 * although the new primary is serving after a minute. TCP keepalive only
 * covers a connection with nothing in flight, and Node has no
 * TCP_USER_TIMEOUT.
 *
 * So every new pooled connection records the server it reached: address,
 * port and postmaster start time, asked by pg-pool's `verify` hook before
 * the pool hands the connection out. A separate probe connection asks the same
 * every few seconds. When the probe loses its server and then reaches a
 * different primary, the first one has been replaced: every connection still
 * open to it is destroyed. A query hung on one fails at once, and the pool
 * opens new connections, which reach the new primary.
 *
 * Nothing in use is closed on a slow or unreachable server alone: until the
 * probe reaches a different primary, connections keep waiting, and they work
 * again if the same server comes back. (Only a brand-new connection that has
 * not answered its first query in 10 s is dropped before the pool hands it
 * out.) Behind a load balancer over several read-write nodes (not CNPG) a
 * node's connections are only closed once the probe lost that node, and a
 * node back as the primary is trusted again; DB_STALE_SERVER_GUARD=off turns
 * the guard off.
 */
import pg from 'pg';

const IDENTITY_SQL = 'SELECT inet_server_addr()::text AS addr, inet_server_port() AS port, '
  + 'pg_postmaster_start_time()::text AS started, pg_is_in_recovery() AS standby';

const DEFAULT_INTERVAL_MS = 5_000;
const DEFAULT_PROBE_TIMEOUT_MS = 3_000;
/** A new connection that has not answered its first query in this long is
 *  dropped (the pool's own wait for a connection is as long). */
const DEFAULT_VERIFY_TIMEOUT_MS = 10_000;
/** Replaced servers remembered; one per failover or restart. */
const REPLACED_KEPT = 16;

interface IdentityRow {
  readonly addr: string | null;
  readonly port: number | null;
  readonly started: string;
  readonly standby: boolean;
}

export interface ServerIdentity {
  /** Address, port and postmaster start time: a restart is a new server. */
  readonly key: string;
  /** Address and port, for log lines. */
  readonly label: string;
  readonly primary: boolean;
}

export function identityOf(row: IdentityRow): ServerIdentity {
  const label = `${row.addr ?? 'local socket'}${row.port ? `:${row.port}` : ''}`;
  return { key: `${label}@${row.started}`, label, primary: row.standby === false };
}

type ServerSeen =
  | { readonly state: 'pending' }
  | { readonly state: 'known'; readonly key: string }
  | { readonly state: 'unknown' };

export interface StaleServerGuardOptions {
  /** Names the pool in log lines. */
  readonly name: string;
  readonly intervalMs?: number;
  readonly probeTimeoutMs?: number;
  readonly verifyTimeoutMs?: number;
  readonly log?: (line: string) => void;
  /** Test seam: the server the probe reaches now, null when none answered. */
  readonly probe?: () => Promise<ServerIdentity | null>;
}

export interface StaleServerGuard {
  /**
   * The pool's `verify` option. pg-pool calls it once for every new
   * connection, before handing it out, so the identity query never queues
   * behind (or ahead of) a caller's query. It fails a connection only when
   * that query has had no answer in verifyTimeoutMs: the connection is
   * destroyed then, and the pool drops it.
   */
  readonly verify: (client: pg.PoolClient, done: (err?: Error) => void) => void;
  /** The pool whose `verify` this is: its options for the probe, its removals. */
  attach(pool: pg.Pool): void;
  /** Probe every intervalMs, from now on. A no-op before attach(). */
  start(): void;
  /** One probe; resolves to the number of connections it destroyed. */
  check(): Promise<number>;
  /** The server this guard's probe reaches now; another guard on the same
   *  database can share it instead of holding a probe connection of its own. */
  identifyServer(): Promise<ServerIdentity | null>;
  stop(): Promise<void>;
}

export interface ServerProbe {
  /** The server a probe connection reaches now; null when none answered in time. */
  identify(): Promise<ServerIdentity | null>;
  close(): Promise<void>;
}

/**
 * One connection, kept open, that asks which server it reached. A query that
 * gets no answer in time drops the connection, and the next identify()
 * connects again: through the Service, so to whichever server is behind it.
 * Concurrent calls share one query, as a pg client runs one at a time.
 */
export function createServerProbe(
  config: () => pg.ClientConfig | undefined,
  timeoutMs: number = DEFAULT_PROBE_TIMEOUT_MS,
): ServerProbe {
  let client: pg.Client | null = null;
  let inFlight: Promise<ServerIdentity | null> | null = null;
  let closed = false;

  async function run(): Promise<ServerIdentity | null> {
    const options = config();
    if (!options || closed) return null;
    try {
      if (!client) {
        // pg-pool builds its clients from these same options.
        const next = new pg.Client({ ...options, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs });
        next.on('error', () => undefined);
        client = next;
        await next.connect();
        // Never what keeps a process alive (pg has it; its typings do not).
        (next as unknown as { unref?: () => void }).unref?.();
        // close() ran while this one connected: it is nobody's to close later.
        if (closed) throw new Error('probe closed');
      }
      const res = await client.query<IdentityRow>(IDENTITY_SQL);
      return res.rows[0] ? identityOf(res.rows[0]) : null;
    } catch {
      const dead = client;
      client = null;
      // end() destroys the socket when a query is still on it.
      dead?.end().catch(() => undefined);
      return null;
    }
  }

  return {
    identify(): Promise<ServerIdentity | null> {
      if (!inFlight) inFlight = run().finally(() => { inFlight = null; });
      return inFlight;
    },
    async close(): Promise<void> {
      closed = true;
      await inFlight;
      const dead = client;
      client = null;
      await dead?.end().catch(() => undefined);
    },
  };
}

/** The same connection a query timeout or `client.end()` mid-query destroys. */
function destroyConnection(client: pg.PoolClient): void {
  const conn = (client as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection;
  conn?.stream?.destroy?.();
}

export function createStaleServerGuard(options: StaleServerGuardOptions): StaleServerGuard {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const log = options.log ?? ((line: string) => console.warn(line));
  const tag = `[db] ${options.name}:`;

  const seen = new Map<pg.PoolClient, ServerSeen>();
  let lastProbed: ServerIdentity | null = null;
  let probeFailing = false;
  let replaced: readonly string[] = [];
  let timer: NodeJS.Timeout | null = null;
  let checking: Promise<number> | null = null;
  let pool: pg.Pool | null = null;

  function verify(client: pg.PoolClient, done: (err?: Error) => void): void {
    // A checked-out client has no 'error' listener of the pool's, and an
    // EventEmitter's unheard 'error' kills the process. Its connection dying
    // (destroyed here, or reset by the server) must not: the query on it
    // fails, and the pool drops the client when it is released.
    client.on('error', () => undefined);
    // Without attach() no 'remove' would ever take an entry out again.
    if (!pool) {
      done();
      return;
    }
    seen.set(client, { state: 'pending' });
    let settled = false;
    // Connected, then silent: the server went in between. Without a limit the
    // caller's checkout would wait on it for as long as TCP retransmits.
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      seen.delete(client);
      destroyConnection(client);
      done(new Error(`the database server did not answer a new connection within ${verifyTimeoutMs} ms`));
    }, verifyTimeoutMs);
    timer.unref?.();
    client.query<IdentityRow>(IDENTITY_SQL).then(
      (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (seen.has(client) && res.rows[0]) {
          seen.set(client, { state: 'known', key: identityOf(res.rows[0]).key });
        }
        done();
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // Answered, with an error: the server is there. The connection is
        // handed out, unwatched, rather than failed: a server that refuses the
        // identity query for every connection must not be an outage caused by
        // this guard. (A connection the error broke, the pool drops itself.)
        if (seen.has(client)) seen.set(client, { state: 'unknown' });
        done();
      },
    );
  }

  const ownProbe = options.probe ? null : createServerProbe(() => pool?.options, probeTimeoutMs);
  const probe = options.probe ?? (ownProbe ? () => ownProbe.identify() : async () => null);

  function staleClients(): pg.PoolClient[] {
    return [...seen]
      .filter(([, s]) => s.state === 'known' && replaced.includes(s.key))
      .map(([client]) => client);
  }

  async function runCheck(): Promise<number> {
    const current = await probe();
    if (!current || !current.primary) {
      if (!probeFailing && lastProbed) {
        log(`${tag} the database server ${lastProbed.label} stopped answering; open connections wait for it or for a new primary`);
      }
      probeFailing = true;
      return 0;
    }
    if (lastProbed && lastProbed.key !== current.key) {
      replaced = [...replaced, lastProbed.key].slice(-REPLACED_KEPT);
      log(`${tag} the primary is now ${current.label}, it was ${lastProbed.label}`);
    } else if (probeFailing && lastProbed) {
      log(`${tag} the database server ${current.label} answers again`);
    }
    // A server back as the primary without a restart (a load balancer over
    // several read-write nodes) is current again: its connections are fine.
    replaced = replaced.filter((key) => key !== current.key);
    probeFailing = false;
    lastProbed = current;

    const stale = staleClients();
    for (const client of stale) {
      seen.delete(client);
      destroyConnection(client);
    }
    if (stale.length > 0) {
      log(`${tag} closed ${stale.length} connection(s) still open to a replaced server; queries on them failed at once instead of waiting for TCP to give up`);
    }
    return stale.length;
  }

  function check(): Promise<number> {
    if (!checking) {
      checking = runCheck().finally(() => { checking = null; });
    }
    return checking;
  }

  return {
    verify,
    attach(target: pg.Pool): void {
      if (pool) return;
      pool = target;
      target.on('remove', (client: pg.PoolClient) => {
        seen.delete(client);
      });
    },
    start(): void {
      if (!pool || timer || process.env.DB_STALE_SERVER_GUARD === 'off') return;
      // The first probe now: a server replaced before the first tick would
      // otherwise never have been seen by the probe, and never be replaced.
      void check().catch(() => 0);
      timer = setInterval(() => { void check().catch(() => 0); }, intervalMs);
      timer.unref();
    },
    check,
    identifyServer: probe,
    async stop(): Promise<void> {
      if (timer) clearInterval(timer);
      timer = null;
      await checking?.catch(() => 0);
      await ownProbe?.close();
    },
  };
}
