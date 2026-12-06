import { describe, it, expect, vi, beforeEach } from 'vitest';

const { notifyFiringSpy, notifyResolvedSpy } = vi.hoisted(() => ({
  notifyFiringSpy: vi.fn().mockResolvedValue(undefined),
  notifyResolvedSpy: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../notifications/events.js', () => ({
  notifyAdminSloAlertFiring: notifyFiringSpy,
  notifyAdminSloAlertResolved: notifyResolvedSpy,
}));

import { evaluateOnce, __resetEvaluatorStateForTest, VM_FAILURE_THRESHOLD } from './evaluator.js';
import { SLO_RULES, MONITORING_UNREACHABLE_RULE_ID, renderExpr, ruleById } from './rules.js';

const logger = { info: vi.fn(), warn: vi.fn() };

/**
 * In-memory stub of the two tables the evaluator touches. Mimics the
 * narrow drizzle surface used: select().from(t)[.where(...)],
 * insert(t).values(v), update(t).set(v).where(...).
 */
function dbStub(initial: { overrides?: Array<Record<string, unknown>> } = {}) {
  const alertRows = new Map<string, Record<string, unknown>>();
  const overrides = initial.overrides ?? [];
  const isAlertTable = (t: unknown): boolean =>
    Boolean(t && typeof t === 'object' && 'ruleId' in (t as object) && 'lastNotifiedAt' in (t as object));

  // alert_state is keyed by (rule_id, subject_key) now, so the stub is too.
  const rowKey = (ruleId: unknown, subjectKey: unknown): string =>
    `${String(ruleId)}\u0000${String(subjectKey ?? '')}`;

  /**
   * Collect every literal in a drizzle condition, walking NESTED
   * queryChunks. `and(eq(a, x), eq(b, y))` nests its Params one level down;
   * a flat `chunks.find(Param)` sees none of them, silently matched
   * nothing, and made every update a no-op.
   */
  const paramsOf = (cond: unknown): string[] => {
    const out: string[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as { value?: unknown; queryChunks?: unknown[]; constructor?: { name?: string } };
      if (n.constructor?.name === 'Param' && typeof n.value === 'string') out.push(n.value);
      for (const child of n.queryChunks ?? []) walk(child);
    };
    walk(cond);
    return out;
  };

  const matches = (row: Record<string, unknown>, params: string[]): boolean => {
    if (params.length === 0) return true;
    const [ruleId, subjectKey] = params;
    if (row.ruleId !== ruleId) return false;
    // A rule-scoped query (one param) matches every subject of that rule.
    return params.length < 2 || String(row.subjectKey ?? '') === subjectKey;
  };

  const db = {
    select: () => ({
      from: (t: unknown) => {
        const rows = isAlertTable(t) ? [...alertRows.values()] : overrides;
        return Object.assign(Promise.resolve(rows), {
          where: (cond: unknown) => Promise.resolve(
            [...alertRows.values()].filter((r) => matches(r, paramsOf(cond))),
          ),
        });
      },
    }),
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        alertRows.set(rowKey(v.ruleId, v.subjectKey), { ...v });
        return Promise.resolve();
      },
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          const params = paramsOf(cond);
          for (const [k, row] of alertRows) {
            if (matches(row, params)) alertRows.set(k, { ...row, ...v });
          }
          return Promise.resolve();
        },
      }),
    }),
    _rows: alertRows,
    /** Tests address rows by rule id; every rule here has one subject. */
    _row: (ruleId: string): Record<string, unknown> | undefined =>
      [...alertRows.values()].find((r) => r.ruleId === ruleId),
  };
  return db;
}

/** fetch stub: map of "matched expr substring" → samples (or 'fail'). */
function vmFetchStub(behavior: Record<string, number[] | 'fail'>) {
  return vi.fn(async (url: string | URL) => {
    const u = decodeURIComponent(String(url));
    for (const [needle, conf] of Object.entries(behavior)) {
      if (!u.includes(needle)) continue;
      if (conf === 'fail') return { ok: false, status: 503, json: async () => ({}) } as Response;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          data: { resultType: 'vector', result: conf.map((v) => ({ metric: {}, value: [1, String(v)] })) },
        }),
      } as unknown as Response;
    }
    // default: healthy (empty vector)
    return {
      ok: true,
      status: 200,
      json: async () => ({ status: 'success', data: { resultType: 'vector', result: [] } }),
    } as unknown as Response;
  });
}

beforeEach(() => {
  __resetEvaluatorStateForTest();
  notifyFiringSpy.mockClear();
  notifyResolvedSpy.mockClear();
});

describe('monitoring rules pack', () => {
  it('every rule has a unique id and renders $T', () => {
    const ids = new Set(SLO_RULES.map((r) => r.id));
    expect(ids.size).toBe(SLO_RULES.length);
    for (const r of SLO_RULES) {
      expect(r.expr).toContain('$T');
      expect(renderExpr(r, null)).not.toContain('$T');
      expect(renderExpr(r, 0.42)).toContain('0.42');
    }
  });

  it('the LE canary rule exists with a zero-tolerance posture', () => {
    const r = ruleById('acme-order-rate');
    expect(r).toBeDefined();
    expect(r!.expr).toContain('platform_acme_renewals_total');
  });
});

describe('monitoring evaluator', () => {
  it('fires immediately for forSeconds=0 rules and notifies admins once', async () => {
    const db = dbStub();
    // Violate only the acme-order-rate rule (forSeconds=0).
    const fetchFn = vmFetchStub({ platform_acme_renewals_total: [7] });
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' });
    const row = db._row('acme-order-rate');
    expect(row?.state).toBe('firing');
    expect(notifyFiringSpy).toHaveBeenCalledTimes(1);
    expect(notifyFiringSpy.mock.calls[0][1]).toMatchObject({
      ruleId: 'acme-order-rate',
      severity: 'warning',
      value: '7',
    });
    expect(notifyFiringSpy.mock.calls[0][1].ruleName).toContain('ACME renewal activity');

    // Second tick, still violated → throttled (no second notification).
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' });
    expect(notifyFiringSpy).toHaveBeenCalledTimes(1);
  });

  it('holds for forSeconds before firing, then resolves with a notification', async () => {
    const db = dbStub();
    // Match the cnpg-down expr by its job selector — a bare 'cnpg' substring
    // would also hit the system-container-oom rule's cnpg-system namespace.
    const fetchFn = vmFetchStub({ 'job="cnpg"': [1] }); // cnpg-down: forSeconds=300
    const t0 = new Date('2026-06-12T10:00:00Z');
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' }, t0);
    expect(db._row('cnpg-down')?.state ?? 'absent').not.toBe('firing'); // pending

    const t1 = new Date(t0.getTime() + 6 * 60_000);
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' }, t1);
    expect(db._row('cnpg-down')?.state).toBe('firing');
    expect(notifyFiringSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(notifyFiringSpy.mock.calls.at(-1)![1]).toMatchObject({
      ruleId: 'cnpg-down',
      severity: 'critical',
    });

    // Recovery → resolved + resolved-category notification.
    const healthy = vmFetchStub({});
    const t2 = new Date(t1.getTime() + 60_000);
    await evaluateOnce(db as never, logger, { fetchFn: healthy, baseUrl: 'http://vm' }, t2);
    expect(db._row('cnpg-down')?.state).toBe('resolved');
    expect(notifyResolvedSpy).toHaveBeenCalledTimes(1);
    expect(notifyResolvedSpy.mock.calls[0][1]).toMatchObject({ ruleId: 'cnpg-down' });
  });

  it('tracks and NAMES each affected object separately', async () => {
    // The operator's report: "CERT NOT READY and CERT EXPIRY in
    // notifications, the SLO page and Active Alerts, but NOWHERE does it
    // show which certificate and which tenant is affected."
    //
    // Two broken certificates in different namespaces must produce two
    // alert rows and two notifications, each naming its own certificate.
    const db = dbStub();
    const fetchFn = vi.fn(async (url: string | URL) => {
      const u = decodeURIComponent(String(url));
      const hit = u.includes('certmanager_certificate_ready_status');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          data: {
            resultType: 'vector',
            result: hit
              ? [
                  { metric: { name: 'wildcard-tls', namespace: 'tenant-acme', condition: 'False' }, value: [1, '1'] },
                  { metric: { name: 'apex-tls', namespace: 'platform', condition: 'False' }, value: [1, '1'] },
                ]
              : [],
          },
        }),
      } as unknown as Response;
    });

    const t0 = new Date('2026-08-19T10:00:00Z');
    await evaluateOnce(db as never, logger, { fetchFn: fetchFn as never, baseUrl: 'http://vm' }, t0);
    // cert-not-ready has forSeconds=1800 — hold past it.
    const t1 = new Date(t0.getTime() + 31 * 60_000);
    await evaluateOnce(db as never, logger, { fetchFn: fetchFn as never, baseUrl: 'http://vm' }, t1);

    const rows = [...db._rows.values()].filter((r) => r.ruleId === 'cert-not-ready');
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.state === 'firing')).toBe(true);

    const subjects = rows.map((r) => (r.subjectLabels as Record<string, string>).name).sort();
    expect(subjects).toEqual(['apex-tls', 'wildcard-tls']);

    // …and the admin is TOLD which one, not just that "a certificate" broke.
    const certCalls = notifyFiringSpy.mock.calls.filter((c) => c[1].ruleId === 'cert-not-ready');
    expect(certCalls).toHaveLength(2);
    const labels = certCalls.map((c) => c[1].subject).sort();
    expect(labels[0]).toContain('apex-tls');
    expect(labels[0]).toContain('platform');
    expect(labels[1]).toContain('wildcard-tls');
    expect(labels[1]).toContain('tenant-acme');
  });

  it('resolves one object while the other stays firing', async () => {
    const db = dbStub();
    const respond = (certs: Array<Record<string, string>>) => vi.fn(async (url: string | URL) => {
      const hit = decodeURIComponent(String(url)).includes('certmanager_certificate_ready_status');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          data: {
            resultType: 'vector',
            result: hit ? certs.map((m) => ({ metric: m, value: [1, '1'] })) : [],
          },
        }),
      } as unknown as Response;
    });

    const both = respond([
      { name: 'wildcard-tls', namespace: 'tenant-acme', condition: 'False' },
      { name: 'apex-tls', namespace: 'platform', condition: 'False' },
    ]);
    const t0 = new Date('2026-08-19T10:00:00Z');
    await evaluateOnce(db as never, logger, { fetchFn: both as never, baseUrl: 'http://vm' }, t0);
    const t1 = new Date(t0.getTime() + 31 * 60_000);
    await evaluateOnce(db as never, logger, { fetchFn: both as never, baseUrl: 'http://vm' }, t1);

    // apex-tls recovers; wildcard-tls is still broken.
    const oneLeft = respond([{ name: 'wildcard-tls', namespace: 'tenant-acme', condition: 'False' }]);
    const t2 = new Date(t1.getTime() + 60_000);
    await evaluateOnce(db as never, logger, { fetchFn: oneLeft as never, baseUrl: 'http://vm' }, t2);

    const byName = new Map(
      [...db._rows.values()]
        .filter((r) => r.ruleId === 'cert-not-ready')
        .map((r) => [(r.subjectLabels as Record<string, string>).name, r.state]),
    );
    expect(byName.get('apex-tls')).toBe('resolved');
    expect(byName.get('wildcard-tls')).toBe('firing');

    const resolvedFor = notifyResolvedSpy.mock.calls.filter((c) => c[1].ruleId === 'cert-not-ready');
    expect(resolvedFor).toHaveLength(1);
    expect(resolvedFor[0][1].subject).toContain('apex-tls');
  });

  it('fires on ZERO-VALUED comparison passes (vector(0) > -1 shape)', async () => {
    // Regression for the live induce: `(count(...) or
    // vector(0)) > -1` passes with sample value 0 — the evaluator must
    // treat ANY surviving sample as a violation, not just value>0.
    const db = dbStub({ overrides: [{ ruleId: 'acme-order-rate', enabled: true, threshold: -1 }] });
    const fetchFn = vmFetchStub({ platform_acme_renewals_total: [0] });
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' });
    expect(db._row('acme-order-rate')?.state).toBe('firing');
  });

  it('disabled override suppresses evaluation', async () => {
    const db = dbStub({ overrides: [{ ruleId: 'acme-order-rate', enabled: false, threshold: null }] });
    const fetchFn = vmFetchStub({ platform_acme_renewals_total: [99] });
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' });
    expect((db._row('acme-order-rate') !== undefined)).toBe(false);
    expect(notifyFiringSpy).not.toHaveBeenCalled();
  });

  it('threshold override re-parameterises the expression', async () => {
    const db = dbStub({ overrides: [{ ruleId: 'longhorn-headroom', enabled: true, threshold: 0.01 }] });
    const fetchFn = vmFetchStub({});
    await evaluateOnce(db as never, logger, { fetchFn, baseUrl: 'http://vm' });
    const urls = fetchFn.mock.calls.map((c) => decodeURIComponent(String(c[0])));
    const lh = urls.find((u) => u.includes('longhorn_node_storage_usage_bytes'));
    expect(lh).toContain('> 0.01');
  });

  it('raises monitoring-unreachable after consecutive total failures, via the VM-independent path', async () => {
    const db = dbStub();
    const failAll = vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) } as Response));
    for (let i = 0; i < VM_FAILURE_THRESHOLD; i += 1) {
      await evaluateOnce(db as never, logger, { fetchFn: failAll as never, baseUrl: 'http://vm' });
    }
    const row = db._row(MONITORING_UNREACHABLE_RULE_ID);
    expect(row?.state).toBe('firing');
    expect(notifyFiringSpy.mock.calls.some(
      (c) => c[1].ruleId === MONITORING_UNREACHABLE_RULE_ID && c[1].severity === 'critical',
    )).toBe(true);

    // One healthy tick clears the streak and resolves.
    const healthy = vmFetchStub({});
    await evaluateOnce(db as never, logger, { fetchFn: healthy, baseUrl: 'http://vm' });
    expect(db._row(MONITORING_UNREACHABLE_RULE_ID)?.state).toBe('resolved');
  });
});

describe('monitoring evaluator — a target that misses a scrape and recovers before its alert fires', () => {
  // Production: the database primary's exporter missed one scrape during a
  // 20 s network drop, and "system-db instance down" (5 min) plus "Scrape
  // target down" (10 min) fired on that very tick. Its one earlier miss, 27 h
  // before, had left both "for" timers running: a subject that never fired has
  // no alert_state row, and only stored rows were ever visited to clear one.
  const MIN = 60_000;
  const t0 = new Date('2026-11-20T21:14:00Z');
  const at = (m: number) => new Date(t0.getTime() + m * MIN);
  const TARGET = { __name__: 'up', job: 'cnpg', instance: '10.42.0.5:9187', pod: 'system-db-3' };
  /** `up <= 0` and `up{job="cnpg"} <= 0` both return the target while it is down. */
  const scrape = (down: boolean) => ({
    baseUrl: 'http://vm',
    fetchFn: vi.fn(async (url: string | URL) => {
      const hit = down && /query=up(\{job="cnpg"\})? <=/.test(decodeURIComponent(String(url)));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          data: { resultType: 'vector', result: hit ? [{ metric: TARGET, value: [1, '0'] }] : [] },
        }),
      } as unknown as Response;
    }) as never,
  });
  const UP_RULES = ['cnpg-down', 'scrape-target-down'];
  const firedFor = () => notifyFiringSpy.mock.calls.map((c) => c[1].ruleId).filter((id) => UP_RULES.includes(id));

  it('waits the full hold again on its next miss, instead of firing at once', async () => {
    const db = dbStub();
    await evaluateOnce(db as never, logger, scrape(true), at(0));
    await evaluateOnce(db as never, logger, scrape(false), at(1));
    expect([...db._rows.values()].filter((r) => UP_RULES.includes(String(r.ruleId)))).toHaveLength(0);

    // 27 hours later, one more missed scrape.
    await evaluateOnce(db as never, logger, scrape(true), at(27 * 60));
    await evaluateOnce(db as never, logger, scrape(false), at(27 * 60 + 1));
    expect(firedFor()).toEqual([]);
    expect(notifyResolvedSpy).not.toHaveBeenCalled();
  });

  it('still fires once the target stays down for the hold', async () => {
    const db = dbStub();
    await evaluateOnce(db as never, logger, scrape(true), at(0));
    await evaluateOnce(db as never, logger, scrape(false), at(1));
    for (const m of [60, 61, 64, 65]) await evaluateOnce(db as never, logger, scrape(true), at(m));
    expect(firedFor()).toEqual(['cnpg-down']); // 5 min since 60, scrape-target-down still holds
    for (const m of [66, 70]) await evaluateOnce(db as never, logger, scrape(true), at(m));
    expect(firedFor()).toEqual(['cnpg-down', 'scrape-target-down']);
  });

  it('keeps timing a target that stays down while another one recovers', async () => {
    const db = dbStub();
    const OTHER = { ...TARGET, instance: '10.42.0.6:9187', pod: 'system-db-2' };
    const down = (...targets: Array<Record<string, string>>) => ({
      baseUrl: 'http://vm',
      fetchFn: vi.fn(async (url: string | URL) => {
        const hit = /query=up\{job="cnpg"\} <=/.test(decodeURIComponent(String(url)));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'success',
            data: { resultType: 'vector', result: hit ? targets.map((metric) => ({ metric, value: [1, '0'] })) : [] },
          }),
        } as unknown as Response;
      }) as never,
    });
    await evaluateOnce(db as never, logger, down(TARGET, OTHER), at(0));
    for (const m of [1, 3]) await evaluateOnce(db as never, logger, down(TARGET), at(m));
    expect(firedFor()).toEqual([]);
    await evaluateOnce(db as never, logger, down(TARGET), at(5));
    expect(notifyFiringSpy.mock.calls.map((c) => c[1].subjectLabels?.pod)).toEqual(['system-db-3']);
  });

  it('starts over after the rule was disabled and enabled again', async () => {
    const enabled = dbStub();
    await evaluateOnce(enabled as never, logger, scrape(true), at(0));
    const disabled = dbStub({ overrides: [
      { ruleId: 'cnpg-down', enabled: false, threshold: null },
      { ruleId: 'scrape-target-down', enabled: false, threshold: null },
    ] });
    await evaluateOnce(disabled as never, logger, scrape(true), at(1));
    // Enabled again a day later, while the target happens to miss one scrape.
    await evaluateOnce(enabled as never, logger, scrape(true), at(24 * 60));
    expect(firedFor()).toEqual([]);
  });
});

describe('monitoring evaluator — pods on a server already reported down', () => {
  // Production, a server outage: the database replica on the dead server
  // paged "system-db instance down" and "Scrape target down" on top of the
  // server's own "down", because its `up` series named no node. Every scrape target now
  // names its pod's node (platform-api: `pod_node`).
  const MIN = 60_000;
  const t0 = new Date('2026-01-05T16:42:00Z');
  const at = (m: number) => new Date(t0.getTime() + m * MIN);
  const target = (labels: Record<string, string>) => ({
    baseUrl: 'http://vm',
    fetchFn: vi.fn(async (url: string | URL) => {
      const hit = /query=up(\{job="(cnpg|platform-api)"\})? <=/.test(decodeURIComponent(String(url)));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          data: { resultType: 'vector', result: hit ? [{ metric: { __name__: 'up', ...labels }, value: [1, '0'] }] : [] },
        }),
      } as unknown as Response;
    }) as never,
  });
  const nodeDDown = vi.fn(async () => new Map([['node-d', { until: at(200), reason: 'node-down' as const }]]));
  const UP_RULES = ['cnpg-down', 'scrape-target-down'];
  const fired = () => notifyFiringSpy.mock.calls.map((c) => c[1].ruleId).filter((id) => UP_RULES.includes(id));

  it('★ holds both alerts for the database replica on the down server', async () => {
    const db = dbStub();
    const vm = target({ job: 'cnpg', instance: '10.42.248.253:9187', pod: 'system-db-3', node: 'node-d' });
    for (const m of [0, 5, 6, 11, 30, 120]) await evaluateOnce(db as never, logger, vm, at(m), { joinGrace: nodeDDown });
    expect(fired()).toEqual([]);
  });

  it('holds a platform-api target by its pod_node label', async () => {
    const db = dbStub();
    const vm = target({ job: 'platform-api', instance: '10.42.248.9:9090', pod: 'platform-api-x', pod_node: 'node-d' });
    for (const m of [0, 6, 11, 30]) await evaluateOnce(db as never, logger, vm, at(m), { joinGrace: nodeDDown });
    expect(fired()).toEqual([]);
  });

  it('still pages for a replica on a server that is up', async () => {
    const db = dbStub();
    const vm = target({ job: 'cnpg', instance: '10.42.94.16:9187', pod: 'system-db-2', node: 'node-b' });
    for (const m of [0, 5, 6, 11]) await evaluateOnce(db as never, logger, vm, at(m), { joinGrace: nodeDDown });
    expect(fired()).toEqual(['cnpg-down', 'scrape-target-down']);
  });
});

describe('monitoring evaluator — nodes that are still joining', () => {
  // Operator requirement: a bootstrapping node must not page. node-health
  // already honours the 30-minute join grace; the SLO rules keyed by node
  // (CPU, memory, Longhorn disk, kernel OOM, per-node scrape targets) did not.
  const CPU = 'container_cpu_usage_seconds_total';
  const MIN = 60_000;
  const t0 = new Date('2026-10-01T12:00:00Z');
  const at = (m: number) => new Date(t0.getTime() + m * MIN);
  const vm = (needle: string, nodes: string[]) => ({
    baseUrl: 'http://vm',
    fetchFn: vi.fn(async (url: string | URL) => {
      const hit = decodeURIComponent(String(url)).includes(needle);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          data: { resultType: 'vector', result: hit ? nodes.map((node) => ({ metric: { node }, value: [1, '0.97'] })) : [] },
        }),
      } as unknown as Response;
    }) as never,
  });
  const joining = (...nodes: string[]) => vi.fn(async () => new Map(
    nodes.map((n) => [n, { until: at(30), reason: 'new-node' as const }]),
  ));
  const cpuCalls = (spy: typeof notifyFiringSpy) => spy.mock.calls.filter((c) => c[1].ruleId === 'node-cpu');
  const cpuRow = (db: ReturnType<typeof dbStub>, node: string) => [...db._rows.values()]
    .find((r) => r.ruleId === 'node-cpu' && (r.subjectLabels as Record<string, string>).node === node);

  it('records a joining node\'s alert as firing but announces only the established node', async () => {
    const db = dbStub();
    const load = joining('new-server');
    const both = vm(CPU, ['new-server', 'old-server']);
    await evaluateOnce(db as never, logger, both, at(0), { joinGrace: load });
    await evaluateOnce(db as never, logger, both, at(16), { joinGrace: load });

    expect(cpuRow(db, 'new-server')?.state).toBe('firing');
    expect(cpuRow(db, 'new-server')?.lastNotifiedAt).toBeNull();
    expect(cpuRow(db, 'old-server')?.state).toBe('firing');
    expect(cpuCalls(notifyFiringSpy).map((c) => c[1].subjectLabels)).toEqual([{ node: 'old-server' }]);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('new-server is joining (joined recently) — SLO alert node-cpu suppressed until 12:30 UTC'));
  });

  it('announces it on the first tick after the window when it is still firing', async () => {
    const db = dbStub();
    const one = vm(CPU, ['new-server']);
    await evaluateOnce(db as never, logger, one, at(0), { joinGrace: joining('new-server') });
    await evaluateOnce(db as never, logger, one, at(16), { joinGrace: joining('new-server') });
    expect(cpuCalls(notifyFiringSpy)).toHaveLength(0);

    await evaluateOnce(db as never, logger, one, at(31), { joinGrace: joining() });
    expect(cpuCalls(notifyFiringSpy)).toHaveLength(1);
    expect(cpuCalls(notifyFiringSpy)[0][1].subjectLabels).toEqual({ node: 'new-server' });
    expect(cpuRow(db, 'new-server')?.lastNotifiedAt).toEqual(at(31));

    // …and only once — the normal 24h throttle applies from here.
    await evaluateOnce(db as never, logger, one, at(32), { joinGrace: joining() });
    expect(cpuCalls(notifyFiringSpy)).toHaveLength(1);
  });

  it('sends nothing at all when it clears inside the window', async () => {
    const db = dbStub();
    const load = joining('new-server');
    await evaluateOnce(db as never, logger, vm(CPU, ['new-server']), at(0), { joinGrace: load });
    await evaluateOnce(db as never, logger, vm(CPU, ['new-server']), at(16), { joinGrace: load });
    await evaluateOnce(db as never, logger, vm(CPU, []), at(20), { joinGrace: load });

    expect(cpuRow(db, 'new-server')?.state).toBe('resolved');
    expect(cpuCalls(notifyFiringSpy)).toHaveLength(0);
    expect(notifyResolvedSpy.mock.calls.filter((c) => c[1].ruleId === 'node-cpu')).toHaveLength(0);
  });

  it('does not let an earlier, announced episode swallow the held one', async () => {
    // The row still carries the timestamp of an alert announced an hour ago.
    // Reusing it would make the post-window tick read "already sent" (24h
    // throttle) and the operator would never hear of the new episode.
    const db = dbStub();
    db._rows.set('node-cpu\u0000node=new-server', {
      ruleId: 'node-cpu',
      subjectKey: 'node=new-server',
      subjectLabels: { node: 'new-server' },
      state: 'resolved',
      lastNotifiedAt: at(-60),
    });
    const one = vm(CPU, ['new-server']);
    await evaluateOnce(db as never, logger, one, at(0), { joinGrace: joining('new-server') });
    await evaluateOnce(db as never, logger, one, at(16), { joinGrace: joining('new-server') });
    expect(cpuRow(db, 'new-server')?.lastNotifiedAt).toBeNull();

    await evaluateOnce(db as never, logger, one, at(31), { joinGrace: joining() });
    expect(cpuCalls(notifyFiringSpy)).toHaveLength(1);
  });

  it('still announces the resolution of an alert that WAS announced', async () => {
    const db = dbStub();
    const one = vm(CPU, ['old-server']);
    await evaluateOnce(db as never, logger, one, at(0), { joinGrace: joining() });
    await evaluateOnce(db as never, logger, one, at(16), { joinGrace: joining() });
    await evaluateOnce(db as never, logger, vm(CPU, []), at(17), { joinGrace: joining() });
    expect(notifyResolvedSpy.mock.calls.filter((c) => c[1].ruleId === 'node-cpu')).toHaveLength(1);
  });

  // Outage hold (node-health/outage-hold.ts): operator report — a server shut
  // down on purpose produced "Scrape target down" for its kubelet targets on
  // top of its own down notice.
  const outage = (node: string) => vi.fn(async () => new Map([[node, { until: at(10), reason: 'node-down' as const }]]));

  it('holds a down node\'s state alert, and logs it as an outage', async () => {
    const db = dbStub();
    const one = vm(CPU, ['node-2']);
    await evaluateOnce(db as never, logger, one, at(0), { joinGrace: outage('node-2') });
    await evaluateOnce(db as never, logger, one, at(16), { joinGrace: outage('node-2') });
    expect(cpuRow(db, 'node-2')?.state).toBe('firing');
    expect(cpuCalls(notifyFiringSpy)).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('node-2 is down — SLO alert node-cpu suppressed while it is down'));
  });

  it('never holds an event rule for an outage — a kernel OOM may be why the node went down', async () => {
    const db = dbStub();
    const oom = vm('container_oom_events_total', ['node-2']);
    await evaluateOnce(db as never, logger, oom, at(0), { joinGrace: outage('node-2') });
    expect(notifyFiringSpy.mock.calls.filter((c) => c[1].ruleId === 'node-kernel-oom').map((c) => c[1].subjectLabels))
      .toEqual([{ node: 'node-2' }]);
  });

  it('still holds an event rule for a JOINING node', async () => {
    const db = dbStub();
    const oom = vm('container_oom_events_total', ['new-server']);
    await evaluateOnce(db as never, logger, oom, at(0), { joinGrace: joining('new-server') });
    expect(notifyFiringSpy.mock.calls.filter((c) => c[1].ruleId === 'node-kernel-oom')).toHaveLength(0);
  });

  it('never asks for the join grace while nothing names a node', async () => {
    const db = dbStub();
    const load = joining('new-server');
    await evaluateOnce(db as never, logger, vm(CPU, []), at(0), { joinGrace: load });
    // A cluster-wide rule firing carries no node label either.
    await evaluateOnce(db as never, logger, { fetchFn: vmFetchStub({ platform_acme_renewals_total: [3] }), baseUrl: 'http://vm' }, at(1), { joinGrace: load });
    expect(load).not.toHaveBeenCalled();
    expect(notifyFiringSpy.mock.calls.some((c) => c[1].ruleId === 'acme-order-rate')).toBe(true);
  });
});

describe('monitoring evaluator — transfer routes left out of the latency rule', () => {
  const LATENCY = 'traefik_service_request_duration_seconds_bucket';
  const JMAP = 'mail-stalwart-webadmin-5e1f61032c54a5d7b5b8@kubernetescrd';
  const PANEL = 'platform-platform-ingress-8fb24f7075dfc9474ea9@kubernetescrd';
  const t0 = new Date('2026-10-01T12:00:00Z');
  const later = new Date(t0.getTime() + 16 * 60_000); // past the rule's 900 s `for`

  /**
   * vmsingle as far as the latency rule's selector goes: slow requests exist
   * on `slowOn`, and they survive the query only if the rendered
   * `service!~"…"` (anchored, as in MetricsQL) does not match that series.
   */
  const vmWithSlowRequestsOn = (slowOn: string) => vi.fn(async (url: string | URL) => {
    const q = decodeURIComponent(String(url));
    const excluded = /service!~"([^"]*)"/.exec(q)?.[1];
    const survives = q.includes(LATENCY) && excluded !== undefined && !new RegExp(`^(?:${excluded})$`).test(slowOn);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'success',
        data: { resultType: 'vector', result: survives ? [{ metric: {}, value: [1, '0.2'] }] : [] },
      }),
    } as unknown as Response;
  });

  const run = async (slowOn: string, transferServices: () => Promise<readonly string[]>, log = logger) => {
    const db = dbStub();
    const fetchFn = vmWithSlowRequestsOn(slowOn) as never;
    await evaluateOnce(db as never, log, { fetchFn, baseUrl: 'http://vm' }, t0, { transferServices });
    await evaluateOnce(db as never, log, { fetchFn, baseUrl: 'http://vm' }, later, { transferServices });
    return db._row('platform-latency-slow-share')?.state ?? 'absent';
  };

  it('does not fire on slow requests that are all on a transfer route', async () => {
    expect(await run(JMAP, async () => [JMAP])).toBe('absent');
  });

  it('still fires on the platform\'s own slow requests', async () => {
    expect(await run(PANEL, async () => [JMAP])).toBe('firing');
  });

  it('counts every route, and says so, when the live routes cannot be read', async () => {
    const warn = vi.fn();
    const state = await run(JMAP, async () => { throw new Error('IngressRoute list timed out after 3000ms'); }, { info: vi.fn(), warn });
    expect(state).toBe('firing');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('transfer routes unknown'), expect.stringContaining('timed out'));
  });

  it('reads the routes once per tick, and logs the set only when it changes', async () => {
    const load = vi.fn(async () => [JMAP]);
    const info = vi.fn();
    await run(PANEL, load, { info, warn: vi.fn() });
    expect(load).toHaveBeenCalledTimes(2); // two ticks
    expect(info.mock.calls.filter((c) => String(c[0]).includes('leaves out 1 transfer route'))).toHaveLength(1);
  });

  it('warns when the cluster reports no transfer routes at all', async () => {
    const warn = vi.fn();
    await run(PANEL, async () => [], { info: vi.fn(), warn });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no transfer routes found'));
  });
});

describe('monitoring evaluator — tenants already reported down left out of the availability rules', () => {
  const DOWN = 'tenant-down-site-0123456789abcdef0123@kubernetescrd';
  const OTHER = 'tenant-up-site-fedcba98765432100123@kubernetescrd';
  const t0 = new Date('2026-10-01T12:00:00Z');
  const later = new Date(t0.getTime() + 6 * 60_000); // past the fast burn's 300 s `for`

  /**
   * vmsingle as far as the availability rules go: every 5xx is on `failingOn`.
   * The ratio survives only if the rendered reported-down alternation (anchored,
   * as in MetricsQL) does not match that route — i.e. its 5xx are not
   * subtracted. Any other query finds nothing.
   */
  const vmWithErrorsOn = (failingOn: string) => vi.fn(async (url: string | URL) => {
    const q = decodeURIComponent(String(url));
    const down = /traefik_router_requests_total\{service=~"([^"]*)"/.exec(q)?.[1];
    const survives = q.includes('traefik_entrypoint_requests_total') && down !== undefined
      && !new RegExp(`^(?:${down})$`).test(failingOn);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        status: 'success',
        data: { resultType: 'vector', result: survives ? [{ metric: {}, value: [1, '0.9'] }] : [] },
      }),
    } as unknown as Response;
  });

  const run = async (failingOn: string, reportedDownServices: (s: number) => Promise<readonly string[]>, log = logger) => {
    const db = dbStub();
    const fetchFn = vmWithErrorsOn(failingOn) as never;
    await evaluateOnce(db as never, log, { fetchFn, baseUrl: 'http://vm' }, t0, { reportedDownServices });
    await evaluateOnce(db as never, log, { fetchFn, baseUrl: 'http://vm' }, later, { reportedDownServices });
    return db._row('api-availability-fast-burn')?.state ?? 'absent';
  };

  it('does not page when every error is on a tenant already reported down', async () => {
    expect(await run(DOWN, async () => [DOWN])).toBe('absent');
  });

  it('still pages on errors elsewhere while a tenant is reported down', async () => {
    expect(await run(OTHER, async () => [DOWN])).toBe('firing');
  });

  it('pages as before with nobody reported down', async () => {
    expect(await run(DOWN, async () => [])).toBe('firing');
  });

  it('counts every route, and says so, when the reported tenants cannot be read', async () => {
    const warn = vi.fn();
    const state = await run(DOWN, async () => { throw new Error('connection refused'); }, { info: vi.fn(), warn });
    expect(state).toBe('firing');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tenants reported down unknown'), expect.stringContaining('connection refused'));
  });

  it('asks once per window per tick, with each rule\'s own window', async () => {
    const load = vi.fn(async () => [DOWN]);
    await run(OTHER, load);
    const windows = load.mock.calls.map((c) => c[0]);
    // two ticks x (fast window, slow window)
    expect(windows).toHaveLength(4);
    expect(new Set(windows)).toEqual(new Set([ruleById('api-availability-fast-burn')!.reportedDownWindowSeconds, ruleById('api-availability-slow-burn')!.reportedDownWindowSeconds]));
  });
});
