/**
 * Before a restore imports into a standalone database instance, wait until
 * the instance's tenant administrator logs in to the pod that runs now. The
 * import runs as that account (databases-by-id.ts: never as root).
 *
 * A new instance gets the account from the database-admin set-up
 * (deployments/db-admin-reconciler.ts) once it runs. A re-created one (a
 * recovery that redeployed it) can carry the platform's record of an account
 * that its new, empty data directory does not hold yet. In both cases the
 * restore used to refuse until the next ten-minute pass; it now starts the
 * set-up and waits for it.
 *
 * The set-up may restart the instance once (MongoDB: root's password is
 * replaced first, and the pod is redeployed to carry it). So the pod is
 * looked up again on every round, and nothing is imported until the account
 * answers in the pod found: that restart happens before the import, never
 * under it.
 */

/** The longest a restore waits for one instance's administrator account. */
export const TENANT_ADMIN_WAIT_MS = 10 * 60 * 1000;
/** How often it looks again meanwhile. */
export const TENANT_ADMIN_POLL_MS = 10 * 1000;

export interface TenantAdminLogin {
  readonly username: string;
  readonly password: string;
}

export type TenantAdminWait =
  /** The account logs in to the running pod: import as it. */
  | { readonly kind: 'ready'; readonly account: TenantAdminLogin }
  /** No pod runs and none is starting (the instance is stopped), or the pod cannot be looked up: `detail` says which. */
  | { readonly kind: 'no-pod'; readonly detail: string }
  /** Waited the whole time; `detail` says for what. */
  | { readonly kind: 'not-ready'; readonly detail: string };

export interface TenantAdminWaitDeps<Ctx> {
  /** The stored account once the set-up has finished at least once (ready_at); null before. */
  readonly loadReadyAccount: () => Promise<TenantAdminLogin | null>;
  /** The running pod's context. Throws an error with code POD_NOT_FOUND when no pod runs. */
  readonly buildCtx: () => Promise<Ctx>;
  readonly logsIn: (ctx: Ctx, account: TenantAdminLogin) => Promise<boolean>;
  /** The instance is meant to run, so a missing pod is still starting (databases-by-id.ts isMeantToRun). */
  readonly meantToRun: () => Promise<boolean>;
  /** Run the database-admin set-up for this instance now. Must not throw. */
  readonly startSetUp: () => Promise<void>;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Called once, when the first look finds the account not ready. */
  readonly onWaiting?: (why: string) => Promise<void>;
}

export interface TenantAdminWaitOptions {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
}

/** A check that cannot run (the pod went away under it) is a no, looked at again next round. */
async function loginWorks<Ctx>(deps: TenantAdminWaitDeps<Ctx>, ctx: Ctx, account: TenantAdminLogin): Promise<boolean> {
  try {
    return await deps.logsIn(ctx, account);
  } catch {
    return false;
  }
}

function isPodNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'POD_NOT_FOUND';
}

export async function awaitTenantAdmin<Ctx>(
  deps: TenantAdminWaitDeps<Ctx>,
  opts: TenantAdminWaitOptions = {},
): Promise<TenantAdminWait> {
  const deadline = deps.now() + (opts.timeoutMs ?? TENANT_ADMIN_WAIT_MS);
  let waiting = false;
  for (;;) {
    let why: string;
    let ctx: Ctx | undefined;
    try {
      ctx = await deps.buildCtx();
    } catch (err) {
      // Anything else (an unreadable configuration, the API down) is the
      // caller's to report, as it was before this wait.
      if (!isPodNotFound(err)) return { kind: 'no-pod', detail: err instanceof Error ? err.message : String(err) };
      if (!(await deps.meantToRun())) return { kind: 'no-pod', detail: 'the instance is not running' };
    }
    if (ctx === undefined) {
      why = 'its pod is not running yet';
    } else {
      const account = await deps.loadReadyAccount();
      if (account && (await loginWorks(deps, ctx, account))) return { kind: 'ready', account };
      why = account
        ? 'its administrator account does not log in to the running pod yet'
        : 'its administrator account is still being set up';
      await deps.startSetUp();
    }
    if (deps.now() >= deadline) return { kind: 'not-ready', detail: why };
    if (!waiting) {
      waiting = true;
      await deps.onWaiting?.(why);
    }
    await deps.sleep(opts.pollMs ?? TENANT_ADMIN_POLL_MS);
  }
}
