import { describe, it, expect, vi } from 'vitest';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { repinOciRepository, restoreOciRef } from './oci-repin.js';

const DIGEST = `sha256:${'d'.repeat(64)}`;

function fakeK8s(ref: unknown | null): { k8s: K8sClients; patches: Array<{ plural: string; body: unknown }> } {
  const patches: Array<{ plural: string; body: unknown }> = [];
  const k8s = {
    custom: {
      getNamespacedCustomObject: vi.fn(async (a: { plural: string }) => {
        expect(a.plural).toBe('ocirepositories');
        if (ref === null) throw Object.assign(new Error('not found'), { statusCode: 404 });
        return { spec: { ref } };
      }),
      patchNamespacedCustomObject: vi.fn(async (a: { plural: string; body: unknown }) => { patches.push({ plural: a.plural, body: a.body }); }),
    },
  } as unknown as K8sClients;
  return { k8s, patches };
}

describe('repinOciRepository', () => {
  it('moves a pinned source to the release tag and its digest', async () => {
    const { k8s, patches } = fakeK8s({ tag: 'v2026.12.6', digest: `sha256:${'c'.repeat(64)}` });
    const r = await repinOciRepository(k8s, 'hosting-platform-production', { tag: 'v2026.12.7', digest: DIGEST });
    expect(r).toMatchObject({ ok: true, tag: 'v2026.12.7', previousRef: { tag: 'v2026.12.6' } });
    expect(patches).toEqual([{ plural: 'ocirepositories', body: { spec: { ref: { tag: 'v2026.12.7', digest: DIGEST } } } }]);
  });

  it('gives a channel source only the tag, so the channel keeps deciding', async () => {
    const { k8s, patches } = fakeK8s({ semver: '>=0.0.0-0' });
    expect((await repinOciRepository(k8s, 'hosting-platform-staging', { tag: 'v2026.12.7', digest: null })).ok).toBe(true);
    expect(patches[0]?.body).toEqual({ spec: { ref: { tag: 'v2026.12.7' } } });
  });

  it.each([
    ['a pinned source without a digest', { tag: 'v2026.12.6' }, { tag: 'v2026.12.7', digest: null }, /names no manifests digest/],
    ['a malformed digest', { tag: 'v2026.12.6' }, { tag: 'v2026.12.7', digest: 'sha256:abc' }, /malformed digest/],
    ['a non-release tag', { tag: 'v2026.12.6' }, { tag: 'latest', digest: DIGEST }, /malformed tag/],
    ['an RC without the opt-in', { tag: 'v2026.12.6' }, { tag: 'v2026.12.7-rc.1', digest: DIGEST }, /malformed tag/],
    ['an absent source', null, { tag: 'v2026.12.7', digest: DIGEST }, /not found/],
  ])('refuses %s, writing nothing', async (_l, ref, target, why) => {
    const { k8s, patches } = fakeK8s(ref);
    const r = await repinOciRepository(k8s, 'hosting-platform-production', target);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(why);
    expect(patches).toHaveLength(0);
  });

  it('refuses a malformed source name before reading', async () => {
    const { k8s, patches } = fakeK8s({});
    expect((await repinOciRepository(k8s, 'Bad_Name', { tag: 'v2026.12.7', digest: DIGEST })).ok).toBe(false);
    expect(patches).toHaveLength(0);
  });
});

describe('restoreOciRef', () => {
  it('restores the recorded tag and digest, an RC included', async () => {
    const { k8s, patches } = fakeK8s({ tag: 'v2026.12.7', digest: `sha256:${'c'.repeat(64)}` });
    expect((await restoreOciRef(k8s, 'hosting-platform-production', { tag: 'v2026.12.6-rc.2', digest: DIGEST })).ok).toBe(true);
    expect(patches[0]?.body).toEqual({ spec: { ref: { tag: 'v2026.12.6-rc.2', digest: DIGEST } } });
  });

  it('a recorded channel ref without a digest clears the digest and keeps the channel', async () => {
    const { k8s, patches } = fakeK8s({ semver: '>=0.0.0-0', tag: 'v2026.12.7' });
    expect((await restoreOciRef(k8s, 'hosting-platform-staging', { semver: '>=0.0.0-0', tag: 'v2026.12.6' })).ok).toBe(true);
    expect(patches[0]?.body).toEqual({ spec: { ref: { tag: 'v2026.12.6', digest: null } } });
  });

  it('refuses a ref without a release tag', async () => {
    const { k8s, patches } = fakeK8s({});
    expect((await restoreOciRef(k8s, 'hosting-platform-production', { digest: DIGEST })).ok).toBe(false);
    expect(patches).toHaveLength(0);
  });
});
