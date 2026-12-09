import { describe, expect, it } from 'vitest';
import { fakePlatformSettingsDb as fakeDb } from '../../test-helpers/fake-platform-settings.js';
import { reconcileReleaseSourceConfigMap, saveReleaseSource, type ReleaseSourceConfigMap, type ReleaseSourceConfigMapApi } from './store.js';
import { RELEASE_SOURCE_ORIGIN_ANNOTATION } from './resolve.js';

function fakeConfigMap(initial: ReleaseSourceConfigMap | null) {
  let current = initial;
  const writes: Record<string, string>[] = [];
  let removed = 0;
  const api: ReleaseSourceConfigMapApi = {
    read: async () => current,
    write: async (data) => {
      writes.push(data);
      current = { data, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'api' } };
    },
    remove: async () => {
      removed += 1;
      current = null;
    },
  };
  return { api, writes, removed: () => removed, current: () => current };
}

const MIRROR = { driver: 'http', base: 'https://releases.example.test/insula' } as const;

describe('reconcileReleaseSourceConfigMap', () => {
  it('writes nothing when nothing is saved: each host keeps its own fallback', async () => {
    const { db } = fakeDb();
    const cm = fakeConfigMap(null);
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, { PLATFORM_RELEASES_REPO: 'example/fork' });
    expect(r.outcome).toBe('unchanged');
    expect(r.state).toMatchObject({ origin: 'environment' });
    expect(cm.writes).toEqual([]);
    expect(cm.removed()).toBe(0);
  });

  it('writes the saved setting over a stale ConfigMap', async () => {
    const { db } = fakeDb({ release_source: JSON.stringify(MIRROR) });
    const cm = fakeConfigMap({ data: { driver: 'github', repo: 'insulahq/insula' }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'api' } });
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, {});
    expect(r.outcome).toBe('written');
    expect(cm.writes).toEqual([{ driver: 'http', base: MIRROR.base }]);
  });

  it('leaves a matching ConfigMap alone', async () => {
    const { db } = fakeDb({ release_source: JSON.stringify(MIRROR) });
    const cm = fakeConfigMap({ data: { driver: 'http', base: MIRROR.base }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'api' } });
    expect((await reconcileReleaseSourceConfigMap(db, cm.api, {})).outcome).toBe('unchanged');
    expect(cm.writes).toEqual([]);
  });

  it('adopts a bootstrap-written source when nothing is saved', async () => {
    const { db, rows } = fakeDb();
    const cm = fakeConfigMap({ data: { driver: 'http', base: MIRROR.base }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'bootstrap' } });
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, {});
    expect(r.outcome).toBe('adopted');
    expect(JSON.parse(rows.get('release_source') ?? '')).toEqual(MIRROR);
    // Re-written with the api origin, so it is never adopted twice.
    expect(cm.writes).toEqual([{ driver: 'http', base: MIRROR.base }]);
  });

  it('does not let bootstrap override a saved setting', async () => {
    const { db } = fakeDb({ release_source: JSON.stringify({ driver: 'github', repo: 'insulahq/insula' }) });
    const cm = fakeConfigMap({ data: { driver: 'http', base: MIRROR.base }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'bootstrap' } });
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, {});
    expect(r.outcome).toBe('written');
    expect(cm.writes).toEqual([{ driver: 'github', repo: 'insulahq/insula' }]);
  });

  it('removes an api-written ConfigMap no saved setting backs, and adopts nothing', async () => {
    const { db, rows } = fakeDb();
    const cm = fakeConfigMap({ data: { driver: 'http', base: MIRROR.base }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'api' } });
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, {});
    expect(r.outcome).toBe('removed');
    expect(rows.has('release_source')).toBe(false);
    expect(cm.writes).toEqual([]);
    expect(cm.current()).toBeNull();
  });

  it('removes an unusable bootstrap value and says so', async () => {
    const { db, rows } = fakeDb();
    const cm = fakeConfigMap({ data: { driver: 'http', base: 'http://insecure.example.test' }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'bootstrap' } });
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, {});
    expect(r).toMatchObject({ outcome: 'removed', ignoredBootstrapValue: true });
    expect(rows.has('release_source')).toBe(false);
    expect(cm.writes).toEqual([]);
  });

  it('removes the ConfigMap when the saved value is unusable (hosts fall back like the API does)', async () => {
    const { db } = fakeDb({ release_source: '{"driver":"http","base":"http://x.example.test"}' });
    const cm = fakeConfigMap({ data: { driver: 'http', base: MIRROR.base }, annotations: { [RELEASE_SOURCE_ORIGIN_ANNOTATION]: 'api' } });
    const r = await reconcileReleaseSourceConfigMap(db, cm.api, {});
    expect(r).toMatchObject({ outcome: 'removed', state: { savedValueInvalid: true } });
  });
});

describe('saveReleaseSource', () => {
  it('saves the source and expires the cached latest version', async () => {
    const { db, rows } = fakeDb({ latest_version_checked_at: new Date().toISOString() });
    await saveReleaseSource(db, MIRROR);
    expect(JSON.parse(rows.get('release_source') ?? '')).toEqual(MIRROR);
    expect(rows.get('latest_version_checked_at')).toBe(new Date(0).toISOString());
  });
});
