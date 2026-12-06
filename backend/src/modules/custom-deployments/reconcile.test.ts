import { describe, it, expect, vi } from 'vitest';
import { CREATE_REFUSAL_CONFIRM_MS, readFirstPodObservation, readReplicaCreateRefusal, refusalConfirmed } from './reconcile.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';

/**
 * Regression tests for the crash-loop detection that used to leave a failing
 * container stuck showing "Starting…" forever: the reconcile takes ONE snapshot
 * and a crash-looping container alternates between `terminated` (just exited)
 * and `waiting=CrashLoopBackOff`. Relying on the instantaneous reason missed the
 * crash whenever it sampled the `terminated` half. Detection is now driven by
 * restartCount so it no longer depends on timing. Reproduced live on DEV
 * (a container exiting 1 sat at status 'pending' across reconciles).
 */

function k8sWithPods(pods: unknown[]): K8sClients {
  return {
    core: {
      listNamespacedPod: async () => ({ items: pods }),
    },
  } as unknown as K8sClients;
}

const container = (over: Record<string, unknown> = {}) => ({
  name: 'app',
  ready: false,
  restartCount: 0,
  state: {},
  ...over,
});

const pod = (cs: Record<string, unknown>, nodeName = 'node-a') => ({
  spec: { nodeName },
  status: { containerStatuses: [cs] },
});

describe('readFirstPodObservation crash-loop detection', () => {
  it('flags a crash-loop sampled in the TERMINATED state (the bug)', async () => {
    // Exactly the case the old code missed: caught mid-crash, not in backoff.
    const k8s = k8sWithPods([pod(container({
      ready: false,
      restartCount: 5,
      state: { terminated: { reason: 'Error', exitCode: 1 } },
    }))]);
    const obs = await readFirstPodObservation(k8s, 'ns', 'app');
    expect(obs.failureReason).toBeTruthy();
    expect(obs.failureReason).toContain('CrashLoopBackOff');
    expect(obs.failureReason).toContain('exit 1');
    expect(obs.failureReason).toContain('5 restarts');
    expect(obs.pendingReason).toBeNull();
  });

  it('flags a crash-loop sampled in the WAITING=CrashLoopBackOff state', async () => {
    const k8s = k8sWithPods([pod(container({
      ready: false,
      restartCount: 3,
      state: { waiting: { reason: 'CrashLoopBackOff', message: 'back-off 40s' } },
    }))]);
    const obs = await readFirstPodObservation(k8s, 'ns', 'app');
    expect(obs.failureReason).toContain('CrashLoopBackOff');
  });

  it('flags ImagePullBackOff / ErrImagePull as failure', async () => {
    for (const reason of ['ImagePullBackOff', 'ErrImagePull']) {
      const k8s = k8sWithPods([pod(container({ state: { waiting: { reason } } }))]);
      const obs = await readFirstPodObservation(k8s, 'ns', 'app');
      expect(obs.failureReason).toContain(reason);
    }
  });

  it('flags OOMKilled from lastState even when currently waiting', async () => {
    const k8s = k8sWithPods([pod(container({
      restartCount: 2,
      state: { waiting: { reason: 'CrashLoopBackOff' } },
      lastState: { terminated: { reason: 'OOMKilled', exitCode: 137 } },
    }))]);
    const obs = await readFirstPodObservation(k8s, 'ns', 'app');
    // OOM takes precedence over the generic backoff message.
    expect(obs.failureReason).toContain('OOMKilled');
  });

  it('does NOT flag a container still legitimately starting (ContainerCreating, 0 restarts)', async () => {
    const k8s = k8sWithPods([pod(container({
      ready: false,
      restartCount: 0,
      state: { waiting: { reason: 'ContainerCreating' } },
    }))]);
    const obs = await readFirstPodObservation(k8s, 'ns', 'app');
    expect(obs.failureReason).toBeNull();
    expect(obs.pendingReason).toContain('ContainerCreating');
  });

  it('does NOT flag a container that restarted once during startup (below threshold)', async () => {
    const k8s = k8sWithPods([pod(container({
      ready: false,
      restartCount: 1,
      state: { terminated: { reason: 'Error', exitCode: 1 } },
    }))]);
    const obs = await readFirstPodObservation(k8s, 'ns', 'app');
    expect(obs.failureReason).toBeNull();
  });

  it('captures the scheduled node', async () => {
    const k8s = k8sWithPods([pod(container({ ready: true }), 'worker-2')]);
    const obs = await readFirstPodObservation(k8s, 'ns', 'app');
    expect(obs.node).toBe('worker-2');
  });
});

/**
 * Admission refusals are invisible to every pod-derived diagnostic, because no
 * Pod is ever created. Kubernetes records the reason on the ReplicaSet.
 *
 * Production: a custom container was started whose spec asked for
 * the tenant's whole CPU allowance while a sibling deployment held part of it.
 * The ReplicaSet emitted FailedCreate every few seconds; the panel showed
 * status `pending` with an empty status_message and an empty last_error — no
 * error, no timeout, no feedback of any kind, for as long as the operator
 * cared to wait (the only escalation was a 60-minute "no progress" timeout).
 */
function k8sWithReplicaSets(items: unknown[], events: unknown[] = []): K8sClients {
  return {
    apps: { listNamespacedReplicaSet: async () => ({ items }) },
    core: { listNamespacedEvent: async () => ({ items: events }) },
  } as unknown as K8sClients;
}

const QUOTA_MSG =
  'pods "sitewright-7f75ffbd58-4dfd4" is forbidden: exceeded quota: tenant-x-quota, '
  + 'requested: requests.cpu=4, used: requests.cpu=250m, limited: requests.cpu=4';

const readReplicaCreateFailure = async (k8s: K8sClients, ns: string, name: string, nowMs?: number): Promise<string | null> =>
  (await readReplicaCreateRefusal(k8s, ns, name, nowMs))?.message ?? null;

describe('readReplicaCreateRefusal — admission refusals with no Pod to inspect', () => {
  it('surfaces a quota refusal from the ReplicaFailure condition', async () => {
    const k8s = k8sWithReplicaSets([{
      metadata: { name: 'sitewright-7f75ffbd58' },
      spec: { replicas: 1 },
      status: { conditions: [{ type: 'ReplicaFailure', status: 'True', message: QUOTA_MSG }] },
    }]);
    const msg = await readReplicaCreateFailure(k8s, 'ns', 'sitewright');
    expect(msg).toBeTruthy();
    // Reformatted for operators, not the raw kubelet string.
    expect(msg).not.toBe(QUOTA_MSG);
    expect(msg).toMatch(/CPU request/i);
  });

  it('ignores scaled-down historical ReplicaSets, which keep stale conditions forever', async () => {
    const k8s = k8sWithReplicaSets([{
      metadata: { name: 'sitewright-oldrs' },
      spec: { replicas: 0 },
      status: { conditions: [{ type: 'ReplicaFailure', status: 'True', message: QUOTA_MSG }] },
    }]);
    expect(await readReplicaCreateFailure(k8s, 'ns', 'sitewright')).toBeNull();
  });

  it('ignores a ReplicaFailure that is no longer True', async () => {
    const k8s = k8sWithReplicaSets([{
      metadata: { name: 'sitewright-abc' },
      spec: { replicas: 1 },
      status: { conditions: [{ type: 'ReplicaFailure', status: 'False', message: QUOTA_MSG }] },
    }]);
    expect(await readReplicaCreateFailure(k8s, 'ns', 'sitewright')).toBeNull();
  });

  it('does not match a different deployment sharing a name prefix', async () => {
    // `sitewright-staging-<hash>` must not be read as `sitewright`'s ReplicaSet.
    const k8s = k8sWithReplicaSets([{
      metadata: { name: 'sitewright-staging-7f75ffbd58' },
      spec: { replicas: 1 },
      status: { conditions: [{ type: 'ReplicaFailure', status: 'True', message: QUOTA_MSG }] },
    }]);
    const msg = await readReplicaCreateFailure(k8s, 'ns', 'sitewright-staging');
    expect(msg).toBeTruthy();
    expect(await readReplicaCreateFailure(k8s, 'ns', 'other')).toBeNull();
  });

  it('falls back to the FailedCreate event when no condition is present', async () => {
    const k8s = k8sWithReplicaSets(
      [{ metadata: { name: 'sitewright-abc' }, spec: { replicas: 1 }, status: {} }],
      [{ reason: 'FailedCreate', involvedObject: { kind: 'ReplicaSet', name: 'sitewright-abc' }, message: QUOTA_MSG }],
    );
    expect(await readReplicaCreateFailure(k8s, 'ns', 'sitewright')).toMatch(/CPU request/i);
  });

  it('passes a non-quota refusal through verbatim', async () => {
    const psa = 'pods "x-1" is forbidden: violates PodSecurity "restricted:latest"';
    const k8s = k8sWithReplicaSets([{
      metadata: { name: 'x-1' }, spec: { replicas: 1 },
      status: { conditions: [{ type: 'ReplicaFailure', status: 'True', message: psa }] },
    }]);
    expect(await readReplicaCreateFailure(k8s, 'ns', 'x')).toBe(psa);
  });

  it('returns null rather than throwing when the cluster reads fail', async () => {
    const k8s = {
      apps: { listNamespacedReplicaSet: async () => { throw new Error('boom'); } },
      core: { listNamespacedEvent: async () => { throw new Error('boom'); } },
    } as unknown as K8sClients;
    expect(await readReplicaCreateFailure(k8s, 'ns', 'x')).toBeNull();
  });
});

/**
 * Custom deployments (ADR-036) take this reconcile path, so they were exposed
 * to the same node-reboot false positive that hit catalog workloads on
 * production: a dead pod OBJECT left behind by a graceful node
 * shutdown keeps `exitCode: 137` in its container status, which
 * `isOomTermination()` infers as an OOM. The corpse is not the workload.
 */
describe('readFirstPodObservation ignores node-reboot debris', () => {
  const corpse = {
    metadata: { name: 'app-old' },
    spec: { nodeName: 'node-dead' },
    status: {
      phase: 'Failed',
      reason: 'Terminated',
      message: 'Pod was terminated in response to imminent node shutdown.',
      containerStatuses: [container({ ready: false, restartCount: 0, state: { terminated: { reason: 'Error', exitCode: 137 } } })],
    },
  };
  const healthy = {
    metadata: { name: 'app-live' },
    spec: { nodeName: 'node-live' },
    status: { phase: 'Running', containerStatuses: [container({ ready: true, state: { running: {} } })] },
  };

  it('does not report a reboot corpse as an OOM kill', async () => {
    const obs = await readFirstPodObservation(k8sWithPods([corpse, healthy]), 'ns', 'app');
    expect(obs.failureReason).toBeNull();
    expect(obs.pendingReason).toBeNull();
  });

  it('reports the LIVE pod’s node, not the dead one', async () => {
    const obs = await readFirstPodObservation(k8sWithPods([corpse, healthy]), 'ns', 'app');
    expect(obs.node).toBe('node-live');
  });

  it('still reports a genuine OOM on a live pod', async () => {
    const dying = {
      metadata: { name: 'app-live' },
      spec: { nodeName: 'node-live' },
      status: {
        phase: 'Running',
        containerStatuses: [container({ ready: false, restartCount: 2, state: { terminated: { reason: 'OOMKilled', exitCode: 137 } } })],
      },
    };
    const obs = await readFirstPodObservation(k8sWithPods([dying]), 'ns', 'app');
    expect(obs.failureReason).toContain('OOMKilled');
  });
});

/**
 * Production, a server outage: the auto-repin moved a tenant's pods to node-a while
 * the pods on the dead server still counted against its ResourceQuota. Four
 * containers were announced FAILED to the operator and the tenant, by email,
 * and were running again 15 s to 6 min later. A refusal must persist before it
 * is a failure.
 */
describe('a create refusal is a failure only once it persists', () => {
  const NOW = Date.parse('2026-01-05T16:47:12Z');
  const rsRefusedSince = (since: string | undefined) => k8sWithReplicaSets([{
    metadata: { name: 'collabora-5d9' },
    spec: { replicas: 1 },
    status: { conditions: [{ type: 'ReplicaFailure', status: 'True', message: QUOTA_MSG, lastTransitionTime: since }] },
  }]);

  it('reads when the refusal began from the condition', async () => {
    const r = await readReplicaCreateRefusal(rsRefusedSince('2026-01-05T16:47:00Z'), 'ns', 'collabora', NOW);
    expect(r?.sinceMs).toBe(Date.parse('2026-01-05T16:47:00Z'));
  });

  it('★ a refusal 12 s old is not confirmed (the quota still held the moved pods)', async () => {
    const r = await readReplicaCreateRefusal(rsRefusedSince('2026-01-05T16:47:00Z'), 'ns', 'collabora', NOW);
    expect(refusalConfirmed(r!, NOW)).toBe(false);
  });

  it('a refusal that lasted CREATE_REFUSAL_CONFIRM_MS is confirmed', () => {
    expect(refusalConfirmed({ message: 'x', sinceMs: NOW - CREATE_REFUSAL_CONFIRM_MS }, NOW)).toBe(true);
    expect(refusalConfirmed({ message: 'x', sinceMs: NOW - CREATE_REFUSAL_CONFIRM_MS + 1 }, NOW)).toBe(false);
  });

  it('an unknown start counts as confirmed — without a clock the monitor alerts', async () => {
    const r = await readReplicaCreateRefusal(rsRefusedSince(undefined), 'ns', 'collabora', NOW);
    expect(r?.sinceMs).toBeNull();
    expect(refusalConfirmed(r!, NOW)).toBe(true);
  });

  it('the event fallback starts at firstTimestamp and ignores an event no longer repeating', async () => {
    const ev = (first: string, last: string) => k8sWithReplicaSets(
      [{ metadata: { name: 'collabora-5d9' }, spec: { replicas: 1 }, status: {} }],
      [{ reason: 'FailedCreate', involvedObject: { kind: 'ReplicaSet', name: 'collabora-5d9' }, message: QUOTA_MSG, firstTimestamp: first, lastTimestamp: last }],
    );
    const live = await readReplicaCreateRefusal(ev('2026-01-05T16:40:00Z', '2026-01-05T16:47:05Z'), 'ns', 'collabora', NOW);
    expect(live?.sinceMs).toBe(Date.parse('2026-01-05T16:40:00Z'));
    expect(refusalConfirmed(live!, NOW)).toBe(true);
    // Last seen 40 minutes ago: the refusal stopped; the event is only lingering.
    expect(await readReplicaCreateRefusal(ev('2026-01-05T16:00:00Z', '2026-01-05T16:07:00Z'), 'ns', 'collabora', NOW)).toBeNull();
  });

  /**
   * Lab DEV drill: platform-api had no RBAC on ReplicaSets, so every read
   * 403'd into a silent catch and the event scan answered instead. Kubernetes
   * merges repeated refusals into ONE event that keeps the first one's
   * firstTimestamp — a quota refusal 11 s old, after one that had cleared 5
   * minutes earlier, was confirmed at once and the tenant was emailed. The
   * mocks above always let the ReplicaSet read succeed.
   */
  it('★ a ReplicaSet read that fails is reported, then judged by the event', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const forbidden = {
        apps: { listNamespacedReplicaSet: async () => { throw new Error('replicasets.apps is forbidden'); } },
        core: { listNamespacedEvent: async () => ({ items: [{
          reason: 'FailedCreate', involvedObject: { kind: 'ReplicaSet', name: 'collabora-5d9' },
          message: QUOTA_MSG, firstTimestamp: '2026-01-05T16:40:00Z', lastTimestamp: '2026-01-05T16:47:05Z',
        }] }) },
      } as unknown as K8sClients;
      const r = await readReplicaCreateRefusal(forbidden, 'tenant-x', 'collabora', NOW);
      expect(r?.sinceMs).toBe(Date.parse('2026-01-05T16:40:00Z'));
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/cannot read ReplicaSets in tenant-x \(replicasets\.apps is forbidden\)/));
    } finally {
      warn.mockRestore();
    }
  });
});

/**
 * The read above needs RBAC the mocks cannot see. Every other platform-api
 * permission is granted in k8s/base/rbac.yaml; this one was missing for as
 * long as the read existed.
 */
describe('platform-api may read the ReplicaSets it judges refusals by', () => {
  it('the platform-api ClusterRole grants get+list on apps/replicasets', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const { loadAll } = await import('js-yaml');
    type Rule = { apiGroups?: string[]; resources?: string[]; verbs?: string[] };
    type Doc = { kind?: string; metadata?: { name?: string }; rules?: Rule[] } | null;
    const path = fileURLToPath(new URL('../../../../k8s/base/rbac.yaml', import.meta.url));
    const role = (loadAll(readFileSync(path, 'utf8')) as Doc[])
      .find((d) => d?.kind === 'ClusterRole' && d.metadata?.name === 'platform-api');
    const verbs = new Set((role?.rules ?? [])
      .filter((r) => r.apiGroups?.includes('apps') && r.resources?.includes('replicasets'))
      .flatMap((r) => r.verbs ?? []));
    expect(verbs.has('list') || verbs.has('*')).toBe(true);
    expect(verbs.has('get') || verbs.has('*')).toBe(true);
  });
});
