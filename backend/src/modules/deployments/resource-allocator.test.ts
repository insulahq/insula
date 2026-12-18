import { describe, it, expect } from 'vitest';
import {
  allocateResources,
  InsufficientResourceBudgetError,
  DEFAULT_MIN_CPU,
  type AllocatorComponentInput,
  type AllocationResult,
} from './resource-allocator.js';

/** The reservation model, which every case in the first block describes. */
const allocateLegacy = (
  total: { cpu: string; memory: string },
  components: readonly AllocatorComponentInput[],
): Map<string, AllocationResult> => allocateResources(total, components, { cpuScheduling: 'legacy' });

describe('allocateResources', () => {
  it('single component gets the full budget regardless of shares', () => {
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [{ name: 'web' }]);
    expect(out.get('web')).toEqual({ cpu: '1000m', memory: '1024Mi' });
  });

  it('single component with weights still gets the full budget', () => {
    const out = allocateLegacy(
      { cpu: '500m', memory: '512Mi' },
      [{ name: 'web', resourceShare: { weight: 1 } }],
    );
    expect(out.get('web')).toEqual({ cpu: '500m', memory: '512Mi' });
  });

  it('multi-component without shares — even split (Nextcloud failure-mode fix)', () => {
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'web' },
      { name: 'db' },
      { name: 'cache' },
      { name: 'cron' },
    ]);
    expect(out.size).toBe(4);
    const cpus = [...out.values()].map((v) => parseInt(v.cpu, 10));
    const mems = [...out.values()].map((v) => parseInt(v.memory, 10));
    expect(cpus.reduce((a, b) => a + b, 0)).toBe(1000);
    expect(mems.reduce((a, b) => a + b, 0)).toBe(1024);
    // Each component within ~1 of even split (250/256) — rounding remainder
    // goes to first-named component due to weight-tie tiebreak.
    for (const c of cpus) expect(c).toBeGreaterThanOrEqual(250);
    for (const m of mems) expect(m).toBeGreaterThanOrEqual(256);
  });

  // ── the floor is what an operator can right-size DOWN to ────────────
  //
  // CPU is compressible and tenant pods carry no `limits.cpu`, so a request
  // is a scheduling reservation, not a cap. A 50m-per-component floor made
  // idle workloads un-shrinkable: sixteen production static sites each
  // reserved 100m and used 0m while the node sat at 98% of allocatable CPU
  // requests against 17% real use.

  it('exports the floor the API advertises, so the two cannot drift', () => {
    // getResourceBounds imports this rather than hardcoding its own number.
    // It previously advertised '0.1' while the allocator enforced '50m'.
    expect(DEFAULT_MIN_CPU).toBe('10m');
  });

  it('allocates a budget that the old 50m floor would have rejected', () => {
    // 2 components x 50m = 100m of floor; a 60m budget used to throw.
    const out = allocateLegacy({ cpu: '60m', memory: '256Mi' }, [
      { name: 'web', resourceShare: { weight: 50 } },
      { name: 'db', resourceShare: { weight: 50 } },
    ]);
    const total = [...out.values()].reduce((a, v) => a + parseInt(v.cpu, 10), 0);
    expect(total).toBe(60);
    for (const v of out.values()) expect(parseInt(v.cpu, 10)).toBeGreaterThanOrEqual(10);
  });

  it('still refuses a budget below the sum of the new floors', () => {
    // The floor is lower, not gone: 3 x 10m = 30m, and 20m cannot cover it.
    expect(() => allocateLegacy({ cpu: '20m', memory: '256Mi' }, [
      { name: 'a' }, { name: 'b' }, { name: 'c' },
    ])).toThrow(/INSUFFICIENT|minimum/i);
  });

  // Memory deliberately did NOT move: tenant pods run request == limit, so a
  // memory request IS the ceiling and lowering it buys an OOM kill.
  it('leaves the memory floor at 64Mi', () => {
    const out = allocateLegacy({ cpu: '1', memory: '256Mi' }, [
      { name: 'a' }, { name: 'b' }, { name: 'c' }, { name: 'd' },
    ]);
    for (const v of out.values()) expect(parseInt(v.memory, 10)).toBeGreaterThanOrEqual(64);
  });

  it('weighted split: weights distribute the budget above per-component minimums', () => {
    // Default min is 10m CPU / 64Mi memory per component. With 4 components:
    //   CPU min sum =  40m, remaining 960m distributed by weight
    //   Mem min sum = 256Mi, remaining 768Mi distributed by weight
    //
    // The CPU floor dropped 50m → 10m (see DEFAULT_MIN_CPU) so MORE of the
    // budget is distributed by weight and less is reserved as a floor —
    // which is the point of the change. Memory is untouched.
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'web', resourceShare: { weight: 50 } },
      { name: 'db', resourceShare: { weight: 35 } },
      { name: 'cache', resourceShare: { weight: 10 } },
      { name: 'cron', resourceShare: { weight: 5 } },
    ]);
    // CPU: 10 + (960 * weight / 100)  →  490 + 346 + 106 + 58 = 1000m exactly
    expect(out.get('web')!.cpu).toBe('490m');
    expect(out.get('db')!.cpu).toBe('346m');
    expect(out.get('cache')!.cpu).toBe('106m');
    expect(out.get('cron')!.cpu).toBe('58m');
    // Mem: 64 + (768 * weight / 100), remainder 2 → web
    expect(out.get('web')!.memory).toBe('450Mi');
    expect(out.get('db')!.memory).toBe('332Mi');
    expect(out.get('cache')!.memory).toBe('140Mi');
    expect(out.get('cron')!.memory).toBe('102Mi');
    // Totals sum exactly to the budget.
    const sumCpu = [...out.values()].reduce((a, v) => a + parseInt(v.cpu, 10), 0);
    const sumMem = [...out.values()].reduce((a, v) => a + parseInt(v.memory, 10), 0);
    expect(sumCpu).toBe(1000);
    expect(sumMem).toBe(1024);
  });

  it('weighted split with explicit zero minimums lets weights be exact proportions', () => {
    // Bypass the default 50m/64Mi minimum by declaring 0 explicitly.
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'web', resourceShare: { weight: 50, minCpu: '0', minMemory: '0' } },
      { name: 'db', resourceShare: { weight: 35, minCpu: '0', minMemory: '0' } },
      { name: 'cache', resourceShare: { weight: 10, minCpu: '0', minMemory: '0' } },
      { name: 'cron', resourceShare: { weight: 5, minCpu: '0', minMemory: '0' } },
    ]);
    expect(out.get('web')!.cpu).toBe('500m');
    expect(out.get('db')!.cpu).toBe('350m');
    expect(out.get('cache')!.cpu).toBe('100m');
    expect(out.get('cron')!.cpu).toBe('50m');
  });

  it('sum of allocations always equals the budget', () => {
    // Awkward ratios that produce floor remainders.
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'a', resourceShare: { weight: 3 } },
      { name: 'b', resourceShare: { weight: 3 } },
      { name: 'c', resourceShare: { weight: 3 } },
    ]);
    const sumCpu = [...out.values()].reduce((a, v) => a + parseInt(v.cpu, 10), 0);
    const sumMem = [...out.values()].reduce((a, v) => a + parseInt(v.memory, 10), 0);
    expect(sumCpu).toBe(1000);
    expect(sumMem).toBe(1024);
  });

  it('remainder goes to the highest-weight component (deterministic)', () => {
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'a', resourceShare: { weight: 1 } },
      { name: 'b', resourceShare: { weight: 2 } },
      { name: 'c', resourceShare: { weight: 1 } },
    ]);
    const aCpu = parseInt(out.get('a')!.cpu, 10);
    const bCpu = parseInt(out.get('b')!.cpu, 10);
    const cCpu = parseInt(out.get('c')!.cpu, 10);
    // b has the highest weight so it gets the largest allocation.
    expect(bCpu).toBeGreaterThan(aCpu);
    expect(bCpu).toBeGreaterThan(cCpu);
    // Sum must be exact.
    expect(aCpu + bCpu + cCpu).toBe(1000);
    // a and c get the same allocation (same weight, same name-sort tiebreak
    // means remainder never lands on them).
    expect(aCpu).toBe(cCpu);
  });

  it('minimum floor enforces per-component minimums', () => {
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'web', resourceShare: { weight: 90 } },
      { name: 'tiny', resourceShare: { weight: 1, minCpu: '100m', minMemory: '128Mi' } },
    ]);
    expect(parseInt(out.get('tiny')!.cpu, 10)).toBeGreaterThanOrEqual(100);
    expect(parseInt(out.get('tiny')!.memory, 10)).toBeGreaterThanOrEqual(128);
  });

  it('throws INSUFFICIENT_BUDGET when sum of minimums exceeds the budget', () => {
    expect(() =>
      allocateLegacy({ cpu: '100m', memory: '128Mi' }, [
        { name: 'a', resourceShare: { weight: 1, minCpu: '100m', minMemory: '128Mi' } },
        { name: 'b', resourceShare: { weight: 1, minCpu: '100m', minMemory: '128Mi' } },
      ]),
    ).toThrow(InsufficientResourceBudgetError);

    try {
      allocateLegacy({ cpu: '100m', memory: '128Mi' }, [
        { name: 'a', resourceShare: { weight: 1, minCpu: '100m', minMemory: '128Mi' } },
        { name: 'b', resourceShare: { weight: 1, minCpu: '100m', minMemory: '128Mi' } },
      ]);
    } catch (e) {
      const err = e as InsufficientResourceBudgetError;
      expect(err.code).toBe('INSUFFICIENT_RESOURCE_BUDGET');
      expect(err.perComponentMinimums).toHaveLength(2);
      expect(err.required.cpu).toBe('200m');
      expect(err.required.memory).toBe('256Mi');
      expect(err.shortOn).toBe('cpu_and_memory');
    }
  });

  it('throws INSUFFICIENT_BUDGET with default 50m/64Mi minimums when total too small', () => {
    expect(() =>
      allocateLegacy({ cpu: '100m', memory: '128Mi' }, [
        { name: 'a' },
        { name: 'b' },
        { name: 'c' },
      ]),
    ).toThrow(InsufficientResourceBudgetError);
  });

  it('Job-type components are excluded from the budget', () => {
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'web' },
      { name: 'wp-install', type: 'job' },
    ] satisfies AllocatorComponentInput[]);
    // Only `web` should appear — wp-install keeps its hard-pinned resources.
    expect(out.size).toBe(1);
    expect(out.get('web')).toEqual({ cpu: '1000m', memory: '1024Mi' });
  });

  it('hard-pinned components are excluded from the budget', () => {
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'web' },
      { name: 'helper', resources: { cpu: '50m', memory: '64Mi' } },
    ] satisfies AllocatorComponentInput[]);
    expect(out.size).toBe(1);
    expect(out.has('web')).toBe(true);
    expect(out.has('helper')).toBe(false);
  });

  it('partial weight declarations fall back to even split (defence-in-depth)', () => {
    // Sync-time validator rejects this, but the runtime allocator must
    // not crash or produce silly allocations if a bad manifest slips through.
    const out = allocateLegacy({ cpu: '1', memory: '1Gi' }, [
      { name: 'a', resourceShare: { weight: 100 } },
      { name: 'b' },
      { name: 'c' },
    ]);
    const cpus = [...out.values()].map((v) => parseInt(v.cpu, 10));
    // All ~equal (within rounding), not 1 dominating.
    for (const c of cpus) expect(c).toBeGreaterThanOrEqual(330);
  });

  it('input formats: millicores, cores, Mi, Gi all accepted', () => {
    const fromCores = allocateLegacy({ cpu: '1', memory: '1Gi' }, [{ name: 'a' }]);
    const fromMilli = allocateLegacy({ cpu: '1000m', memory: '1024Mi' }, [{ name: 'a' }]);
    expect(fromCores.get('a')).toEqual(fromMilli.get('a'));
  });

  it('output is always normalised millicores + Mi regardless of input units', () => {
    const out = allocateLegacy({ cpu: '2', memory: '4Gi' }, [{ name: 'a' }]);
    expect(out.get('a')).toEqual({ cpu: '2000m', memory: '4096Mi' });
  });
});

describe('allocateResources on CPU shares (ADR-062)', () => {
  const tiered = { cpuScheduling: 'tiered' } as const;
  // The shape that was refused on a lab cluster: a wiki-js-like app + database
  // whose reservation-era floors (150m together) exceed the Highest tier (100m).
  const appWithDatabase: AllocatorComponentInput[] = [
    { name: 'app', resourceShare: { weight: 2, minCpu: '50m', minMemory: '256Mi' } },
    { name: 'db', resourceShare: { weight: 1, minCpu: '100m', minMemory: '256Mi' } },
  ];

  it('scales floors that exceed the tier value instead of refusing the deployment', () => {
    const out = allocateResources({ cpu: '100m', memory: '1Gi' }, appWithDatabase, tiered);
    // Floors 50:100 scaled to 33:66, the 1m left over to the heavier weight.
    expect(out.get('app')?.cpu).toBe('34m');
    expect(out.get('db')?.cpu).toBe('66m');
  });

  it('still refuses the same deployment on the reservation model, naming only the CPU', () => {
    try {
      allocateResources({ cpu: '100m', memory: '1Gi' }, appWithDatabase, { cpuScheduling: 'legacy' });
      expect.unreachable('the reservation model must refuse 100m against 150m of floors');
    } catch (e) {
      const err = e as InsufficientResourceBudgetError;
      expect(err).toBeInstanceOf(InsufficientResourceBudgetError);
      expect(err.shortOn).toBe('cpu');
      expect(err.message).toMatch(/Raise the deployment's CPU\./);
    }
  });

  it('gives every container at least 1m on the Normal tier (5m), even past the tier value', () => {
    const five = allocateResources({ cpu: '5m', memory: '1Gi' },
      ['a', 'b', 'c', 'd', 'e'].map((name) => ({ name })), tiered);
    expect([...five.values()].map((r) => r.cpu)).toEqual(['1m', '1m', '1m', '1m', '1m']);

    const six = allocateResources({ cpu: '5m', memory: '1Gi' },
      ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name })), tiered);
    expect([...six.values()].every((r) => r.cpu === '1m')).toBe(true);
  });

  it('keeps 1m per container when one floor dwarfs the others (overshoot stays a few millicores)', () => {
    const out = allocateResources({ cpu: '5m', memory: '1Gi' }, [
      { name: 'big', resourceShare: { weight: 1, minCpu: '1000m' } },
      { name: 'a', resourceShare: { weight: 1, minCpu: '1m' } },
      { name: 'b', resourceShare: { weight: 1, minCpu: '1m' } },
      { name: 'c', resourceShare: { weight: 1, minCpu: '1m' } },
    ], tiered);
    expect([...out.values()].map((r) => r.cpu)).toEqual(['4m', '1m', '1m', '1m']);
  });

  it('refuses to guess the CPU model', () => {
    expect(() => allocateResources({ cpu: '1', memory: '1Gi' }, [{ name: 'a' }, { name: 'b' }],
      {} as never)).toThrow(/cpuScheduling must be 'legacy' or 'tiered'/);
  });

  it('leaves floors that fit alone, so the split matches the reservation model', () => {
    const comps: AllocatorComponentInput[] = [
      { name: 'a', resourceShare: { weight: 3 } },
      { name: 'b', resourceShare: { weight: 1 } },
    ];
    const total = { cpu: '100m', memory: '1Gi' };
    expect(allocateResources(total, comps, tiered)).toEqual(
      allocateResources(total, comps, { cpuScheduling: 'legacy' }),
    );
  });

  it('keeps memory floors absolute and says only memory is short', () => {
    try {
      allocateResources({ cpu: '100m', memory: '384Mi' }, appWithDatabase, tiered);
      expect.unreachable('512Mi of memory floors cannot fit 384Mi');
    } catch (e) {
      const err = e as InsufficientResourceBudgetError;
      expect(err).toBeInstanceOf(InsufficientResourceBudgetError);
      expect(err.shortOn).toBe('memory');
      expect(err.message).toMatch(/Raise the deployment's memory\./);
      expect(err.message).not.toMatch(/CPU\./);
    }
  });
});
