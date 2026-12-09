import { describe, expect, it } from 'vitest';
import type * as k8s from '@kubernetes/client-node';
import {
  ZITI_ENROLLMENT_SECRET,
  ZITI_IDENTITY_ANNOTATION,
  ZITI_IDENTITY_SUBPATH,
  ZITI_STABLE_MS,
  buildZitiEnrollmentSecret,
  buildZitiTunnelerDeployment,
  explainTunnelerLog,
  isKubeletLogPlaceholder,
  tunnelerStartState,
  zitiIdentityBasename,
} from './ziti-tunneler.js';

const PLACEMENT = { priorityClassName: 'platform-tenant-overhead' };

function deployment(basename = 'identity-0123456789abcdef') {
  return buildZitiTunnelerDeployment({
    namespace: 'tenant-a',
    basename,
    image: 'openziti/ziti-edge-tunnel:1.22.1',
    placement: PLACEMENT,
  });
}

describe('zitiIdentityBasename', () => {
  it('is stable for one token and differs for another', () => {
    expect(zitiIdentityBasename('jwt-one')).toBe(zitiIdentityBasename('jwt-one'));
    expect(zitiIdentityBasename('jwt-one')).not.toBe(zitiIdentityBasename('jwt-two'));
  });

  it('never carries the token itself', () => {
    const name = zitiIdentityBasename('eyJhbGciOiJSUzI1NiJ9.secret-part');
    expect(name).toMatch(/^identity-[0-9a-f]{16}$/);
    expect(name).not.toContain('secret');
  });
});

describe('buildZitiEnrollmentSecret', () => {
  it('stores the token under <basename>.jwt, in a Secret', () => {
    const s = buildZitiEnrollmentSecret('tenant-a', 'identity-abc', 'the-jwt');
    expect(s.kind).toBe('Secret');
    expect(s.metadata?.name).toBe(ZITI_ENROLLMENT_SECRET);
    expect(s.metadata?.namespace).toBe('tenant-a');
    expect(s.stringData).toEqual({ 'identity-abc.jwt': 'the-jwt' });
  });
});

describe('buildZitiTunnelerDeployment', () => {
  const spec = deployment().spec!.template.spec!;
  const container = spec.containers[0]!;

  it('runs run-host through the image entrypoint — there is no proxy subcommand', () => {
    expect(container.command).toBeUndefined();
    expect(container.args).toEqual(['run-host']);
    expect(JSON.stringify(container)).not.toContain('proxy');
  });

  it('names the identity the entrypoint enrolls and runs', () => {
    expect(container.env).toEqual(expect.arrayContaining([
      { name: 'ZITI_IDENTITY_BASENAME', value: 'identity-0123456789abcdef' },
      { name: 'ZITI_IDENTITY_DIR', value: '/ziti-edge-tunnel' },
    ]));
  });

  it('keeps the enrolled identity on the tenant volume, not in an emptyDir', () => {
    expect(spec.volumes).toEqual(expect.arrayContaining([
      { name: 'identity', persistentVolumeClaim: { claimName: 'tenant-a-storage' } },
    ]));
    expect(JSON.stringify(spec.volumes)).not.toContain('emptyDir');
    expect(container.volumeMounts).toEqual(expect.arrayContaining([
      { name: 'identity', mountPath: '/ziti-edge-tunnel', subPath: ZITI_IDENTITY_SUBPATH },
    ]));
  });

  it('mounts the token where the entrypoint looks for it, read-only, from the Secret', () => {
    expect(spec.volumes).toEqual(expect.arrayContaining([
      { name: 'enrollment-token', secret: { secretName: ZITI_ENROLLMENT_SECRET } },
    ]));
    expect(container.volumeMounts).toEqual(expect.arrayContaining([
      { name: 'enrollment-token', mountPath: '/var/run/secrets/netfoundry.io/enrollment-token', readOnly: true },
    ]));
    expect(JSON.stringify(spec.volumes)).not.toContain('configMap');
  });

  it('needs no network capability and opens no port', () => {
    expect(container.securityContext?.capabilities?.drop).toEqual(['ALL']);
    // Only what reading an identity file the tenant's ownership repair chowned takes.
    expect(container.securityContext?.capabilities?.add).toEqual(['DAC_OVERRIDE']);
    expect(container.securityContext?.allowPrivilegeEscalation).toBe(false);
    expect(container.ports).toBeUndefined();
  });

  it('never runs two pods on one identity', () => {
    expect(deployment().spec?.strategy).toEqual({ type: 'Recreate' });
    expect(deployment().spec?.replicas).toBe(1);
  });

  it('carries the platform placement', () => {
    expect(spec.priorityClassName).toBe('platform-tenant-overhead');
  });

  it('marks its pods with the identity they run', () => {
    expect(deployment().spec?.template.metadata?.annotations?.[ZITI_IDENTITY_ANNOTATION]).toBe('identity-0123456789abcdef');
  });

  it('rolls the pod when the token changes', () => {
    const a = deployment('identity-aaaaaaaaaaaaaaaa').spec!.template;
    const b = deployment('identity-bbbbbbbbbbbbbbbb').spec!.template;
    expect(a).not.toEqual(b);
  });
});

describe('tunnelerStartState', () => {
  const NOW = Date.parse('2030-01-01T00:00:00Z');
  const pod = (basename: string, status: k8s.V1ContainerStatus, extra: Partial<k8s.V1ObjectMeta> = {}): k8s.V1Pod => ({
    metadata: { name: `ziti-tunneler-${basename}`, annotations: { [ZITI_IDENTITY_ANNOTATION]: basename }, ...extra },
    status: { containerStatuses: [status] },
  });
  const status = (state: k8s.V1ContainerState, restartCount = 0): k8s.V1ContainerStatus =>
    ({ name: 'tunneler', image: 'x', imageID: 'x', ready: true, restartCount, state });
  const runningFor = (ms: number) => status({ running: { startedAt: new Date(NOW - ms) } });

  it('running once it has stayed up long enough to have enrolled', () => {
    expect(tunnelerStartState([pod('id-a', runningFor(ZITI_STABLE_MS))], 'id-a', NOW)).toEqual({ state: 'running' });
  });

  it('starting while it might still exit on a refused token', () => {
    expect(tunnelerStartState([pod('id-a', runningFor(2_000))], 'id-a', NOW)).toEqual({ state: 'starting' });
    expect(tunnelerStartState([], 'id-a', NOW)).toEqual({ state: 'starting' });
  });

  it('failed when it exited, restarted or cannot pull', () => {
    expect(tunnelerStartState([pod('id-a', status({ terminated: { exitCode: 1, reason: 'Error' } }))], 'id-a', NOW))
      .toEqual({ state: 'failed', pod: 'ziti-tunneler-id-a', reason: 'Error' });
    expect(tunnelerStartState([pod('id-a', status({ waiting: { reason: 'CrashLoopBackOff' } }, 3))], 'id-a', NOW))
      .toMatchObject({ state: 'failed', reason: 'CrashLoopBackOff' });
    expect(tunnelerStartState([pod('id-a', status({ waiting: { reason: 'ImagePullBackOff' } }))], 'id-a', NOW))
      .toMatchObject({ state: 'failed', reason: 'ImagePullBackOff' });
    expect(tunnelerStartState([pod('id-a', status({ running: { startedAt: new Date(NOW - 2_000) } }, 4))], 'id-a', NOW))
      .toMatchObject({ state: 'failed' });
  });

  it('a restart long ago is not a failure once it has stayed up since', () => {
    expect(tunnelerStartState([pod('id-a', status({ running: { startedAt: new Date(NOW - 3_600_000) } }, 1))], 'id-a', NOW))
      .toEqual({ state: 'running' });
  });

  it('judges only pods running this identity, and not ones on their way out', () => {
    const oldCrashing = pod('id-old', status({ waiting: { reason: 'CrashLoopBackOff' } }, 5));
    const leaving = pod('id-a', status({ terminated: { exitCode: 0, reason: 'Completed' } }), { deletionTimestamp: new Date(NOW) });
    expect(tunnelerStartState([oldCrashing, leaving, pod('id-a', runningFor(ZITI_STABLE_MS))], 'id-a', NOW))
      .toEqual({ state: 'running' });
  });
});

describe('reading why the tunneler stopped', () => {
  it('a kubelet placeholder is not a log', () => {
    expect(isKubeletLogPlaceholder('unable to retrieve container logs for containerd://9a66')).toBe(true);
    expect(isKubeletLogPlaceholder('previous terminated container "tunneler" in pod "z" not found')).toBe(true);
    expect(isKubeletLogPlaceholder('INFO: found identity file /ziti-edge-tunnel/identity-x.json')).toBe(false);
  });

  it('a spent token, as ziti-edge-tunnel 1.22.1 reports it against a v2 controller', () => {
    const log = [
      '(10)[        0.099]   ERROR ziti-sdk:ziti_ctrl.c:547 ctrl_body_cb() ctrl[https://ctrl.example.test:1280] API request[/enroll] failed code[INVALID_ENROLLMENT_TOKEN] message[The supplied token is not valid]',
      '(10)[        0.099]   ERROR ziti-edge-tunnel:ziti-edge-tunnel.c:2070 enroll_cb() enrollment failed: JWT not accepted by controller(-3)',
      'ERROR: failed to enroll with token from /var/run/secrets/netfoundry.io/enrollment-token/identity-x.jwt (1033B)',
    ].join('\n');
    expect(explainTunnelerLog(log)).toMatch(/refused the enrollment token.*new enrollment/);
  });

  it('an unreachable controller', () => {
    expect(explainTunnelerLog('ERROR ziti-sdk: ctrl[https://ctrl.example.test] request failed: connection refused'))
      .toBe('the controller could not be reached from the cluster');
  });

  it('anything else: the last error line, without the SDK prefix', () => {
    expect(explainTunnelerLog('INFO starting\n(16)[        0.2]   ERROR tunnel-sdk: something odd\nINFO bye\n'))
      .toBe('it said: ERROR tunnel-sdk: something odd');
    expect(explainTunnelerLog('')).toBe('it left no log');
  });
});
