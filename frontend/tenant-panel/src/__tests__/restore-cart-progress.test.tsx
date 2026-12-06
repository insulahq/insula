/**
 * A restore cart's run (shared RestoreCartLayout + RestoreCartProgressModal):
 * Execute opens the step-by-step view, every item's output is shown whole,
 * and the task center re-opens the same view for a run already going.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RestoreCartLayout, RestoreCartProgressModal, snapshotStep,
  type RestoreCartDetail, type RestoreCartHooks, type RestoreItemInfo,
} from '@insula/ui-restore-cart';
import { TASK_MODALS } from '../tasks/modal-registry';

const apiFetch = vi.fn();
vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  apiFetch: (...a: unknown[]) => apiFetch(...a),
}));
vi.mock('@/hooks/use-auth', () => ({
  useAuth: (sel: (s: { user: { tenantId: string } }) => unknown) => sel({ user: { tenantId: 't1' } }),
}));

const DB_SUMMARY = [
  'Databases restore: imported 1, skipped 0, failed 1',
  '• maria-a: imported 1 (shop)',
  '• maria-b: 1 FAILED',
  `    crm failed: ERROR 1064 (42000) at line 3: ${'x'.repeat(240)}`,
].join('\n');

function item(over: Partial<RestoreItemInfo> = {}): RestoreItemInfo {
  return {
    id: 'i1', restoreJobId: 'c1', bundleId: 'b1', type: 'databases-by-id', selector: {}, label: 'Database: shop',
    seq: 1, status: 'pending', progressMessage: null, sizeBytes: 0, startedAt: null, finishedAt: null, lastError: null,
    ...over,
  };
}

function cart(over: Partial<RestoreCartDetail> = {}): RestoreCartDetail {
  return {
    id: 'c1', tenantId: 't1', bundleId: 'b1', initiatorUserId: 'u1', status: 'draft', preRestoreSnapshotId: null,
    description: null, startedAt: null, finishedAt: null, lastError: null,
    createdAt: '2026-12-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z',
    items: [item()],
    ...over,
  };
}

const q = <T,>(data: T) => ({ data: { data }, isLoading: false, isError: false, error: null });
const execute = vi.fn();
let current: RestoreCartDetail;
const hooks: RestoreCartHooks = {
  useCart: () => q(current) as never,
  useCreateCart: () => ({ mutate: vi.fn(), isPending: false, error: null }) as never,
  useAddItem: () => ({ mutate: vi.fn(), isPending: false, error: null }) as never,
  useRemoveItem: () => ({ mutate: vi.fn(), isPending: false, error: null }) as never,
  useExecuteCart: () => ({ mutate: execute, isPending: false, error: null }) as never,
  useBrowseConfigTables: () => q({ bundleId: 'b1', tables: [] }) as never,
  useBrowseDeployments: () => q({ bundleId: 'b1', deployments: [] }) as never,
  useBrowseDomains: () => q({ bundleId: 'b1', domains: [] }) as never,
  useBrowseMailboxes: () => q({ bundleId: 'b1', addresses: [] }) as never,
  useBrowseDatabases: () => q({ bundleId: 'b1', perDatabase: true, instances: [] }) as never,
  useBrowseFiles: () => q({ bundleId: 'b1', path: '', entries: [] }) as never,
};

function layout() {
  return render(<RestoreCartLayout hooks={hooks} bundleId="b1" tenantId="t1" cartId="c1" onCartCreated={() => undefined} />);
}

beforeEach(() => { execute.mockClear(); apiFetch.mockReset(); current = cart(); });

describe('restore cart run', () => {
  it('Execute runs the cart and opens its progress', () => {
    layout();
    expect(screen.queryByTestId('restore-cart-progress-modal')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Execute cart/ }));
    expect(execute).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('restore-cart-progress-modal')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('restore-cart-progress-close'));
    expect(screen.queryByTestId('restore-cart-progress-modal')).toBeNull();
  });

  it('a finished run can be opened again from the cart', () => {
    current = cart({ status: 'done', startedAt: '2026-12-03T10:00:00.000Z', finishedAt: '2026-12-03T10:01:05.000Z', items: [item({ status: 'done' })] });
    layout();
    fireEvent.click(screen.getByTestId('restore-cart-view-progress'));
    const modal = screen.getByTestId('restore-cart-progress-modal');
    expect(within(modal).getByTestId('restore-cart-status').textContent).toBe('Done');
    expect(within(modal).getByText(/took 1 min 05 s/)).toBeInTheDocument();
    expect(within(modal).getByTestId('restore-cart-progress-dismiss').textContent).toBe('Close');
  });

  // The cart drew an item's output and error on one `truncate` line: a
  // database restore's per-instance summary, and the reason a database
  // failed, were cut off at the panel's edge.
  it('shows each item\'s output and error whole, line breaks kept', () => {
    current = cart({
      status: 'failed', lastError: 'item i1 (databases-by-id): RESTORE_FAILED: restore item failed',
      items: [item({ status: 'failed', progressMessage: DB_SUMMARY, lastError: 'RESTORE_FAILED: 1 database import(s) failed' })],
    });
    layout();
    const inCart = screen.getByTestId('restore-item-output-i1');
    expect(inCart.textContent).toBe(DB_SUMMARY);
    expect(inCart.className).toMatch(/whitespace-pre-wrap/);
    expect(inCart.className).not.toMatch(/truncate/);
    fireEvent.click(screen.getByTestId('restore-cart-view-progress'));
    const modal = screen.getByTestId('restore-cart-progress-modal');
    expect(within(modal).getByTestId('restore-item-output-i1').textContent).toBe(DB_SUMMARY);
    expect(within(modal).getByTestId('restore-item-error-i1').textContent).toBe('RESTORE_FAILED: 1 database import(s) failed');
    expect(within(modal).getByTestId('restore-cart-progress-error').textContent).toContain('RESTORE_FAILED');
  });

  it('a running cart says so, and the modal can be left to run in the background', () => {
    current = cart({
      status: 'executing', startedAt: new Date(Date.now() - 5_000).toISOString(),
      items: [item({ status: 'done' }), item({ id: 'i2', seq: 2, status: 'applying', startedAt: new Date().toISOString(), progressMessage: 'restore Job running' })],
    });
    render(<RestoreCartProgressModal cart={current} isLoading={false} error={null} onClose={() => undefined} />);
    expect(screen.getByTestId('restore-cart-status').textContent).toBe('Running');
    expect(screen.getByTestId('restore-cart-progress-count').textContent).toBe('1 of 2 item(s) restored');
    expect(screen.getByText(/keeps running if you close this/)).toBeInTheDocument();
    expect(screen.getByTestId('restore-cart-progress-dismiss').textContent).toBe('Run in background');
  });

  // A refusal before the run began (409: already running) left a window that
  // showed a draft cart and nothing else; the reason sat on the page behind it.
  it('an Execute refused before the run began says why in the window', () => {
    const refused = { ...hooks, useExecuteCart: () => ({ mutate: execute, isPending: false, error: new Error('Cart is already executing — wait for completion') }) as never };
    render(<RestoreCartLayout hooks={refused} bundleId="b1" tenantId="t1" cartId="c1" onCartCreated={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: /Execute cart/ }));
    expect(screen.getByTestId('restore-cart-progress-run-error').textContent).toBe('Cart is already executing — wait for completion');
  });

  it('Escape on the window closes it; the window takes focus when it opens', () => {
    const onClose = vi.fn();
    render(<RestoreCartProgressModal cart={current} isLoading={false} error={null} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a cart with files shows the safety snapshot as its own step', () => {
    const files = item({ type: 'files-paths', label: 'All files' });
    expect(snapshotStep(cart({ items: [item()] }))).toBeNull();
    expect(snapshotStep(cart({ status: 'executing', items: [files] }))).toBe('running');
    expect(snapshotStep(cart({ status: 'executing', preRestoreSnapshotId: 'snap-1', items: [{ ...files, status: 'applying' }] }))).toBe('done');
    expect(snapshotStep(cart({ status: 'failed', items: [files] }))).toBe('failed');
  });
});

describe('restore cart run — from the task center', () => {
  function Where() { const l = useLocation(); return <p data-testid="where">{l.pathname}{l.search}</p>; }

  it('the task row re-opens the run, and leads back to its cart', async () => {
    apiFetch.mockResolvedValue({ data: cart({ status: 'done', items: [item({ status: 'done', progressMessage: 'Restored 1 mailbox(es)' })] }) });
    const { Component } = TASK_MODALS['restore-cart-progress']!;
    const onClose = vi.fn();
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/']}>
          <Routes><Route path="*" element={<><Component cartId="c1" tenantId="t1" onClose={onClose} /><Where /></>} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    expect(await screen.findByTestId('restore-item-output-i1')).toHaveTextContent('Restored 1 mailbox(es)');
    expect(apiFetch).toHaveBeenCalledWith('/api/v1/tenants/t1/restore-carts/c1');
    fireEvent.click(screen.getByTestId('restore-cart-progress-open-cart'));
    expect(onClose).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/backups/restore/b1?cart=c1'));
  });
});
