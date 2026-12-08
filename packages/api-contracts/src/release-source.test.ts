import { describe, expect, it } from 'vitest';
import {
  normalizeReleaseSourceBase,
  releaseSourceBaseProblem,
  releaseSourceSchema,
  stepUpPurposeSchema,
} from './index.js';

describe('releaseSourceBaseProblem', () => {
  it.each([
    'https://releases.example.test/insula',
    'https://releases.example.test',
    'https://mirror.example.test:8443/a/b',
    'https://10.0.0.5/insula', // a mirror on the cluster network is the main use
    'https://100.64.1.2/insula', // CGNAT (mesh VPNs)
    'https://[2001:db8::1]/insula',
  ])('accepts %s', (url) => {
    expect(releaseSourceBaseProblem(url)).toBeNull();
  });

  it.each([
    ['http://releases.example.test/insula', 'https'],
    ['ftp://releases.example.test', 'https'],
    ['not a url', 'valid URL'],
    ['https://user:pw@releases.example.test', 'credentials'],
    ['https://releases.example.test/?x=1', 'query'],
    ['https://releases.example.test/?', 'query'],
    ['https://releases.example.test/#frag', 'fragment'],
    ['https://localhost/insula', 'this machine'],
    ['https://mirror.localhost/insula', 'this machine'],
    ['https://localhost./insula', 'this machine'],
    ['https://mirror.localhost../insula', 'this machine'],
    ['https://127.0.0.1./insula', 'this machine'],
    ['https://127.0.0.1/insula', 'this machine'],
    ['https://127.1.2.3/insula', 'this machine'],
    ['https://2130706433/insula', 'this machine'], // 127.0.0.1 as one number
    ['https://0.0.0.0/insula', 'this machine'],
    ['https://169.254.169.254/latest', 'link-local'], // cloud metadata
    ['https://[::1]/insula', 'this machine'],
    ['https://[::]/insula', 'this machine'],
    ['https://[fe80::1]/insula', 'link-local'],
    ['https://[::ffff:127.0.0.1]/insula', 'this machine'],
    ['https://[::ffff:169.254.169.254]/insula', 'link-local'],
  ])('refuses %s', (url, why) => {
    expect(releaseSourceBaseProblem(url)).toContain(why);
  });

  it('refuses an overlong base', () => {
    expect(releaseSourceBaseProblem(`https://example.test/${'a'.repeat(600)}`)).toContain('at most');
  });
});

describe('releaseSourceSchema', () => {
  it('normalises an http base (trims, drops trailing slashes)', () => {
    const parsed = releaseSourceSchema.parse({ driver: 'http', base: '  https://releases.example.test/insula//  ' });
    expect(parsed).toEqual({ driver: 'http', base: 'https://releases.example.test/insula' });
  });

  it('reports the problem in the message', () => {
    const r = releaseSourceSchema.safeParse({ driver: 'http', base: 'http://releases.example.test' });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].message).toBe('The release source URL must use https://.');
  });

  it.each(['insulahq/insula', 'a-b/c.d_e', 'owner/.github'])('accepts the GitHub repo %s', (repo) => {
    expect(releaseSourceSchema.safeParse({ driver: 'github', repo }).success).toBe(true);
  });

  it.each(['insulahq', 'a/b/c', 'a/../b', 'a/b?x', 'https://github.com/a/b', '../..', 'owner/..', './repo'])('refuses the GitHub repo %s', (repo) => {
    expect(releaseSourceSchema.safeParse({ driver: 'github', repo }).success).toBe(false);
  });

  it('refuses an unknown driver', () => {
    expect(releaseSourceSchema.safeParse({ driver: 'gitea', base: 'https://x.example.test' }).success).toBe(false);
  });

  it('normalizeReleaseSourceBase only strips trailing slashes', () => {
    expect(normalizeReleaseSourceBase('https://a.example.test/x/')).toBe('https://a.example.test/x');
  });
});

describe('step-up purpose', () => {
  it('includes release_source', () => {
    expect(stepUpPurposeSchema.safeParse('release_source').success).toBe(true);
  });
});
