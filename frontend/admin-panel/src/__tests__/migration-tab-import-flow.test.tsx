/**
 * The import run through the real hooks: what the page does while one runs, and
 * how an operator gets past tenants whose backups need another key.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError, apiFetch } from '@/lib/api-client';
import MigrationTab from '@/components/system-backup/MigrationTab';

vi.mock('@/lib/api-client', async (original) => ({ ...(await original<object>()), apiFetch: vi.fn() }));
vi.mock('@/hooks/use-backup-config', () => ({
  useBackupConfigs: () => ({ data: { data: [{ id: 'cfg-1', name: 'Source', storageType: 's3' }] }, isLoading: false, isError: false }),
}));

const ACME = '11111111-1111-4111-8111-111111111111';
const BRAVO = '22222222-2222-4222-8222-222222222222';
const tenant = (tenantId: string, tenantName: string) => ({
  tenantId, tenantName, primaryEmail: null, latestBundleId: 'bkp-1', latestCreatedAt: '', bundleCount: 1, totalSizeBytes: 1,
  components: ['files'], platformVersion: null, alreadyPresent: false, effectiveResources: null,
});

interface Body { readonly dryRun: boolean; readonly scope: string; readonly tenantIds?: string[] }
let requests: Body[];
/** Tenants whose key the preview can tell is wrong. */
let wrong: string[];
let runImport: () => Promise<unknown>;

function answer(body: Body) {
  const ids = body.scope === 'all' ? [ACME, BRAVO] : body.tenantIds ?? [];
  const bad = ids.filter((id) => wrong.includes(id));
  return {
    data: {
      targetConfigId: 'cfg-1', total: ids.length, imported: 0, failed: 0, skipped: 0, dryRun: true,
      results: ids.map((id) => ({
        tenantId: id, tenantName: id === ACME ? 'Acme' : 'Bravo', bundleId: 'b', ok: true, status: 'dry-run',
        recreated: false, alreadyPresent: false, cartId: null, residualGaps: [], error: null,
      })),
      encryptionKey: {
        verdict: bad.length > 0 ? 'mismatch' : 'ok', probed: ids.length, ok: ids.length - bad.length, failed: bad.length,
        summary: 'Why.', remedy: null,
        probes: ids.map((id) => ({ source: 'bundle_repository', ref: id, label: id, verdict: bad.includes(id) ? 'wrong_key' : 'ok' })),
      },
    },
  };
}

beforeEach(() => {
  requests = [];
  wrong = [];
  runImport = () => new Promise(() => {});
  vi.mocked(apiFetch).mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.includes('list-tenants')) return { data: { scanned: 2, skipped: 0, tenants: [tenant(ACME, 'Acme'), tenant(BRAVO, 'Bravo')] } };
    const body = JSON.parse(String(init?.body)) as Body;
    requests.push(body);
    return body.dryRun ? answer(body) : runImport();
  });
});

async function previewAll() {
  render(<QueryClientProvider client={new QueryClient()}><MigrationTab /></QueryClientProvider>);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'cfg-1' } });
  fireEvent.click(screen.getByRole('button', { name: 'List tenants' }));
  fireEvent.click(await screen.findByRole('radio', { name: /All discovered/ }));
  fireEvent.click(screen.getByRole('button', { name: /Preview import/ }));
}

const status = () => screen.getByTestId('migration-status');

describe('MigrationTab — import flow', () => {
  it('locks the selection while an import runs, so nothing can start a second one', async () => {
    await previewAll();
    fireEvent.click(await screen.findByRole('button', { name: /for real/ }));
    await waitFor(() => expect(status()).toHaveTextContent('Importing…'));
    for (const control of [...screen.getAllByRole('checkbox'), ...screen.getAllByRole('radio')]) expect(control).toBeDisabled();
    expect(screen.getByRole('button', { name: /Preview import/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /for real/ })).toBeDisabled();
  });

  it('announces a blocked import, and leaving the tenants out previews the rest', async () => {
    wrong = [ACME];
    await previewAll();
    await waitFor(() => expect(status()).toHaveTextContent('The import is blocked: 1 tenant(s) use another encryption key.'));
    expect(screen.getByRole('button', { name: /for real/ })).toHaveAccessibleDescription(/^Blocked: 1 tenant/);

    fireEvent.click(screen.getByRole('button', { name: 'Leave them out, keep the other 1' }));
    expect(status()).toHaveFocus();
    await waitFor(() => expect(status()).toHaveTextContent('Preview ready: 1 tenant(s) would be imported.'));
    expect(requests.at(-1)).toMatchObject({ dryRun: true, scope: 'selected', tenantIds: [BRAVO] });
    expect(screen.getByRole('button', { name: /for real/ })).toBeEnabled();
  });

  it('previews again when only the import itself finds the wrong key', async () => {
    runImport = async () => {
      wrong = [ACME];
      throw new ApiError(409, 'MIGRATION_ENCRYPTION_KEY_MISMATCH', 'Another key');
    };
    await previewAll();
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /for real/ })); });
    expect(await screen.findByRole('button', { name: 'Leave them out, keep the other 1' })).toBeInTheDocument();
    expect(requests.map((r) => r.dryRun)).toEqual([true, false, true]);
  });
});
