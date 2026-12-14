import { describe, expect, it, vi } from 'vitest';
import { awaitTenantAdmin, type TenantAdminLogin, type TenantAdminWaitDeps } from './await-tenant-admin.js';

const ACCOUNT: TenantAdminLogin = { username: 'tenant_admin', password: 'pw' };

function podNotFound(): Error {
  return Object.assign(new Error('No running pod found for this deployment'), { code: 'POD_NOT_FOUND' });
}

/** A clock that moves only when the wait sleeps. */
function harness(over: Partial<TenantAdminWaitDeps<string>> = {}) {
  let t = 0;
  const deps: TenantAdminWaitDeps<string> = {
    loadReadyAccount: vi.fn(async () => ACCOUNT),
    buildCtx: vi.fn(async () => 'pod-a'),
    logsIn: vi.fn(async () => true),
    meantToRun: vi.fn(async () => true),
    startSetUp: vi.fn(async () => undefined),
    sleep: vi.fn(async (ms: number) => { t += ms; }),
    now: () => t,
    onWaiting: vi.fn(async () => undefined),
    ...over,
  };
  return deps;
}

describe('awaitTenantAdmin', () => {
  it('an account that logs in to the running pod is used at once, without starting a set-up', async () => {
    const deps = harness();
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'ready', account: ACCOUNT });
    expect(deps.startSetUp).not.toHaveBeenCalled();
    expect(deps.sleep).not.toHaveBeenCalled();
    expect(deps.onWaiting).not.toHaveBeenCalled();
  });

  it('a new instance: starts the set-up and waits for it, instead of refusing', async () => {
    const ready = vi.fn<() => Promise<TenantAdminLogin | null>>()
      .mockResolvedValueOnce(null).mockResolvedValueOnce(null).mockResolvedValue(ACCOUNT);
    const deps = harness({ loadReadyAccount: ready });
    expect(await awaitTenantAdmin(deps, { pollMs: 1000 })).toEqual({ kind: 'ready', account: ACCOUNT });
    expect(deps.startSetUp).toHaveBeenCalledTimes(2);
    expect(deps.onWaiting).toHaveBeenCalledTimes(1);
    expect(deps.onWaiting).toHaveBeenCalledWith('its administrator account is still being set up');
  });

  it('the set-up restarts the pod: the account is proven in the NEW pod, looked up again each round', async () => {
    const pods = ['pod-a', 'pod-b', 'pod-b'];
    const buildCtx = vi.fn(async () => pods.shift() ?? 'pod-b');
    // Ready is stamped only after the second pass, in the new pod.
    const ready = vi.fn<() => Promise<TenantAdminLogin | null>>().mockResolvedValueOnce(null).mockResolvedValue(ACCOUNT);
    const logsIn = vi.fn(async (ctx: string) => ctx === 'pod-b');
    const deps = harness({ buildCtx, loadReadyAccount: ready, logsIn });
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'ready', account: ACCOUNT });
    expect(logsIn).toHaveBeenLastCalledWith('pod-b', ACCOUNT);
    expect(buildCtx).toHaveBeenCalledTimes(2);
  });

  it('a recovered instance: the stored account does not log in to the new, empty pod yet — waits for the set-up to create it', async () => {
    const logsIn = vi.fn<(ctx: string, a: TenantAdminLogin) => Promise<boolean>>()
      .mockResolvedValueOnce(false).mockResolvedValue(true);
    const deps = harness({ logsIn });
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'ready', account: ACCOUNT });
    expect(deps.startSetUp).toHaveBeenCalledTimes(1);
    expect(deps.onWaiting).toHaveBeenCalledWith('its administrator account does not log in to the running pod yet');
  });

  it('a pod still starting (just redeployed) is waited for', async () => {
    const buildCtx = vi.fn<() => Promise<string>>().mockRejectedValueOnce(podNotFound()).mockResolvedValue('pod-a');
    const deps = harness({ buildCtx });
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'ready', account: ACCOUNT });
    expect(deps.onWaiting).toHaveBeenCalledWith('its pod is not running yet');
    // No set-up while there is no pod to set up.
    expect(deps.startSetUp).not.toHaveBeenCalled();
  });

  it('a stopped instance is not waited for: no-pod, as before', async () => {
    const deps = harness({ buildCtx: vi.fn(async () => { throw podNotFound(); }), meantToRun: vi.fn(async () => false) });
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'no-pod', detail: 'the instance is not running' });
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('any other error looking up the pod is left to the caller (no-pod), not waited out', async () => {
    const deps = harness({ buildCtx: vi.fn(async () => { throw new Error('catalog entry has no database component'); }) });
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'no-pod', detail: 'catalog entry has no database component' });
    expect(deps.meantToRun).not.toHaveBeenCalled();
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('a login check that cannot run (the pod went away under it) is looked at again, not a failed restore', async () => {
    const logsIn = vi.fn<(ctx: string, a: TenantAdminLogin) => Promise<boolean>>()
      .mockRejectedValueOnce(new Error('pod mydb-0 not found')).mockResolvedValue(true);
    const deps = harness({ logsIn });
    expect(await awaitTenantAdmin(deps)).toEqual({ kind: 'ready', account: ACCOUNT });
    expect(logsIn).toHaveBeenCalledTimes(2);
  });

  it('gives up on a pod that never starts, saying so', async () => {
    const deps = harness({ buildCtx: vi.fn(async () => { throw podNotFound(); }) });
    expect(await awaitTenantAdmin(deps, { timeoutMs: 20_000, pollMs: 10_000 }))
      .toEqual({ kind: 'not-ready', detail: 'its pod is not running yet' });
    expect(deps.startSetUp).not.toHaveBeenCalled();
  });

  it('gives up after the time limit, saying what it waited for', async () => {
    const deps = harness({ loadReadyAccount: vi.fn(async () => null) });
    expect(await awaitTenantAdmin(deps, { timeoutMs: 30_000, pollMs: 10_000 }))
      .toEqual({ kind: 'not-ready', detail: 'its administrator account is still being set up' });
    // Looked at t=0, 10, 20 and 30 s; the set-up was started on each look.
    expect(deps.startSetUp).toHaveBeenCalledTimes(4);
    expect(deps.sleep).toHaveBeenCalledTimes(3);
  });
});
