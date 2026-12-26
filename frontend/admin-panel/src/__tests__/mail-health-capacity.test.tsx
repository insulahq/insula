import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import MailHealthDetailsModal from '../components/MailHealthDetailsModal';
import { apiFetch } from '@/lib/api-client';
import type { MailHealthResponse } from '@insula/api-contracts';

vi.mock('@/lib/api-client', () => ({
  API_BASE: 'http://localhost:3000',
  apiFetch: vi.fn(),
}));

const mockApiFetch = vi.mocked(apiFetch);
const GiB = 1024 ** 3;

const BASE: MailHealthResponse = {
  healthy: false,
  checkedAt: '2026-10-01T00:00:00.000Z',
  cachedFor: 30,
  components: {
    pod: { healthy: true, error: null, podName: 'stalwart-mail-abc', node: 'node-1', phase: 'Running', containerReady: true, restartCount: 0, initContainerStatus: null },
    jmap: { healthy: true, error: null, durationMs: 12, serverName: 'Stalwart', serverVersion: null },
    rocksdb: { healthy: true, error: null, status: 'ok', currentFile: true, lockFile: true },
    cert: { healthy: true, error: null, status: 'ok', ports: [] },
    tcp: { healthy: true, error: null, status: 'ok', ports: [] },
    standby: {
      healthy: false,
      status: 'fail',
      error: '1 standby node has no copy younger than 30 min. A failover restores the newest complete copy (or the backup, if that is newer), so mail received since would be lost.',
      maxAgeSeconds: 1800,
      nodes: [{ node: 'node-2', ageSeconds: 3600, durationSeconds: 900, sizeBytes: 40 * GiB, fresh: false }],
    },
    storage: {
      healthy: false,
      status: 'fail',
      error: '1 mail node has less free space than its mail data.',
      nodes: [
        { node: 'node-1', role: 'active', freeBytes: 4 * GiB, mailBytes: 10 * GiB, enough: false },
        { node: 'node-2', role: 'standby', freeBytes: 50 * GiB, mailBytes: 10 * GiB, enough: true },
      ],
    },
  },
};

function renderModal() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={queryClient}>
      <MailHealthDetailsModal onClose={() => {}} />
    </QueryClientProvider>,
  );
}

describe('MailHealthDetailsModal — capacity', () => {
  beforeEach(() => {
    mockApiFetch.mockReset();
    mockApiFetch.mockResolvedValue({ data: BASE });
  });

  it('shows a stale standby copy with its age, how long the sync took, and what to do', async () => {
    renderModal();
    expect(await screen.findByText('Standby copies')).toBeInTheDocument();
    expect(screen.getByText('node-2: copy 60 min old (last sync took 15 min)')).toBeInTheDocument();
    expect(screen.getByText(/1 standby node has no copy younger than 30 min/)).toBeInTheDocument();
    expect(screen.getByText(/kubectl -n mail logs ds\/mail-stack-standby-replicate/)).toBeInTheDocument();
    // No failure reported: a long sync is the likely cause.
    expect(screen.getByText(/A sync is probably still running/)).toBeInTheDocument();
  });

  it('says why a stale copy is not refreshed, as its copier reported it, and what to do about that', async () => {
    const since = new Date(Date.now() - 55 * 60_000).toISOString();
    const reason = 'rsync exit 23: send_files failed to open "bulwark/admin/plugin-signing.key" (in mail-stack): Permission denied (13)';
    const standby = BASE.components.standby!;
    mockApiFetch.mockResolvedValue({ data: { ...BASE, components: { ...BASE.components, standby: {
      ...standby,
      nodes: [{ ...standby.nodes[0], lastFailure: { reason, at: new Date().toISOString(), since, passes: 11 } }],
    } } } });
    renderModal();
    expect(await screen.findByText(
      `node-2: copy 60 min old (last sync took 15 min) — 11 passes failed in a row (the first 55 min ago), the last: ${reason}`,
    )).toBeInTheDocument();
    expect(screen.getByText(/The copier's passes fail, so the copy is not refreshed: the reason is under Actual/)).toBeInTheDocument();
    expect(screen.queryByText(/A sync is probably still running/)).toBeNull();
  });

  it('shows free space against mail data per node', async () => {
    renderModal();
    expect(await screen.findByText('Disk headroom')).toBeInTheDocument();
    expect(screen.getByText('node-1 (active): 4.0 GiB free, 10.0 GiB mail • node-2 (standby): 50.0 GiB free, 10.0 GiB mail')).toBeInTheDocument();
    expect(screen.getByText(/holds the old and new files until it finishes/)).toBeInTheDocument();
  });

  it('says there is nothing to check on an install without standby nodes', async () => {
    mockApiFetch.mockResolvedValue({
      data: {
        ...BASE,
        components: {
          ...BASE.components,
          standby: { healthy: true, status: 'not_implemented', error: null, maxAgeSeconds: 1800, nodes: [] },
        },
      },
    });
    renderModal();
    expect(await screen.findByText('no node is labelled for mail standby')).toBeInTheDocument();
  });

  it('degrades gracefully for an older backend without the capacity components', async () => {
    mockApiFetch.mockResolvedValue({
      data: { ...BASE, components: { ...BASE.components, standby: undefined, storage: undefined } },
    });
    renderModal();
    expect(await screen.findByText('Standby copies')).toBeInTheDocument();
    // Standby, storage — and the outbound card, which that backend lacks too.
    expect(screen.getAllByText('not reported by this backend')).toHaveLength(3);
  });

  it('heads the dialog at level 2 and its sections at level 3, right below the page title', async () => {
    renderModal();
    await screen.findByText('Standby copies');
    const levels = screen.getAllByRole('heading').map((h) => h.tagName);
    expect(levels[0]).toBe('H2');
    expect(levels.length).toBeGreaterThan(3);
    expect(new Set(levels.slice(1))).toEqual(new Set(['H3']));
  });
});
