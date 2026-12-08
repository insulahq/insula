import { describe, expect, it } from 'vitest';
import {
  hostReleaseSource,
  releaseSourceFromConfigMapData,
  releaseSourceToConfigMapData,
  resolveReleaseSource,
} from './resolve.js';

const MIRROR = { driver: 'http', base: 'https://releases.example.test/insula' } as const;

describe('resolveReleaseSource', () => {
  it('uses the saved setting first', () => {
    expect(resolveReleaseSource(JSON.stringify(MIRROR), { PLATFORM_RELEASES_REPO: 'fork/insula' }))
      .toEqual({ source: MIRROR, origin: 'setting', savedValueInvalid: false });
  });

  it('falls back to the fork override, then the default', () => {
    expect(resolveReleaseSource(null, { PLATFORM_RELEASES_REPO: 'fork/insula' }))
      .toEqual({ source: { driver: 'github', repo: 'fork/insula' }, origin: 'environment', savedValueInvalid: false });
    expect(resolveReleaseSource(null, {}))
      .toEqual({ source: { driver: 'github', repo: 'insulahq/insula' }, origin: 'default', savedValueInvalid: false });
  });

  it('ignores an unusable override rather than building a URL from it', () => {
    expect(resolveReleaseSource(null, { PLATFORM_RELEASES_REPO: 'a/b/../c' }).origin).toBe('default');
  });

  it.each(['{oops', '{"driver":"http","base":"http://insecure.example.test"}', '{"driver":"github","repo":"x"}'])(
    'reports a saved value it cannot use (%s) and falls back',
    (saved) => {
      expect(resolveReleaseSource(saved, {})).toEqual({
        source: { driver: 'github', repo: 'insulahq/insula' }, origin: 'default', savedValueInvalid: true,
      });
    },
  );

  it('treats an empty saved value as unset', () => {
    expect(resolveReleaseSource('', {}).savedValueInvalid).toBe(false);
  });
});

describe('ConfigMap form', () => {
  it('round-trips both drivers', () => {
    for (const s of [MIRROR, { driver: 'github', repo: 'insulahq/insula' } as const]) {
      expect(releaseSourceFromConfigMapData(releaseSourceToConfigMapData(s))).toEqual(s);
    }
  });

  it.each([
    undefined, {}, { driver: 'ftp' }, { driver: 'http' }, { driver: 'http', base: 'https://127.0.0.1/x' },
    { driver: 'github', repo: '' },
  ])('rejects %j', (data) => {
    expect(releaseSourceFromConfigMapData(data as Record<string, string> | undefined)).toBeNull();
  });
});

describe('hostReleaseSource', () => {
  const run = (read: Parameters<typeof hostReleaseSource>[0], env: NodeJS.ProcessEnv = {}) => {
    const warnings: string[] = [];
    const source = hostReleaseSource(read, env, (m) => warnings.push(m));
    return { source, warnings };
  };

  it('uses the ConfigMap', () => {
    expect(run({ found: true, data: { driver: 'http', base: MIRROR.base } })).toEqual({ source: MIRROR, warnings: [] });
  });

  it('stays quiet when the ConfigMap does not exist (a cluster from before R49)', () => {
    expect(run({ found: false, status: 404 })).toEqual({ source: { driver: 'github', repo: 'insulahq/insula' }, warnings: [] });
  });

  it('says so when the ConfigMap cannot be read, and falls back', () => {
    const r = run({ found: false, status: 403, error: 'forbidden' }, { PLATFORM_OPS_REPO: 'fork/insula' });
    expect(r.source).toEqual({ driver: 'github', repo: 'fork/insula' });
    expect(r.warnings[0]).toContain('could not read ConfigMap platform/platform-release-source (403: forbidden)');
  });

  it('says so when the ConfigMap holds nothing usable', () => {
    const r = run({ found: true, data: { driver: 'http', base: 'http://insecure.example.test' } });
    expect(r.source.driver).toBe('github');
    expect(r.warnings[0]).toContain('does not describe a valid release source');
  });

  it('prefers PLATFORM_OPS_REPO over PLATFORM_RELEASES_REPO for the fallback', () => {
    expect(run({ found: false, status: 404 }, { PLATFORM_OPS_REPO: 'a/one', PLATFORM_RELEASES_REPO: 'b/two' }).source)
      .toEqual({ driver: 'github', repo: 'a/one' });
    expect(run({ found: false, status: 404 }, { PLATFORM_RELEASES_REPO: 'b/two' }).source)
      .toEqual({ driver: 'github', repo: 'b/two' });
  });
});
