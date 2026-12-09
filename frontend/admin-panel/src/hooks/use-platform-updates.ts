import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  PlatformChangelogResponse, MaintenanceWindow, AutoUpdateStatus,
  ReleaseSource, ReleaseSourceResponse, ReleaseSourceCheckResponse,
} from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

interface PlatformVersionResponse {
  readonly data: {
    readonly currentVersion: string;
    readonly latestVersion: string | null;
    readonly latestSource: 'releases' | 'tags' | 'none' | 'unreachable';
    readonly updateAvailable: boolean;
    readonly environment: string;
    readonly autoUpdate: boolean;
    readonly imageUpdateStrategy: 'auto' | 'manual';
    readonly pendingVersion: string | null;
    readonly lastCheckedAt: string | null;
    // Version spine (ADR-045): `available` is the cosign-VERIFIED newest release
    // the poller has confirmed — the authoritative "latest" for the UI. On
    // production `latestVersion` (the lazy, unverified GitHub check) is often
    // null, so the card must prefer `available` or it perpetually reads "no
    // releases published" despite a real verified release being available.
    readonly installed: string;
    readonly running: string;
    readonly available: string | null;
    readonly availableVerifyStatus: string | null;
    /** ADR-064 §7: when automatic updates may act (null = none: they never act). */
    readonly maintenanceWindow?: MaintenanceWindow | null;
    /** What automatic updates did last, and why. */
    readonly autoUpdateStatus?: AutoUpdateStatus | null;
  };
}

export type PlatformVersionData = PlatformVersionResponse['data'];

/**
 * Release notes for a target version, via the backend proxy.
 *
 * Typed from `@insula/api-contracts` rather than a hand-written local interface
 * (the older declarations in this file predate that rule) so the shape cannot
 * drift from the endpoint.
 *
 * Disabled until a version is known, and never retried: the endpoint already
 * answers "unreachable" instead of failing, so a retry would only delay the
 * modal. Notes for a published release are immutable, hence the long staleTime.
 */
export function usePlatformChangelog(version: string | undefined) {
  return useQuery({
    queryKey: ['platform-changelog', version],
    queryFn: () => apiFetch<{ data: PlatformChangelogResponse }>(
      `/api/v1/admin/platform/changelog?version=${encodeURIComponent(version ?? '')}`,
    ),
    enabled: Boolean(version),
    retry: false,
    staleTime: 30 * 60 * 1000,
  });
}

export function usePlatformVersion() {
  return useQuery({
    queryKey: ['platform-version'],
    queryFn: () => apiFetch<PlatformVersionResponse>('/api/v1/admin/platform/version'),
    refetchInterval: 5 * 60 * 1000,
    staleTime: 60 * 1000,
  });
}

/**
 * Force a real poll of GitHub, then refresh the version card.
 *
 * `usePlatformVersion` only reads what the hourly poller CronJob last stored,
 * and its 60s staleTime means a plain refetch() often does not even hit the
 * network — so "Check for updates" could not surface a release published since
 * the last tick, no matter how many times it was clicked.
 */
export function useCheckForUpdates() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => apiFetch<PlatformVersionResponse>('/api/v1/admin/platform/version/check', { method: 'POST' }),
    onSuccess: (res) => {
      // The POST returns the freshly-polled state; seed the cache with it so
      // the card updates immediately instead of waiting for a refetch.
      queryClient.setQueryData(['platform-version'], res);
      void queryClient.invalidateQueries({ queryKey: ['platform-version'] });
    },
  });
}

export function useUpdateSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    /** `maintenanceWindow` omitted = unchanged; null = cleared. */
    mutationFn: (vars: { readonly autoUpdate: boolean; readonly maintenanceWindow?: MaintenanceWindow | null }) =>
      apiFetch('/api/v1/admin/platform/update-settings', {
        method: 'PUT',
        body: JSON.stringify(vars),
      }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['platform-version'] }),
  });
}

const RELEASE_SOURCE_KEY = ['platform-release-source'] as const;

/** Where this cluster fetches releases from (R49), and where that came from. */
export function useReleaseSource() {
  return useQuery({
    queryKey: RELEASE_SOURCE_KEY,
    queryFn: () => apiFetch<ReleaseSourceResponse>('/api/v1/admin/platform/release-source'),
    staleTime: 60 * 1000,
  });
}

/**
 * Save the release source (super_admin; the server asks for a step-up). The
 * source query is refreshed on failure too: a 502 RELEASE_SOURCE_HOSTS_NOT_UPDATED
 * means the setting WAS saved and only the hosts' copy is behind.
 *
 * After a save the version card is re-checked against the NEW source (the same
 * verified poll as "Check for updates"), so it does not keep offering a release
 * the previous source had until the next hourly poll.
 */
export function useSaveReleaseSource() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (source: ReleaseSource) =>
      apiFetch<ReleaseSourceResponse>('/api/v1/admin/platform/release-source', {
        method: 'PUT',
        body: JSON.stringify({ source }),
      }),
    onSuccess: () => {
      // Not awaited: the save is done; the poll may take a while against a slow source.
      apiFetch<PlatformVersionResponse>('/api/v1/admin/platform/version/check', { method: 'POST' })
        .then((res) => queryClient.setQueryData(['platform-version'], res))
        .catch(() => { /* the hourly poll catches up */ });
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: RELEASE_SOURCE_KEY });
      void queryClient.invalidateQueries({ queryKey: ['platform-version'] });
    },
  });
}

/** Read a source the way the poller would (list, newest release, signature). Saves nothing. */
export function useCheckReleaseSource() {
  return useMutation({
    mutationFn: (source: ReleaseSource) =>
      apiFetch<ReleaseSourceCheckResponse>('/api/v1/admin/platform/release-source/check', {
        method: 'POST',
        body: JSON.stringify({ source }),
      }),
  });
}

// useTriggerUpdate removed. POST /admin/platform/update was the
// dead push-model no-op on the pull model. The real upgrade flow lives on the
// Upgrades page (use-platform-upgrade.ts → POST /admin/platform/upgrade).
