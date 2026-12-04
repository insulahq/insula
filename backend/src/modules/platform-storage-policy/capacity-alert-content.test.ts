/**
 * What the cluster-storage capacity alert SAYS, rendered through the real seed
 * templates.
 *
 * The alert fires on the fullest Longhorn node, but its subject used to print
 * only the cluster-wide figure: an operator got "Cluster storage warning —
 * 48.7% committed" while one node sat at 82%, and reasonably asked why the
 * platform warns at half full. The subject has to carry the number that
 * tripped it.
 */
import { describe, it, expect } from 'vitest';
import { ALL_SEED_TEMPLATES } from '../notifications/templates/seed-data.js';
import { PREVIEW_ENVELOPE_SAMPLE } from '../notifications/templates/variables.js';
import { renderTemplate, _resetRendererCacheForTests } from '../notifications/templates/renderer.js';
import type { NotificationTemplateResponse } from '@insula/api-contracts';
import { buildCapacityPayload, capacitySeverity, type ClusterCapacitySnapshot } from './capacity-reconciler.js';

const CHANNELS = ['email', 'in_app', 'ntfy'] as const;
const GIB = 2 ** 30;

function seed(channel: string): NotificationTemplateResponse {
  const t = ALL_SEED_TEMPLATES.find((x) => x.categoryId === 'admin.cluster_storage_capacity' && x.channel === channel);
  if (!t) throw new Error(`no seed template for admin.cluster_storage_capacity/${channel}`);
  return { ...t, id: `cluster_storage_capacity/${channel}`, version: 1 } as NotificationTemplateResponse;
}

function asRead(s: string): string {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)));
}

function node(name: string, scheduledGib: number, capacityGib: number) {
  const capacityBytes = capacityGib * GIB;
  const scheduledBytes = scheduledGib * GIB;
  return {
    name,
    commitPct: Math.round((scheduledBytes / capacityBytes) * 1000) / 10,
    capacityBytes,
    scheduledBytes,
    freeBytes: capacityBytes - scheduledBytes,
  };
}

function snapshot(nodes: ReturnType<typeof node>[]): ClusterCapacitySnapshot {
  const cap = nodes.reduce((s, n) => s + n.capacityBytes, 0);
  const sched = nodes.reduce((s, n) => s + n.scheduledBytes, 0);
  return {
    nodes,
    clusterCommitPct: cap > 0 ? Math.round((sched / cap) * 1000) / 10 : 0,
    clusterCapacityBytes: cap,
    clusterScheduledBytes: sched,
    clusterFreeBytes: Math.max(0, cap - sched),
  };
}

/** The shape that prompted this: two nodes past 80%, the cluster under half. */
const UNEVEN = snapshot([
  node('node-a.example.test', 3, 432),
  node('node-b.example.test', 211, 262),
  node('node-c.example.test', 29, 105),
  node('node-d.example.test', 361, 440),
]);

function render(channel: string, snap: ClusterCapacitySnapshot) {
  _resetRendererCacheForTests();
  const payload = buildCapacityPayload(snap, capacitySeverity(snap), '2026-01-01T00:00:00.000Z');
  return renderTemplate(seed(channel), { ...PREVIEW_ENVELOPE_SAMPLE, ...payload }, { skipMjml: true });
}

describe('cluster storage capacity alert content', () => {
  it('warns on the fullest node even when the cluster is under half committed', () => {
    expect(UNEVEN.clusterCommitPct).toBeLessThan(50);
    expect(capacitySeverity(UNEVEN)).toBe('warning');
  });

  it('puts the node that tripped it in the subject on every channel, cluster figure second', () => {
    for (const channel of CHANNELS) {
      const subject = asRead(render(channel, UNEVEN).subject ?? '');
      expect(subject, channel).toContain('node-d.example.test is 82% committed');
      expect(subject, channel).toContain(`cluster ${UNEVEN.clusterCommitPct}%`);
      expect(subject.indexOf('node-d'), channel).toBeLessThan(subject.indexOf('cluster'));
    }
  });

  it('says each fact once in the body', () => {
    for (const channel of CHANNELS) {
      const body = asRead(render(channel, UNEVEN).body);
      expect(body.split('node-d.example.test').length - 1, channel).toBe(1);
      expect(body, channel).not.toContain('Worst node:');
    }
  });

  it('renders the recovery and the critical leg', () => {
    const recovered = snapshot([node('node-a.example.test', 100, 432), node('node-d.example.test', 300, 440)]);
    expect(capacitySeverity(recovered)).toBe('normal');
    expect(asRead(render('email', recovered).subject ?? '')).toContain('node-d.example.test is 68.2% committed');

    const full = snapshot([node('node-a.example.test', 3, 432), node('node-d.example.test', 430, 440)]);
    expect(capacitySeverity(full)).toBe('critical');
    expect(asRead(render('in_app', full).subject ?? '')).toContain('critical');
  });

  it('renders without a schedulable node instead of dropping the send', () => {
    const empty = snapshot([]);
    expect(capacitySeverity(empty)).toBe('normal');
    for (const channel of CHANNELS) {
      expect(() => render(channel, empty), channel).not.toThrow();
    }
  });
});
