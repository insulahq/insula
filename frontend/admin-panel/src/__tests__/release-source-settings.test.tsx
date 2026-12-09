/**
 * R49 — the release source card: shows where releases come from, lets a
 * super_admin check a source the way the poller would and save it behind a
 * step-up, and says plainly when the hosts did not get the change.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReleaseSourceCheck, ReleaseSourceState } from '@insula/api-contracts';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('@/lib/api-client', async (orig) => ({ ...(await orig<typeof import('@/lib/api-client')>()), apiFetch }));

const { ApiError } = await import('@/lib/api-client');
const { default: ReleaseSourceSettings, describeCheck } = await import('@/components/platform/ReleaseSourceSettings');

const MIRROR = 'https://releases.example.test/insula';
const GITHUB_DEFAULT: ReleaseSourceState = { source: { driver: 'github', repo: 'insulahq/insula' }, origin: 'default', savedValueInvalid: false };

/** Route apiFetch by method + path. `put` is called once per PUT. */
function api(opts: { state?: ReleaseSourceState; check?: ReleaseSourceCheck; put?: () => unknown }) {
  let state = opts.state ?? GITHUB_DEFAULT;
  apiFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? 'GET';
    if (url.endsWith('/release-source') && method === 'GET') return { data: state };
    if (url.endsWith('/release-source/check')) return { data: opts.check };
    if (url.endsWith('/version/check')) return { data: { available: '2026.12.5' } };
    if (url.endsWith('/release-source') && method === 'PUT') {
      const r = opts.put?.();
      const { source } = JSON.parse(init?.body ?? '{}');
      state = { source, origin: 'setting', savedValueInvalid: false };
      return r ?? { data: state };
    }
    throw new Error(`unexpected ${method} ${url}`);
  });
}

function renderCard(canEdit = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}><ReleaseSourceSettings canEdit={canEdit} /></QueryClientProvider>);
}

async function editToMirror() {
  fireEvent.click(await screen.findByTestId('release-source-change'));
  fireEvent.click(screen.getByTestId('release-source-driver-http'));
  fireEvent.change(screen.getByTestId('release-source-base'), { target: { value: `${MIRROR}/` } });
}

beforeEach(() => { vi.resetAllMocks(); });

describe('ReleaseSourceSettings', () => {
  it('shows the source in use and where it came from', async () => {
    api({});
    renderCard();
    expect(await screen.findByTestId('release-source-current')).toHaveTextContent('GitHub · insulahq/insula');
    expect(screen.getByTestId('release-source-origin')).toHaveTextContent('default');
  });

  it('is read-only for a role that cannot change it', async () => {
    api({});
    renderCard(false);
    await screen.findByTestId('release-source-current');
    expect(screen.queryByTestId('release-source-change')).toBeNull();
  });

  it('warns when the saved value is unusable', async () => {
    api({ state: { ...GITHUB_DEFAULT, savedValueInvalid: true } });
    renderCard();
    expect(await screen.findByTestId('release-source-invalid')).toHaveTextContent(/not valid/);
  });

  it('refuses an http:// mirror before sending anything', async () => {
    api({});
    renderCard();
    fireEvent.click(await screen.findByTestId('release-source-change'));
    fireEvent.click(screen.getByTestId('release-source-driver-http'));
    fireEvent.change(screen.getByTestId('release-source-base'), { target: { value: 'http://releases.example.test' } });
    expect(screen.getByTestId('release-source-problem')).toHaveTextContent(/https:\/\//);
    expect(screen.getByTestId('release-source-check')).toBeDisabled();
    expect(screen.getByTestId('release-source-save')).toBeDisabled();
  });

  it('checks the draft source and says what the poller would find', async () => {
    api({ check: { status: 'verified', releasesFound: 4, newestTag: 'v2026.12.5', version: '2026.12.5', reason: null } });
    renderCard();
    await editToMirror();
    fireEvent.click(screen.getByTestId('release-source-check'));
    expect(await screen.findByTestId('release-source-check-result')).toHaveTextContent("Found 4 release(s). v2026.12.5 verifies against the platform's signing key.");
    expect(apiFetch).toHaveBeenCalledWith('/api/v1/admin/platform/release-source/check',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ source: { driver: 'http', base: MIRROR } }) }));
  });

  it('asks for a step-up, then saves and closes the editor', async () => {
    let puts = 0;
    api({ put: () => { puts += 1; if (puts === 1) throw new ApiError(403, 'STEP_UP_REQUIRED', 'Confirm it is you', { methods: ['password'], maxAgeSeconds: 300 }); return undefined; } });
    renderCard();
    await editToMirror();
    fireEvent.click(screen.getByTestId('release-source-save'));
    expect(await screen.findByTestId('step-up-password')).toBeInTheDocument();

    apiFetch.mockImplementationOnce(async () => ({ data: { ok: true } })); // the step-up itself
    fireEvent.change(screen.getByTestId('step-up-password'), { target: { value: 'pw' } });
    fireEvent.click(screen.getByTestId('step-up-password-submit'));

    await waitFor(() => expect(screen.queryByTestId('release-source-editor')).toBeNull());
    expect(puts).toBe(2);
    expect(await screen.findByTestId('release-source-current')).toHaveTextContent(MIRROR);
    expect(screen.getByTestId('release-source-origin')).toHaveTextContent('saved setting');
  });

  it('says so when the setting saved but the hosts were not told, and Save again retries', async () => {
    let puts = 0;
    api({ put: () => {
      puts += 1;
      if (puts === 1) throw new ApiError(502, 'RELEASE_SOURCE_HOSTS_NOT_UPDATED', 'Saved, but the servers were not told. Save again to retry; the platform also retries when it restarts.');
      return undefined;
    } });
    renderCard();
    await editToMirror();
    fireEvent.click(screen.getByTestId('release-source-save'));
    expect(await screen.findByTestId('release-source-save-error')).toHaveTextContent(/Save again to retry/);
    expect(screen.getByTestId('release-source-editor')).toBeInTheDocument();
    // The setting now equals the draft; Save must still be possible.
    await waitFor(() => expect(screen.getByTestId('release-source-save')).toBeEnabled());
    fireEvent.click(screen.getByTestId('release-source-save'));
    await waitFor(() => expect(screen.queryByTestId('release-source-editor')).toBeNull());
    expect(puts).toBe(2);
  });

  it('re-checks the version card against the new source after a save', async () => {
    api({});
    renderCard();
    await editToMirror();
    fireEvent.click(screen.getByTestId('release-source-save'));
    await waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/v1/admin/platform/version/check', { method: 'POST' }));
  });

  it('does not carry an earlier check result into the next edit', async () => {
    api({ check: { status: 'verified', releasesFound: 1, newestTag: 'v1.0.0', version: '1.0.0', reason: null } });
    renderCard();
    await editToMirror();
    fireEvent.click(screen.getByTestId('release-source-check'));
    await screen.findByTestId('release-source-check-result');
    fireEvent.click(screen.getByTestId('release-source-save'));
    await waitFor(() => expect(screen.queryByTestId('release-source-editor')).toBeNull());
    fireEvent.click(await screen.findByTestId('release-source-change'));
    expect(screen.queryByTestId('release-source-check-result')).toBeNull();
    expect(screen.getByText('Check the source before saving it.')).toBeInTheDocument();
  });
});

describe('describeCheck', () => {
  const c = (over: Partial<ReleaseSourceCheck>): ReleaseSourceCheck => ({ status: 'verified', releasesFound: 1, newestTag: 'v1.0.0', version: '1.0.0', reason: null, ...over });

  it.each([
    [c({ status: 'unreachable', newestTag: null, reason: 'HTTP 404 from https://releases.example.test' }), 'bad', 'could not be read (HTTP 404'],
    [c({ status: 'no-releases', releasesFound: 2, newestTag: null }), 'warn', '2 found, none on this channel'],
    [c({ status: 'unsigned' }), 'bad', 'v1.0.0 has no signature'],
    [c({ status: 'verify-failed' }), 'bad', 'does not verify'],
    [c({ status: 'invalid-manifest' }), 'bad', 'cannot read'],
  ])('%j', (check, tone, text) => {
    const d = describeCheck(check);
    expect(d.tone).toBe(tone);
    expect(d.text).toContain(text);
  });
});
