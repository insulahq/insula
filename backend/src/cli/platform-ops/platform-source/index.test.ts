import { describe, it, expect } from 'vitest';
import { parsePlatformSourceArgs, platformSourceCommand } from './index.js';
import type { Deps } from '../deps.js';

describe('parsePlatformSourceArgs', () => {
  it('defaults to the k3s admin kubeconfig, the host key and 600 s', () => {
    expect(parsePlatformSourceArgs(['use-oci'], {})).toEqual({
      sub: 'use-oci', kubeconfig: '/etc/rancher/k3s/k3s.yaml', keyPath: '/etc/platform/cosign.pub', registryCaPath: null, timeoutS: 600,
    });
    expect(parsePlatformSourceArgs(['status'], { KUBECONFIG: '/k', PLATFORM_OPS_COSIGN_PUB: '/p' })).toMatchObject({ kubeconfig: '/k', keyPath: '/p' });
  });

  it('takes its options', () => {
    expect(parsePlatformSourceArgs(['use-oci', '--registry-ca', '/ca.pem', '--timeout', '240', '--kubeconfig', '/k'], {}))
      .toMatchObject({ registryCaPath: '/ca.pem', timeoutS: 240, kubeconfig: '/k' });
  });

  it.each([
    [['mirror'], /unknown platform-source command/],
    [[], /unknown platform-source command/],
    [['use-oci', '--timeout', '5'], /--timeout takes/],
    [['use-oci', '--timeout'], /needs a value/],
    [['use-git', '--registry-ca', '/ca.pem'], /--registry-ca is for use-oci/],
    [['status', '--force', 'x'], /unknown option/],
  ])('refuses %j', (argv, why) => {
    const r = parsePlatformSourceArgs(argv, {});
    expect('error' in r && r.error).toMatch(why);
  });
});

describe('platformSourceCommand', () => {
  const capture = () => {
    const out: string[] = [];
    const deps = { out: (s: string) => out.push(s), err: (s: string) => out.push(s), env: {} } as unknown as Deps;
    return { out, deps };
  };

  it('prints help, exiting 2 when given nothing', async () => {
    const { out, deps } = capture();
    expect(await platformSourceCommand([], deps)).toBe(2);
    expect(out.join('\n')).toMatch(/Usage: insula platform-source/);
    expect(await platformSourceCommand(['--help'], capture().deps)).toBe(0);
  });

  it('refuses to run without the kubeconfig, before touching the cluster', async () => {
    const { out, deps } = capture();
    const runtime = async () => { throw new Error('must not build a runtime'); };
    expect(await platformSourceCommand(['use-oci', '--kubeconfig', '/nonexistent/k3s.yaml'], deps, runtime)).toBe(1);
    expect(out.join('\n')).toMatch(/not found — run this on a server/);
  });
});
