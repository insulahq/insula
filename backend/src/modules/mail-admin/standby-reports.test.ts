import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  failureSince,
  getCurrentStandbyReports,
  getStandbyFailures,
  getStandbyReports,
  parseStandbyFailureBody,
  recordStandbyFailure,
  recordStandbyReport,
} from './standby-reports.js';
import { ApiError } from '../../shared/errors.js';

// Lightweight stub of the Drizzle chain used by the module. Captures
// the SET value we'd push to UPDATE so the test can assert what the
// SQL snippet looks like without spinning up Postgres.
function buildDbStub(initialReports: Record<string, unknown> | null, failures: Record<string, unknown> | null = null) {
  const calls: { setArg?: unknown; set?: Record<string, unknown> } = {};
  let updateState: Record<string, unknown> | null = initialReports;
  const stub = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => [{ reports: updateState, failures }],
        }),
      }),
    }),
    update: () => ({
      set: (arg: { mailStandbyReports: unknown }) => {
        calls.setArg = arg.mailStandbyReports;
        calls.set = arg;
        // Smoke: the SQL snippet should reference jsonb_set
        // and the input node key. We don't execute it.
        return { where: async () => undefined };
      },
    }),
  };
  return { stub, calls, setReports: (r: typeof initialReports) => { updateState = r; } };
}

describe('mail-admin standby-reports', () => {
  beforeEach(() => vi.useRealTimers());

  it('getStandbyReports returns empty list when column is NULL', async () => {
    const { stub } = buildDbStub(null);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = await getStandbyReports(stub as any);
    expect(out).toEqual([]);
  });

  it('getStandbyReports adds ageSeconds + sorts by node', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-26T00:10:00Z'));
    const { stub } = buildDbStub({
      'staging3': {
        sizeBytes: 20_000_000,
        fileCount: 60,
        durationSeconds: 1,
        reportedAt: '2026-05-26T00:08:00Z',
      },
      'staging1': {
        sizeBytes: 18_000_000,
        fileCount: 59,
        durationSeconds: 1,
        reportedAt: '2026-05-26T00:09:00Z',
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = await getStandbyReports(stub as any);
    expect(out.map((r) => r.node)).toEqual(['staging1', 'staging3']);
    expect(out[0].ageSeconds).toBe(60);
    expect(out[1].ageSeconds).toBe(120);
  });

  it('getStandbyReports clamps negative age to 0 if clock skew', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-26T00:00:00Z'));
    const { stub } = buildDbStub({
      'staging1': {
        sizeBytes: 1,
        fileCount: 1,
        durationSeconds: 1,
        // Reported "in the future" — e.g. node clock ahead
        reportedAt: '2026-05-26T00:05:00Z',
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = await getStandbyReports(stub as any);
    expect(out[0].ageSeconds).toBe(0);
  });

  it('recordStandbyReport invokes set() with mailStandbyReports SQL snippet', async () => {
    const { stub, calls } = buildDbStub({});
    await recordStandbyReport(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      stub as any,
      { node: 'staging2', sizeBytes: 1234, fileCount: 5, durationSeconds: 2 },
    );
    // The set argument is a Drizzle SQL object; just smoke-check
    // that something was passed.
    expect(calls.setArg).toBeDefined();
    // A complete copy also ends the node's run of failed passes (the SQL is
    // proved against Postgres in standby-reports.integration.test.ts).
    expect(calls.set?.mailStandbyFailures).toBeDefined();
  });

  it('recordStandbyFailure writes only the failures column', async () => {
    const { stub, calls } = buildDbStub({});
    await recordStandbyFailure(stub as never, { node: 'sb', reason: 'rsync exit 23: x', passes: 1, since: '2026-12-19T09:25:00Z' });
    expect(Object.keys(calls.set ?? {})).toEqual(['mailStandbyFailures']);
  });

  it('getStandbyFailures reads every node and skips an entry that is not one', async () => {
    const { stub } = buildDbStub(null, {
      sb: { reason: 'rsync exit 23: x', at: '2026-12-19T09:30:00Z', since: '2026-12-19T09:25:00Z', passes: 2 },
      odd: { reason: 7 },
    });
    const out = await getStandbyFailures(stub as never);
    expect([...out.keys()]).toEqual(['sb']);
    expect(out.get('sb')).toEqual({ reason: 'rsync exit 23: x', at: '2026-12-19T09:30:00Z', since: '2026-12-19T09:25:00Z', passes: 2 });
  });
});

describe('parseStandbyFailureBody — what the copier posts', () => {
  const run = { passes: 1, since: '2026-12-19T09:25:00Z' };
  it('takes the node, the reason and the copier\'s run of failed passes', () => {
    expect(parseStandbyFailureBody({ node: ' sb3 ', reason: 'rsync exit 23: send_files failed to open "k": Permission denied (13)', passes: 11, since: '2026-12-19T09:25:00Z' }))
      .toEqual({ node: 'sb3', reason: 'rsync exit 23: send_files failed to open "k": Permission denied (13)', passes: 11, since: '2026-12-19T09:25:00Z' });
  });

  it('drops what must not reach an alert: control characters, separators, bidi overrides', () => {
    expect(parseStandbyFailureBody({ node: 'n', reason: 'rsync \u001b[31mexit\u001b[0m 23\rspoofed', ...run }).reason).toBe('rsync [31mexit [0m 23');
    expect(parseStandbyFailureBody({ node: 'n', reason: 'a\u2028second line', ...run }).reason).toBe('a');
    expect(parseStandbyFailureBody({ node: 'n', reason: 'file "\u202egnp.exe"\tnext', ...run }).reason).toBe('file " gnp.exe" next');
    expect(() => parseStandbyFailureBody({ node: 'n', reason: '\u0007\u0008', ...run })).toThrow(ApiError);
  });

  it('keeps one line, at most 500 characters: it is shown as is', () => {
    expect(parseStandbyFailureBody({ node: 'n', reason: 'first line\nsecond line', ...run }).reason).toBe('first line');
    const long = parseStandbyFailureBody({ node: 'n', reason: 'x'.repeat(1500), ...run }).reason;
    expect(long).toHaveLength(500);
    expect(long.endsWith('…')).toBe(true);
  });

  it.each([
    ['no body', undefined],
    ['no node', { reason: 'r' }],
    ['an empty reason', { node: 'n', reason: '  ' }],
    ['a reason that is not text', { node: 'n', reason: 23 }],
    ['a node name too long', { node: 'n'.repeat(254), reason: 'r', passes: 1, since: '2026-12-19T09:25:00Z' }],
    ['no run count', { node: 'n', reason: 'r', since: '2026-12-19T09:25:00Z' }],
    ['a run of no passes', { node: 'n', reason: 'r', passes: 0, since: '2026-12-19T09:25:00Z' }],
    ['a start that is not a time', { node: 'n', reason: 'r', passes: 1, since: 'yesterday' }],
  ])('refuses %s with a 400', (_label, body) => {
    let err: unknown;
    try { parseStandbyFailureBody(body); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(400);
    expect((err as ApiError).code).toBe('VALIDATION_ERROR');
  });
});

describe('failureSince — only a failure newer than the copy explains it', () => {
  const f = { reason: 'r', at: '2026-12-19T10:00:00Z', since: '2026-12-19T09:25:00Z', passes: 8 };
  it('a failure after the copy\'s report counts', () => {
    expect(failureSince(f, { reportedAt: '2026-12-19T09:20:00Z' })).toBe(f);
  });
  it('one from before the copy (filed under the node\'s other name, missed by the clear) does not', () => {
    expect(failureSince(f, { reportedAt: '2026-12-19T10:05:00Z' })).toBeNull();
  });
  it('on a first copy, one from before the node became a standby does not', () => {
    expect(failureSince(f, { standbySince: '2026-12-19T10:01:00Z' })).toBeNull();
    expect(failureSince(f, { standbySince: '2026-12-19T09:00:00Z' })).toBe(f);
  });
  it('none, or an unreadable time, is no failure', () => {
    expect(failureSince(undefined, {})).toBeNull();
    expect(failureSince({ ...f, at: 'later' }, {})).toBeNull();
  });
});

describe('getCurrentStandbyReports — the nodes that are standbys now', () => {
  const at = (secondsAgo: number) => new Date(Date.now() - secondsAgo * 1000).toISOString();
  const r = (reportedAt: string) => ({ sizeBytes: 1, fileCount: 1, durationSeconds: 0, reportedAt });
  const STANDBY = { 'insula.host/mail-standby': 'true' };
  const SINCE = 'insula.host/mail-standby-since';
  const running = (node: string) => ({ spec: { nodeName: node }, status: { phase: 'Running', containerStatuses: [{ state: { running: {} } }] } });
  // Every labelled node's copier runs unless a test says otherwise.
  const cluster = (nodes: Array<{ metadata: Record<string, unknown> }>, pods = nodes.map((n) => running(n.metadata.name as string))) => ({
    listNodes: async () => nodes as never,
    listCopierPods: async () => pods,
  });

  it('leaves out a node that is no longer a standby, and lists one still on its first copy', async () => {
    // Production after moving the standby from one node to another: the old one kept its last
    // report and showed red for good.
    const { stub } = buildDbStub({ old: r(at(6 * 3600)), current: r(at(60)) });
    const view = await getCurrentStandbyReports(stub as never, cluster([
      { metadata: { name: 'old', labels: {} } },
      { metadata: { name: 'current', labels: STANDBY } },
      { metadata: { name: 'new', labels: STANDBY, annotations: { [SINCE]: at(300) } } },
    ]));
    expect(view.reports.map((x) => x.node)).toEqual(['current']);
    expect(view.preparing).toEqual([{ node: 'new', since: expect.any(String), state: 'preparing', lastFailure: null }]);
  });

  it('a report from before a node became a standby again leaves it preparing', async () => {
    const { stub } = buildDbStub({ back: r(at(86_400)) });
    const view = await getCurrentStandbyReports(stub as never, cluster([
      { metadata: { name: 'back', labels: STANDBY, annotations: { [SINCE]: at(120) } } },
    ]));
    expect(view.reports).toEqual([]);
    expect(view.preparing.map((p) => p.node)).toEqual(['back']);
  });

  it('says a first copy whose copier is not running is not preparing', async () => {
    const { stub } = buildDbStub({});
    const view = await getCurrentStandbyReports(stub as never, cluster([
      { metadata: { name: 'stuck', labels: STANDBY, annotations: { [SINCE]: at(15 * 60) } } },
      { metadata: { name: 'starting', labels: STANDBY, annotations: { [SINCE]: at(60) } } },
    ], []));
    expect(view.preparing).toEqual([
      { node: 'starting', since: expect.any(String), state: 'preparing', lastFailure: null },
      { node: 'stuck', since: expect.any(String), state: 'not_running', lastFailure: null },
    ]);
  });

  it('finds a report filed under the hostname label', async () => {
    const { stub } = buildDbStub({ 'sb-host': r(at(30)) });
    const view = await getCurrentStandbyReports(stub as never, cluster([
      { metadata: { name: 'sb-node.example.test', labels: { ...STANDBY, 'kubernetes.io/hostname': 'sb-host' } } },
    ]));
    expect(view.reports.map((x) => x.node)).toEqual(['sb-host']);
  });

  it('gives a report the passes failed since it, and a first copy those since the node became a standby', async () => {
    const fail = (at: string, since = at) => ({ reason: 'rsync exit 23: send_files failed to open "k": Permission denied (13)', at, since, passes: 3 });
    const { stub } = buildDbStub(
      { failing: r(at(3600)), recovered: r(at(30)) },
      { failing: fail(at(60), at(3300)), recovered: fail(at(300)), 'new-host': fail(at(30)), back: fail(at(900)) },
    );
    const view = await getCurrentStandbyReports(stub as never, cluster([
      { metadata: { name: 'failing', labels: STANDBY } },
      { metadata: { name: 'recovered', labels: STANDBY } },
      // Filed under the hostname label, like its reports can be.
      { metadata: { name: 'new.example.test', labels: { ...STANDBY, 'kubernetes.io/hostname': 'new-host' }, annotations: { [SINCE]: at(120) } } },
      // Its failure is from an earlier stint as a standby.
      { metadata: { name: 'back', labels: STANDBY, annotations: { [SINCE]: at(120) } } },
    ]));
    expect(view.reports.find((x) => x.node === 'failing')?.lastFailure).toMatchObject({ passes: 3, reason: expect.stringContaining('Permission denied') });
    expect(view.reports.find((x) => x.node === 'recovered')?.lastFailure).toBeNull();
    expect(view.preparing.find((p) => p.node === 'new.example.test')?.lastFailure).toMatchObject({ passes: 3 });
    expect(view.preparing.find((p) => p.node === 'back')?.lastFailure).toBeNull();
  });

  it('returns every report when the nodes cannot be listed — not an empty tile', async () => {
    const { stub } = buildDbStub({ a: r(at(10)), b: r(at(20)) });
    const view = await getCurrentStandbyReports(stub as never, {
      listNodes: async () => { throw new Error('apiserver unavailable'); },
      listCopierPods: async () => [],
    });
    expect(view.reports.map((x) => x.node)).toEqual(['a', 'b']);
    expect(view.preparing).toEqual([]);
  });
});
