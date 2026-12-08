import { describe, it, expect } from 'vitest';
import { checkPinnedAsset, releasePinsFrom } from './pins.js';

const SHA = 'a'.repeat(64);
const COMMIT = '0123456789abcdef0123456789abcdef01234567';

describe('releasePinsFrom', () => {
  it('reads a commit and the asset hashes', () => {
    const r = releasePinsFrom({ commit: COMMIT, assets: { 'insula-linux-amd64': { sha256: SHA }, 'join-node.sh': { sha256: 'b'.repeat(64) } } });
    expect(r).toEqual({ ok: true, pins: { commit: COMMIT, assets: { 'insula-linux-amd64': SHA, 'join-node.sh': 'b'.repeat(64) } } });
  });

  it('treats a release that names nothing as unpinned, not as broken', () => {
    expect(releasePinsFrom({})).toEqual({ ok: true, pins: { commit: null, assets: {} } });
  });

  it('accepts a SHA-256 object id for a converted repository', () => {
    const r = releasePinsFrom({ commit: 'c'.repeat(64) });
    expect(r.ok && r.pins.commit).toBe('c'.repeat(64));
  });

  it.each([
    [{ commit: 'v2026.12.5' }, 'commit'],
    [{ commit: COMMIT.toUpperCase() }, 'commit'],
    [{ commit: COMMIT.slice(0, 12) }, 'commit'],
    [{ commit: 42 }, 'commit'],
    [{ assets: [] }, 'not an object'],
    [{ assets: { '../etc/passwd': { sha256: SHA } } }, 'invalid file name'],
    [{ assets: { 'insula-linux-amd64': SHA } }, 'sha256'],
    [{ assets: { 'insula-linux-amd64': { sha256: 'z'.repeat(64) } } }, 'sha256'],
    [{ assets: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`f${i}`, { sha256: SHA }])) }, 'more than 64'],
  ])('refuses a malformed pin %j', (manifest, reason) => {
    const r = releasePinsFrom(manifest);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain(reason);
  });
});

describe('checkPinnedAsset', () => {
  const pins = { commit: null, assets: { 'insula-linux-amd64': SHA } };
  it('matches, mismatches, or refuses a file a pinned release leaves out', () => {
    expect(checkPinnedAsset(pins, 'insula-linux-amd64', SHA)).toBe('match');
    expect(checkPinnedAsset(pins, 'insula-linux-amd64', 'b'.repeat(64))).toBe('mismatch');
    expect(checkPinnedAsset(pins, 'insula-linux-arm64', SHA)).toBe('missing');
  });

  it('a release that names no files leaves every file to its signature', () => {
    expect(checkPinnedAsset({ commit: null, assets: {} }, 'insula-linux-arm64', SHA)).toBe('unpinned');
  });
});
