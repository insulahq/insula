/**
 * System Backup hooks (Phase 1: secrets bundle export).
 *
 * Wires the admin panel to /api/v1/system-backup/secrets/* endpoints.
 *
 * Auth model: every endpoint except /download/:token is super_admin
 * gated server-side. The download endpoint is unauthenticated by
 * design — the one-shot HMAC token in the URL IS the auth.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';
import type {
  AddAllowlistEntryRequest,
  AllowlistEntry,
  ApiEnvelope,
  DrDrillRun,
  DrDrillSummary,
  ExportSecretsBundleRequest,
  ExportSecretsBundleResponse,
  SecretsAuditResult,
  SecretsBundleManifestResponse,
  SystemBackupRun,
} from '@insula/api-contracts';

const KEYS = {
  manifest: ['system-backup', 'secrets', 'manifest'] as const,
  runs: ['system-backup', 'secrets', 'runs'] as const,
  run: (id: string) => ['system-backup', 'secrets', 'runs', id] as const,
};

export function useSecretsBundleManifest() {
  return useQuery({
    queryKey: KEYS.manifest,
    queryFn: () => apiFetch<ApiEnvelope<SecretsBundleManifestResponse>>('/api/v1/system-backup/secrets/manifest')
      .then((r) => r.data),
    staleTime: 60_000,
  });
}

export function useSecretsBundleRuns() {
  return useQuery({
    queryKey: KEYS.runs,
    queryFn: () => apiFetch<ApiEnvelope<SystemBackupRun[]>>('/api/v1/system-backup/secrets/runs')
      .then((r) => r.data),
    refetchInterval: 5_000, // catch the pending → running → succeeded transitions live
  });
}

export function useSecretsBundleRun(runId: string | null) {
  return useQuery({
    queryKey: runId ? KEYS.run(runId) : ['system-backup', 'secrets', 'runs', '_none'],
    queryFn: async () => {
      if (!runId) return null;
      const r = await apiFetch<ApiEnvelope<SystemBackupRun>>(`/api/v1/system-backup/secrets/runs/${runId}`);
      return r.data;
    },
    enabled: !!runId,
    refetchInterval: (query) => {
      const v = query.state.data;
      // Stop polling when terminal — no point hammering the server, and
      // refetching consumes the one-shot download URL on the GET path
      // even though the server only marks it consumed via the dedicated
      // download endpoint.
      return v && (v.status === 'succeeded' || v.status === 'failed') ? false : 2_000;
    },
  });
}

export function useTriggerSecretsBundleExport() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: ExportSecretsBundleRequest = {}) =>
      apiFetch<ApiEnvelope<ExportSecretsBundleResponse>>('/api/v1/system-backup/secrets/export', {
        method: 'POST',
        body: JSON.stringify(input),
      }).then((r) => r.data),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: KEYS.runs });
    },
  });
}

// ─── DR-bundle Phase 0 — secrets coverage audit ───────────────────────

const AUDIT_KEYS = {
  audit: ['system-backup', 'secrets-audit'] as const,
  allowlist: ['system-backup', 'secrets-audit', 'allowlist'] as const,
};

export function useSecretsAudit() {
  return useQuery({
    queryKey: AUDIT_KEYS.audit,
    queryFn: () => apiFetch<ApiEnvelope<SecretsAuditResult>>('/api/v1/system-backup/secrets-audit')
      .then((r) => r.data),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

export function useRefreshSecretsAudit() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<ApiEnvelope<SecretsAuditResult>>('/api/v1/system-backup/secrets-audit/refresh', {
        method: 'POST',
      }).then((r) => r.data),
    onSuccess: () => { void qc.invalidateQueries({ queryKey: AUDIT_KEYS.audit }); },
  });
}

export function useSecretsAuditAllowlist() {
  return useQuery({
    queryKey: AUDIT_KEYS.allowlist,
    queryFn: () => apiFetch<ApiEnvelope<{ entries: AllowlistEntry[] }>>('/api/v1/system-backup/secrets-audit/allowlist')
      .then((r) => r.data),
  });
}

export function useAddAllowlistEntry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: AddAllowlistEntryRequest) =>
      apiFetch<ApiEnvelope<{ entries: AllowlistEntry[] }>>('/api/v1/system-backup/secrets-audit/allowlist', {
        method: 'POST',
        body: JSON.stringify(body),
      }).then((r) => r.data),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: AUDIT_KEYS.audit });
      void qc.invalidateQueries({ queryKey: AUDIT_KEYS.allowlist });
    },
  });
}

export function useRemoveAllowlistEntry() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ namespace, name }: { namespace: string; name: string }) =>
      apiFetch<ApiEnvelope<{ entries: AllowlistEntry[] }>>(
        `/api/v1/system-backup/secrets-audit/allowlist/${encodeURIComponent(namespace)}/${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      ).then((r) => r.data),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: AUDIT_KEYS.audit });
      void qc.invalidateQueries({ queryKey: AUDIT_KEYS.allowlist });
    },
  });
}

// ─── DR-bundle Phase 1 — drill runs ───────────────────────────────────

const DRILL_KEYS = {
  runs: ['system-backup', 'dr-drill', 'runs'] as const,
  summary: ['system-backup', 'dr-drill', 'summary'] as const,
};

export function useDrDrillRuns() {
  return useQuery({
    queryKey: DRILL_KEYS.runs,
    queryFn: () => apiFetch<ApiEnvelope<DrDrillRun[]>>('/api/v1/system-backup/dr-drill/runs')
      .then((r) => r.data),
    refetchInterval: 60_000,
  });
}

export function useDrDrillSummary() {
  return useQuery({
    queryKey: DRILL_KEYS.summary,
    queryFn: () => apiFetch<ApiEnvelope<DrDrillSummary>>('/api/v1/system-backup/dr-drill/summary')
      .then((r) => r.data),
    refetchInterval: 60_000,
  });
}
