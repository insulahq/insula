import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { createStaleServerGuard, identityOf, type ServerIdentity } from './stale-server-guard.js';

const OLD = { addr: '10.42.1.7', port: 5432, started: '2026-12-01 10:00:00+00', standby: false };
const NEW = { addr: '10.42.2.9', port: 5432, started: '2026-12-01 09:00:00+00', standby: false };
const oldServer = identityOf(OLD);
const newServer = identityOf(NEW);

interface FakeClient {
  readonly client: pg.PoolClient;
  readonly destroy: ReturnType<typeof vi.fn>;
  /** Answer the identity query (`row`), fail it (Error) or never (undefined). */
  answer(result: typeof OLD | Error): void;
}

function fakeClient(): FakeClient {
  const destroy = vi.fn();
  let settle: { resolve: (v: unknown) => void; reject: (e: unknown) => void } | null = null;
  const emitter = new EventEmitter();
  const client = Object.assign(emitter, {
    query: vi.fn(() => new Promise((resolve, reject) => { settle = { resolve, reject }; })),
    connection: { stream: { destroy } },
  }) as unknown as pg.PoolClient;
  return {
    client,
    destroy,
    answer(result) {
      if (result instanceof Error) settle?.reject(result);
      else settle?.resolve({ rows: [result] });
    },
  };
}

function fakePool(): pg.Pool {
  return Object.assign(new EventEmitter(), { options: { connectionString: 'postgres://x@db.example.test/platform' } }) as unknown as pg.Pool;
}

/** A guard whose probe answers from a script; the last answer repeats. */
function scripted(answers: Array<ServerIdentity | null>) {
  const lines: string[] = [];
  const guard = createStaleServerGuard({
    name: 'test',
    log: (l) => lines.push(l),
    probe: async () => (answers.length > 1 ? answers.shift()! : answers[0] ?? null),
  });
  const pool = fakePool();
  guard.attach(pool);
  return { guard, pool, lines };
}

/** Run a new connection through verify and wait until the pool may use it. */
async function connect(guard: ReturnType<typeof createStaleServerGuard>, row: typeof OLD | Error | null): Promise<FakeClient> {
  const c = fakeClient();
  const done = vi.fn();
  guard.verify(c.client, done);
  if (row) {
    c.answer(row);
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith());
  }
  return c;
}

afterEach(() => {
  delete process.env.DB_STALE_SERVER_GUARD;
});

describe('createStaleServerGuard', () => {
  it('destroys the connections to a server once the probe has lost it and reached a different primary', async () => {
    const { guard, lines } = scripted([oldServer, null, newServer]);
    const a = await connect(guard, OLD);
    const b = await connect(guard, OLD);

    expect(await guard.check()).toBe(0);
    expect(await guard.check()).toBe(0); // lost: nothing is closed on that alone
    expect(a.destroy).not.toHaveBeenCalled();

    expect(await guard.check()).toBe(2);
    expect(a.destroy).toHaveBeenCalledTimes(1);
    expect(b.destroy).toHaveBeenCalledTimes(1);
    expect(lines).toEqual([
      '[db] test: the database server 10.42.1.7:5432 stopped answering; open connections wait for it or for a new primary',
      '[db] test: the primary is now 10.42.2.9:5432, it was 10.42.1.7:5432',
      expect.stringMatching(/^\[db\] test: closed 2 connection\(s\) still open to a replaced server/),
    ]);

    expect(await guard.check()).toBe(0); // each only once
  });

  it('keeps the connections to the new primary', async () => {
    const { guard } = scripted([oldServer, newServer]);
    const old = await connect(guard, OLD);
    await guard.check();
    const fresh = await connect(guard, NEW);

    expect(await guard.check()).toBe(1);
    expect(old.destroy).toHaveBeenCalled();
    expect(fresh.destroy).not.toHaveBeenCalled();
  });

  it('the same server back after an outage keeps its connections', async () => {
    const { guard, lines } = scripted([oldServer, null, null, oldServer]);
    const a = await connect(guard, OLD);
    for (let i = 0; i < 4; i += 1) await guard.check();
    expect(a.destroy).not.toHaveBeenCalled();
    expect(lines).toEqual([
      expect.stringMatching(/stopped answering/),
      '[db] test: the database server 10.42.1.7:5432 answers again',
    ]);
  });

  it('a restart of the same server is a new server', async () => {
    const restarted = identityOf({ ...OLD, started: '2026-12-01 11:00:00+00' });
    const { guard } = scripted([oldServer, restarted]);
    const a = await connect(guard, OLD);
    await guard.check();
    expect(await guard.check()).toBe(1);
    expect(a.destroy).toHaveBeenCalled();
  });

  it('acts on nothing when the probe reaches a standby', async () => {
    const standby = identityOf({ ...NEW, standby: true });
    const { guard } = scripted([oldServer, standby]);
    const a = await connect(guard, OLD);
    await guard.check();
    expect(await guard.check()).toBe(0);
    expect(a.destroy).not.toHaveBeenCalled();
  });

  it('a server back as the primary without a restart is trusted again', async () => {
    const { guard } = scripted([oldServer, null, newServer, null, oldServer]);
    await guard.check();
    await guard.check();
    await guard.check(); // old replaced by new
    await guard.check();
    await guard.check(); // old is the primary again, same start time
    const back = await connect(guard, OLD);
    expect(await guard.check()).toBe(0);
    expect(back.destroy).not.toHaveBeenCalled();
  });

  it('a new connection that never answers its first query is dropped after verifyTimeoutMs, and fails its checkout', async () => {
    vi.useFakeTimers();
    try {
      const guard = createStaleServerGuard({ name: 'test', probe: async () => oldServer, verifyTimeoutMs: 10_000 });
      guard.attach(fakePool());
      const silent = fakeClient();
      const done = vi.fn();
      guard.verify(silent.client, done);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(silent.destroy).toHaveBeenCalledTimes(1);
      expect(done).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/did not answer a new connection within 10000 ms/) }));

      // A late answer changes nothing.
      silent.answer(OLD);
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stop() waits for a check in flight, and nothing probes after it', async () => {
    let release: (v: ServerIdentity | null) => void = () => undefined;
    const probe = vi.fn(() => new Promise<ServerIdentity | null>((r) => { release = r; }));
    const guard = createStaleServerGuard({ name: 'test', probe });
    guard.attach(fakePool());
    const inFlight = guard.check();
    const stopped = guard.stop();
    let done = false;
    void stopped.then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    release(oldServer);
    await inFlight;
    await stopped;
    expect(done).toBe(true);
  });

  it('a connection whose identity query failed is never destroyed', async () => {
    const { guard } = scripted([oldServer, newServer]);
    const odd = await connect(guard, new Error('function inet_server_addr() does not exist'));
    await guard.check();
    expect(await guard.check()).toBe(0);
    expect(odd.destroy).not.toHaveBeenCalled();
  });

  it('verify passes a connection whose identity query failed, and keeps its errors from being unheard', async () => {
    const { guard } = scripted([oldServer]);
    const c = fakeClient();
    const done = vi.fn();
    guard.verify(c.client, done);
    c.answer(new Error('boom'));
    await vi.waitFor(() => expect(done).toHaveBeenCalledWith());
    expect(() => c.client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
  });

  it('forgets a connection the pool removed', async () => {
    const { guard, pool } = scripted([oldServer, newServer]);
    const a = await connect(guard, OLD);
    pool.emit('remove', a.client);
    await guard.check();
    expect(await guard.check()).toBe(0);
    expect(a.destroy).not.toHaveBeenCalled();
  });

  it('records nothing before attach, so nothing can pile up', async () => {
    const guard = createStaleServerGuard({ name: 'test', probe: async () => oldServer });
    const c = fakeClient();
    const done = vi.fn();
    guard.verify(c.client, done);
    expect(done).toHaveBeenCalledWith();
    expect(c.client.query).not.toHaveBeenCalled();
  });

  it('start() probes at once and then on its interval; DB_STALE_SERVER_GUARD=off keeps it off', async () => {
    vi.useFakeTimers();
    try {
      const probe = vi.fn(async () => oldServer);
      const guard = createStaleServerGuard({ name: 'test', probe, intervalMs: 5_000 });
      guard.attach(fakePool());
      guard.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(probe).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(probe).toHaveBeenCalledTimes(3);
      await guard.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(probe).toHaveBeenCalledTimes(3);

      process.env.DB_STALE_SERVER_GUARD = 'off';
      const off = vi.fn(async () => oldServer);
      const disabled = createStaleServerGuard({ name: 'test', probe: off });
      disabled.attach(fakePool());
      disabled.start();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(off).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('identityOf: address, port and start time; a Unix socket has no address', () => {
    expect(identityOf(OLD)).toEqual({ key: '10.42.1.7:5432@2026-12-01 10:00:00+00', label: '10.42.1.7:5432', primary: true });
    expect(identityOf({ addr: null, port: null, started: 's', standby: true }))
      .toEqual({ key: 'local socket@s', label: 'local socket', primary: false });
  });
});
