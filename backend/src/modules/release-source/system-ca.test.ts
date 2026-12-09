import { afterEach, describe, expect, it } from 'vitest';
import { resetSystemCertificateTrustForTests, trustSystemCertificates } from './system-ca.js';

afterEach(() => resetSystemCertificateTrustForTests());

function fakeTls(defaults: string[], system: string[]) {
  const set: string[][] = [];
  return {
    api: {
      getCACertificates: (type: string) => (type === 'system' ? system : defaults),
      setDefaultCACertificates: (certs: string[]) => { set.push(certs); },
    },
    set,
  };
}

describe('trustSystemCertificates', () => {
  it('adds the system certificates Node does not already trust', () => {
    const t = fakeTls(['A', 'B'], ['B', 'C']);
    expect(trustSystemCertificates(t.api)).toBe(1);
    expect(t.set).toEqual([['A', 'B', 'C']]);
  });

  it('applies once per process', () => {
    const t = fakeTls(['A'], ['C']);
    trustSystemCertificates(t.api);
    expect(trustSystemCertificates(t.api)).toBe(0);
    expect(t.set).toHaveLength(1);
  });

  it('does nothing on a Node without the API', () => {
    expect(trustSystemCertificates({})).toBe(0);
  });
});
