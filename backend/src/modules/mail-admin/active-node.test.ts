/**
 * One answer for "which node is the active mail node" — VM release
 * verification found the port-exposure validation refusing assignedMailNodes
 * ("no active mail node is set") while Stalwart ran on an assigned node,
 * because mail_active_node is NULL on a cluster installed on several nodes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { systemSettings } from '../../db/schema.js';
import {
  __resetActiveNodePersistForTest,
  deriveActiveNodeFromMailPvc,
  readLiveStalwartNode,
  resolveActiveMailNode,
} from './active-node.js';

function dbStub(stored: string | null, inFlightMigration: string | null | Error = null) {
  const updates: Array<Record<string, unknown>> = [];
  const db = {
    execute: async () => {
      if (inFlightMigration instanceof Error) throw inFlightMigration;
      return { rows: inFlightMigration ? [{ id: inFlightMigration }] : [] };
    },
    select: () => ({
      from: (t: unknown) => ({
        where: async () => (t === systemSettings ? [{ activeNode: stored }] : []),
      }),
    }),
    update: () => ({
      set: (v: Record<string, unknown>) => ({
        where: async () => { updates.push(v); },
      }),
    }),
  };
  return { db: db as never, updates };
}

type Pod = { node?: string; phase?: string; terminating?: boolean; ready?: boolean };
function coreStub(pods: Pod[] | Error, pvc?: { selectedNode?: string; volumeName?: string; pvHost?: string } | Error) {
  return {
    listNamespacedPod: vi.fn(async () => {
      if (pods instanceof Error) throw pods;
      return {
        items: pods.map((p) => ({
          metadata: p.terminating ? { deletionTimestamp: new Date() } : {},
          spec: { nodeName: p.node },
          status: {
            phase: p.phase ?? 'Running',
            conditions: [{ type: 'Ready', status: p.ready === false ? 'False' : 'True' }],
          },
        })),
      };
    }),
    readNamespacedPersistentVolumeClaim: vi.fn(async () => {
      if (!pvc) throw Object.assign(new Error('nf'), { code: 404 });
      if (pvc instanceof Error) throw pvc;
      return {
        metadata: { annotations: pvc.selectedNode ? { 'volume.kubernetes.io/selected-node': pvc.selectedNode } : {} },
        spec: { volumeName: pvc.volumeName },
      };
    }),
    readPersistentVolume: vi.fn(async () => ({
      spec: { nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [
        { key: 'topology.kubernetes.io/zone', values: ['z1'] },
        { key: 'kubernetes.io/hostname', values: [pvc && !(pvc instanceof Error) ? pvc.pvHost : undefined] },
      ] }] } } },
    })),
  };
}

const KNOWN = new Set(['sv1', 'sv2', 'w1']);

beforeEach(() => __resetActiveNodePersistForTest());

describe('resolveActiveMailNode — order', () => {
  it('prefers the node a Running Stalwart pod is on, over a stale stored value', async () => {
    const { db } = dbStub('sv2');
    const r = await resolveActiveMailNode(db, coreStub([{ node: 'sv1' }]) as never, { knownNodes: KNOWN });
    expect(r).toEqual({ node: 'sv1', source: 'pod' });
  });

  it('ignores terminating and non-Running pods', async () => {
    const { db } = dbStub('sv2');
    const pods = [{ node: 'sv1', terminating: true }, { node: 'w1', phase: 'Pending' }];
    expect(await resolveActiveMailNode(db, coreStub(pods) as never, { knownNodes: KNOWN }))
      .toEqual({ node: 'sv2', source: 'settings' });
  });

  it('falls back to the mail PVC when nothing runs and nothing is stored (fresh multi-node install)', async () => {
    const { db } = dbStub(null);
    const r = await resolveActiveMailNode(db, coreStub([], { selectedNode: 'sv1' }) as never, { knownNodes: KNOWN });
    expect(r).toEqual({ node: 'sv1', source: 'pvc' });
  });

  it('reads the bound PV hostname when the PVC has no selected-node annotation', async () => {
    const core = coreStub([], { volumeName: 'pv-1', pvHost: 'w1' });
    expect(await deriveActiveNodeFromMailPvc(core as never)).toBe('w1');
  });

  it('with rethrow, tells "no mail PVC" from "its node cannot be read"', async () => {
    const rethrow = { rethrow: true };
    expect(await deriveActiveNodeFromMailPvc(coreStub([]) as never, rethrow)).toBeNull();
    await expect(deriveActiveNodeFromMailPvc(coreStub([], {}) as never, rethrow)).rejects.toThrow('not bound to a volume');
    await expect(deriveActiveNodeFromMailPvc(coreStub([], new Error('etcd timeout')) as never, rethrow)).rejects.toThrow('etcd timeout');
    // Without it, every one of those is just "no node".
    expect(await deriveActiveNodeFromMailPvc(coreStub([], {}) as never)).toBeNull();
    expect(await deriveActiveNodeFromMailPvc(coreStub([], new Error('etcd timeout')) as never)).toBeNull();
  });

  it('with rethrow, fails on a volume that names no node', async () => {
    const core = { ...coreStub([], { volumeName: 'pv-1' }), readPersistentVolume: vi.fn(async () => ({ spec: {} })) };
    await expect(deriveActiveNodeFromMailPvc(core as never, { rethrow: true })).rejects.toThrow('pv-1 names no node');
  });

  it('prefers the PVC-bound node over a stale stored value when no pod runs (abandoned failover)', async () => {
    const { db } = dbStub('sv1');
    const r = await resolveActiveMailNode(db, coreStub([], { selectedNode: 'sv2' }) as never, { knownNodes: KNOWN });
    expect(r).toEqual({ node: 'sv2', source: 'pvc' });
  });

  it('uses a caller-supplied stored value instead of reading the settings row', async () => {
    const { db } = dbStub('ignored');
    const select = vi.spyOn(db as unknown as { select: () => unknown }, 'select');
    const r = await resolveActiveMailNode(db, coreStub([]) as never, { knownNodes: KNOWN, stored: 'w1' });
    expect(r).toEqual({ node: 'w1', source: 'settings' });
    expect(select).not.toHaveBeenCalled();
  });

  it('skips a candidate that is not a node of this cluster', async () => {
    const { db } = dbStub('gone-node');
    const r = await resolveActiveMailNode(db, coreStub([{ node: 'old-node' }], { selectedNode: 'sv2' }) as never, { knownNodes: KNOWN });
    expect(r).toEqual({ node: 'sv2', source: 'pvc' });
  });

  it('answers null when no source knows', async () => {
    const { db } = dbStub(null);
    expect(await resolveActiveMailNode(db, coreStub([]) as never, { knownNodes: KNOWN }))
      .toEqual({ node: null, source: null });
  });

  it('a failed pod lookup falls back to the stored value and says so', async () => {
    const { db } = dbStub('sv2');
    const warn = vi.fn();
    const r = await resolveActiveMailNode(db, coreStub(new Error('forbidden')) as never, { knownNodes: KNOWN, logger: { warn } });
    expect(r).toEqual({ node: 'sv2', source: 'settings' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });
});

describe('resolveActiveMailNode — persist', () => {
  it('writes a pod-derived node that differs from the stored one, once per debounce window', async () => {
    const { db, updates } = dbStub(null);
    const core = coreStub([{ node: 'sv1' }]);
    await resolveActiveMailNode(db, core as never, { knownNodes: KNOWN, persist: true });
    await resolveActiveMailNode(db, core as never, { knownNodes: KNOWN, persist: true });
    expect(updates).toEqual([{ mailActiveNode: 'sv1' }]);
  });

  it('answers with a Running-but-not-Ready pod, but does not record it (a migration target may still roll back)', async () => {
    const { db, updates } = dbStub('sv2');
    const r = await resolveActiveMailNode(db, coreStub([{ node: 'sv1', ready: false }]) as never, { knownNodes: KNOWN, persist: true });
    expect(r).toEqual({ node: 'sv1', source: 'pod' });
    expect(updates).toEqual([]);
  });

  it('does not record while a mail migration (or DR failover) is in flight', async () => {
    const { db, updates } = dbStub('sv2', 'run-7');
    const r = await resolveActiveMailNode(db, coreStub([{ node: 'sv1' }]) as never, { knownNodes: KNOWN, persist: true });
    expect(r.node).toBe('sv1');
    expect(updates).toEqual([]);
  });

  it('does not record when the migration check itself fails', async () => {
    const { db, updates } = dbStub('sv2', new Error('db down'));
    const warn = vi.fn();
    await resolveActiveMailNode(db, coreStub([{ node: 'sv1' }]) as never, { knownNodes: KNOWN, persist: true, logger: { warn } });
    expect(updates).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not recording'));
  });

  it('prefers a Ready pod over a not-Ready one', async () => {
    const { db } = dbStub(null);
    const r = await resolveActiveMailNode(db, coreStub([{ node: 'w1', ready: false }, { node: 'sv1' }]) as never, { knownNodes: KNOWN });
    expect(r.node).toBe('sv1');
  });

  it('never writes without persist, when the stored value already matches, or for a PVC-derived guess', async () => {
    const a = dbStub(null);
    await resolveActiveMailNode(a.db, coreStub([{ node: 'sv1' }]) as never, { knownNodes: KNOWN });
    const b = dbStub('sv1');
    await resolveActiveMailNode(b.db, coreStub([{ node: 'sv1' }]) as never, { knownNodes: KNOWN, persist: true });
    const c = dbStub(null);
    await resolveActiveMailNode(c.db, coreStub([], { selectedNode: 'sv1' }) as never, { knownNodes: KNOWN, persist: true });
    expect([...a.updates, ...b.updates, ...c.updates]).toEqual([]);
  });
});

describe('readLiveStalwartNode', () => {
  it('asks for the stalwart-mail pods in the mail namespace', async () => {
    const core = coreStub([{ node: 'sv1' }]);
    await readLiveStalwartNode(core as never);
    expect(core.listNamespacedPod).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'mail', labelSelector: 'app=stalwart-mail' }));
  });
});
