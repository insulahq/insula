/**
 * Resource allocator for multi-component deployments.
 *
 * The user assigns a deployment a single `cpu_request` and `memory_request`
 * that represents the TOTAL budget for the whole stack. This module splits
 * the total across components by manifest-declared weights, honouring
 * per-component minimum floors.
 *
 * Job-type components and any component with a hard-pinned `resources`
 * block are NOT part of the shared budget — they keep their explicit
 * resources and the caller short-circuits the allocator for them.
 *
 * Outputs are always normalised: CPU in millicores ("250m"), memory in
 * mebibytes ("256Mi"). This makes summation in tests and quota-math
 * deterministic.
 *
 * ★ On CPU shares (ADR-062) a deployment's CPU is the tenant's tier value —
 * 5m, 30m or 100m — whatever the manifest recommends or the caller asks, and
 * the tenant cannot raise it. The manifests' `resourceShare.minCpu` floors
 * were written for the reservation model (50m, 100m …) and together exceed
 * every tier value, so enforcing them as absolute numbers refused every
 * multi-component application, with a "raise the CPU" the tenant has no way
 * to act on. On shares the floors are therefore relative: when they do not
 * fit they are scaled down together until they do, which keeps the split
 * between the components the manifest asked for. Memory floors are never
 * scaled: tenant pods run memory request == limit, so a memory floor is the
 * real amount a component needs to start.
 */

import type { CpuSchedulingMode } from '../cpu-migration/resolve.js';
import { parseResourceValue } from '../../shared/resource-parser.js';

export interface ResourceShare {
  readonly weight: number;
  readonly minCpu?: string;
  readonly minMemory?: string;
}

export interface AllocatorComponentInput {
  readonly name: string;
  readonly type?: 'deployment' | 'statefulset' | 'cronjob' | 'job';
  readonly resourceShare?: ResourceShare;
  /**
   * Hard-pinned per-component resources (one-shot install Jobs, etc.).
   * When set, the component is excluded from the shared budget and its
   * declared values are used verbatim by the caller.
   */
  readonly resources?: { readonly cpu?: string; readonly memory?: string };
}

export interface AllocationResult {
  readonly cpu: string;     // millicores, e.g. "250m"
  readonly memory: string;  // mebibytes,  e.g. "256Mi"
}

export interface AllocationOptions {
  /**
   * The tenant's CPU model. Required, with no default: on `tiered` the CPU
   * floors scale to fit the deployment's tier value instead of refusing it,
   * and a caller that forgot to say which model applies would silently get
   * the reservation rule back.
   */
  readonly cpuScheduling: CpuSchedulingMode;
  readonly defaultMinCpu?: string;
  readonly defaultMinMemory?: string;
}

/**
 * Per-component floor used when a catalog component declares no minimum
 * of its own.
 *
 * ★ CPU is COMPRESSIBLE and the platform sets no `limits.cpu` on tenant
 * pods, so a request is a scheduling reservation and a CFS share weight —
 * never a cap. Overshooting it costs nothing at runtime (the pod bursts
 * freely on an idle node) but it is subtracted from node allocatable at
 * *scheduling* time, whether or not the pod ever uses it.
 *
 * 50m was too coarse for that. Measured on a production cluster: sixteen
 * idle static sites each reserved 100m and used 0m, the node sat at 98% of
 * allocatable CPU requests against 17% actual use, and pods stopped fitting.
 * 10m lets
 * an operator right-size a genuinely idle workload; a busy one still bursts
 * to whatever the node has.
 *
 * MEMORY is deliberately NOT lowered alongside it. Tenant pods run
 * request == limit (Guaranteed QoS), so a memory request IS the ceiling —
 * lowering it takes real memory away and buys an OOM kill. Different
 * resource, different rule. Do not "align" these two for symmetry.
 */
export const DEFAULT_MIN_CPU = '10m';
const DEFAULT_MIN_MEMORY = '64Mi';

export interface PerComponentMinimum {
  readonly name: string;
  readonly cpu: string;
  readonly memory: string;
}

/** Which part of a deployment's budget is below its components' minimums. */
export type BudgetShortfall = 'cpu' | 'memory' | 'cpu_and_memory';

export function budgetShortfallAdvice(shortOn: BudgetShortfall): string {
  return shortOn === 'cpu' ? "Raise the deployment's CPU."
    : shortOn === 'memory' ? "Raise the deployment's memory."
      : "Raise the deployment's CPU and memory.";
}

export class InsufficientResourceBudgetError extends Error {
  readonly code = 'INSUFFICIENT_RESOURCE_BUDGET';
  constructor(
    public readonly required: { cpu: string; memory: string },
    public readonly assigned: { cpu: string; memory: string },
    public readonly perComponentMinimums: readonly PerComponentMinimum[],
    /** Names only what is short: on CPU shares that is never the CPU. */
    public readonly shortOn: BudgetShortfall,
  ) {
    super(
      `Assigned budget (cpu=${assigned.cpu}, memory=${assigned.memory}) is below ` +
      `the sum of component minimums (cpu=${required.cpu}, memory=${required.memory}). ` +
      budgetShortfallAdvice(shortOn),
    );
    this.name = 'InsufficientResourceBudgetError';
  }
}

export function allocateResources(
  total: { readonly cpu: string; readonly memory: string },
  components: readonly AllocatorComponentInput[],
  options: AllocationOptions,
): Map<string, AllocationResult> {
  // The type makes the model required, but tests and `as never` casts are not
  // typechecked: a missing model must fail loudly, not read as "legacy".
  if (options?.cpuScheduling !== 'legacy' && options?.cpuScheduling !== 'tiered') {
    throw new Error(`allocateResources: cpuScheduling must be 'legacy' or 'tiered', got ${String(options?.cpuScheduling)}`);
  }
  const defaultMinCpu = options.defaultMinCpu ?? DEFAULT_MIN_CPU;
  const defaultMinMemory = options.defaultMinMemory ?? DEFAULT_MIN_MEMORY;

  // Hard-pinned components (Jobs, or any component with explicit resources)
  // sit outside the budget. The caller renders their declared values
  // unchanged; the allocator's job is only to split the remaining budget
  // across "budget-bearing" components.
  const budgetComponents = components.filter(
    (c) => c.type !== 'job'
      && (!c.resources || (c.resources.cpu === undefined && c.resources.memory === undefined)),
  );

  const out = new Map<string, AllocationResult>();
  if (budgetComponents.length === 0) {
    return out;
  }

  // Single component takes the full budget regardless of any declared share.
  if (budgetComponents.length === 1) {
    out.set(budgetComponents[0].name, {
      cpu: formatCpuMilli(toCpuMilli(total.cpu)),
      memory: formatMemMi(toMemMi(total.memory)),
    });
    return out;
  }

  const totalCpuMilli = toCpuMilli(total.cpu);
  const totalMemMi = toMemMi(total.memory);

  // All-or-nothing weights: only honour declared shares when every
  // budget-bearing component declares one. Partial declarations are
  // ignored and the allocator falls back to even split — sync-time
  // validation rejects partial manifests anyway, this is defence-in-depth.
  const useShares = budgetComponents.every((c) => c.resourceShare !== undefined);

  type CompSpec = {
    readonly name: string;
    readonly weight: number;
    readonly minCpuMilli: number;
    readonly minMemMi: number;
  };

  const declared: CompSpec[] = budgetComponents.map((c) => ({
    name: c.name,
    weight: useShares ? (c.resourceShare?.weight ?? 1) : 1,
    minCpuMilli: toCpuMilli(c.resourceShare?.minCpu ?? defaultMinCpu),
    minMemMi: toMemMi(c.resourceShare?.minMemory ?? defaultMinMemory),
  }));
  const specs = options.cpuScheduling === 'tiered'
    ? cpuFloorsScaledToFit(declared, totalCpuMilli)
    : declared;

  const sumMinCpu = specs.reduce((acc, s) => acc + s.minCpuMilli, 0);
  const sumMinMem = specs.reduce((acc, s) => acc + s.minMemMi, 0);
  // On shares the CPU side cannot fall short: the floors were scaled to fit
  // above, and the 1m-per-container rest is admitted by the quota.
  const cpuShort = options.cpuScheduling !== 'tiered' && sumMinCpu > totalCpuMilli;
  const memShort = sumMinMem > totalMemMi;
  if (cpuShort || memShort) {
    throw new InsufficientResourceBudgetError(
      { cpu: formatCpuMilli(sumMinCpu), memory: formatMemMi(sumMinMem) },
      { cpu: formatCpuMilli(totalCpuMilli), memory: formatMemMi(totalMemMi) },
      specs.map((s) => ({
        name: s.name,
        cpu: formatCpuMilli(s.minCpuMilli),
        memory: formatMemMi(s.minMemMi),
      })),
      cpuShort && memShort ? 'cpu_and_memory' : cpuShort ? 'cpu' : 'memory',
    );
  }

  const totalWeight = specs.reduce((acc, s) => acc + s.weight, 0);

  // Minimum-first allocation: every component is guaranteed its minimum.
  // The remaining budget is then distributed by weight. This makes the
  // allocator stable under floor-enforcement (a tiny component being
  // floored up to its minimum doesn't overshoot the total).
  // Never negative: on shares the 1m-per-container floor can exceed a tier
  // value smaller than the component count (see cpuFloorsScaledToFit).
  const cpuRemaining = Math.max(0, totalCpuMilli - sumMinCpu);
  const memRemaining = totalMemMi - sumMinMem;

  const cpuAlloc = new Map<string, number>();
  const memAlloc = new Map<string, number>();
  let sumCpu = 0;
  let sumMem = 0;
  for (const s of specs) {
    const cpu = s.minCpuMilli + Math.floor((cpuRemaining * s.weight) / totalWeight);
    const mem = s.minMemMi + Math.floor((memRemaining * s.weight) / totalWeight);
    cpuAlloc.set(s.name, cpu);
    memAlloc.set(s.name, mem);
    sumCpu += cpu;
    sumMem += mem;
  }

  // Distribute the rounding remainder to the highest-weight component
  // (deterministic tiebreak by name). After minimum-first allocation the
  // remainder is always non-negative and ≤ component count.
  const cpuRemainder = Math.max(0, totalCpuMilli - sumCpu);
  const memRemainder = totalMemMi - sumMem;
  if (cpuRemainder > 0 || memRemainder > 0) {
    const target = specs.slice().sort(
      (a, b) => b.weight - a.weight || a.name.localeCompare(b.name),
    )[0];
    cpuAlloc.set(target.name, (cpuAlloc.get(target.name) ?? 0) + cpuRemainder);
    memAlloc.set(target.name, (memAlloc.get(target.name) ?? 0) + memRemainder);
  }

  for (const s of specs) {
    out.set(s.name, {
      cpu: formatCpuMilli(cpuAlloc.get(s.name) ?? 0),
      memory: formatMemMi(memAlloc.get(s.name) ?? 0),
    });
  }
  return out;
}

/**
 * On CPU shares: the components' CPU floors, scaled down together so they fit
 * the deployment's tier value. Floors that already fit are left as declared,
 * so the remainder is still split by weight exactly as before.
 *
 * Each container keeps at least 1m — the smallest request Kubernetes accepts.
 * When a floor scales below 1m (a tier value smaller than the number of
 * components, or one floor far larger than the others) the sum exceeds the
 * tier value by a few millicores; each container still asks for less than one
 * tier value, and the namespace quota carries one per container
 * (cpu-migration/apply.ts quotaTiers).
 */
function cpuFloorsScaledToFit<T extends { readonly minCpuMilli: number }>(
  specs: readonly T[],
  totalCpuMilli: number,
): T[] {
  const sum = specs.reduce((acc, s) => acc + s.minCpuMilli, 0);
  if (sum <= totalCpuMilli) return [...specs];
  return specs.map((s) => ({
    ...s,
    minCpuMilli: Math.max(1, Math.floor((s.minCpuMilli * totalCpuMilli) / sum)),
  }));
}

function toCpuMilli(value: string): number {
  return Math.round(parseResourceValue(value, 'cpu') * 1000);
}

function toMemMi(value: string): number {
  return Math.round(parseResourceValue(value, 'memory') * 1024);
}

function formatCpuMilli(milli: number): string {
  return `${milli}m`;
}

function formatMemMi(mi: number): string {
  return `${mi}Mi`;
}
