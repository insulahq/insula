/**
 * Auto-repin tick.
 *
 * Separate from the 5-minute node-health reconciler on purpose: that cadence
 * is tuned for expensive signals (CSI drivers, eviction windows, kubelet disk
 * stats), and during the drill it meant a dead node went unnoticed
 * for 4m20s. Recovering a stranded HA-tier tenant should not wait on that.
 * The deliberate wait is another matter: a tenant moves only once its node
 * has been NotReady for AUTO_REPIN_MIN_DOWN_MS (auto-repin.ts). The 60 s tick
 * measures that wait; it no longer decides when the move happens.
 *
 * Idempotent by construction — candidates are recomputed from live cluster
 * state every tick and a tenant that is no longer pinned to a dead node
 * simply stops being a candidate, so a missed or failed tick self-heals.
 */
import type { Database } from '../../db/index.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { safeTick } from '../../shared/safe-tick.js';
import { withSchedulerLease } from '../../shared/scheduler-lease.js';
import { collectFacts } from './collect.js';
import {
  AUTO_REPIN_MIN_DOWN_MS,
  applyAutoRepin,
  autoRepinDisabled,
  autoRepinMinDownMs,
  describeHeldRepins,
  parseMinDownSeconds,
  selectAutoRepinCandidates,
} from './auto-repin.js';

/** 60s: fast enough to matter, slow enough not to add load during an outage. */
export const AUTO_REPIN_TICK_MS = 60_000;
/** Past startup migrations, matching the other reconcilers. */
const INITIAL_DELAY_MS = 90_000;

export interface AutoRepinDeps {
  readonly db: Database;
  readonly k8s: K8sClients;
  readonly tickMs?: number;
  readonly logger?: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void };
}

export async function runAutoRepinTick(deps: AutoRepinDeps): Promise<void> {
  const log = deps.logger ?? console;
  if (autoRepinDisabled()) return;

  const facts = await collectFacts(deps.db, deps.k8s);
  // A partial cluster read must not drive placement changes: acting on an
  // incomplete replica list could unpin a tenant whose surviving replica we
  // simply failed to see.
  if (facts.readError) {
    log.warn('[auto-repin] skipping tick — incomplete cluster read:', facts.readError);
    return;
  }

  const minDownMs = autoRepinMinDownMs();
  const selection = selectAutoRepinCandidates(facts, { now: new Date(), minDownMs });
  for (const { level, line } of describeHeldRepins(selection, minDownMs)) log[level](line);
  const { due } = selection;
  if (due.length === 0) return;

  log.info(`[auto-repin] ${due.length} HA-tier tenant(s) stranded on an offline node`);
  const result = await applyAutoRepin(deps.db, deps.k8s, due, log);
  if (result.failed.length > 0) {
    log.warn(`[auto-repin] ${result.failed.length} re-pin(s) failed; will retry next tick`, result.failed);
  }
}

export function startAutoRepinScheduler(deps: AutoRepinDeps): () => void {
  const tickMs = deps.tickMs ?? AUTO_REPIN_TICK_MS;
  const override = process.env.AUTO_REPIN_MIN_DOWN_SECONDS;
  if (override !== undefined && parseMinDownSeconds(override) === null) {
    (deps.logger ?? console).warn(
      `[auto-repin] AUTO_REPIN_MIN_DOWN_SECONDS=${JSON.stringify(override)} is not whole seconds in 0-3600; `
      + `waiting the default ${AUTO_REPIN_MIN_DOWN_MS / 1000} s`,
    );
  }
  let timer: NodeJS.Timeout | null = null;
  // One replica decides re-pins (lease) — two acting on the same stranded
  // tenant at once could only race each other.
  const leasedTick = (): void => void safeTick('tenant-auto-repin', async () => {
    await withSchedulerLease(deps.db, 'tenant-auto-repin', tickMs * 1.5, () => runAutoRepinTick(deps));
  });
  const initial = setTimeout(() => {
    leasedTick();
    timer = setInterval(leasedTick, tickMs);
  }, INITIAL_DELAY_MS);

  return () => {
    clearTimeout(initial);
    if (timer) clearInterval(timer);
  };
}
