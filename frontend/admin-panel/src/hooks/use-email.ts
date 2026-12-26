import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  ApiEnvelope,
  CreateImapSyncJobRequest,
  CreateLoginPasswordRequest,
  CreateLoginPasswordResult,
  DkimStatusResponse,
  EmailAliasResponse,
  EmailDomainResponse,
  ImapSyncJobResponse,
  LoginPassword,
  MailboxResponse,
  SmtpRelayResponse,
  SmtpRelayTestResponse,
  WebmailTokenResponse,
} from '@insula/api-contracts';
import { apiFetch } from '@/lib/api-client';

export type ImapSyncJob = ImapSyncJobResponse;

// ─── Email Domains ───

export function useAdminEmailDomains() {
  return useQuery({
    queryKey: ['admin-email-domains'],
    queryFn: () => apiFetch<ApiEnvelope<readonly EmailDomainResponse[]>>('/api/v1/admin/email/domains'),
  });
}

export function useEmailDomains(tenantId?: string) {
  return useQuery({
    queryKey: ['email-domains', tenantId],
    queryFn: () => apiFetch<ApiEnvelope<readonly EmailDomainResponse[]>>(`/api/v1/tenants/${tenantId}/email/domains`),
    enabled: !!tenantId,
  });
}

export function useEnableEmailDomain(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ domainId, input }: { domainId: string; input: Record<string, unknown> }) =>
      apiFetch<ApiEnvelope<EmailDomainResponse>>(`/api/v1/tenants/${tenantId}/email/domains/${domainId}/enable`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['email-domains', tenantId] });
      // These operations write or remove dns_records rows server-side, so the
      // domain's DNS Records list is stale the moment they succeed. Without this
      // the new records only appear after a full page reload.
      qc.invalidateQueries({ queryKey: ['dns-records'] });
      qc.invalidateQueries({ queryKey: ['admin-email-domains'] });
    },
  });
}

export function useDisableEmailDomain(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domainId: string) =>
      apiFetch<void>(`/api/v1/tenants/${tenantId}/email/domains/${domainId}/disable`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['email-domains', tenantId] });
      qc.invalidateQueries({ queryKey: ['dns-records'] });
      qc.invalidateQueries({ queryKey: ['admin-email-domains'] });
    },
  });
}

export function useUpdateEmailDomain(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ domainId, input }: { domainId: string; input: Record<string, unknown> }) =>
      apiFetch<ApiEnvelope<EmailDomainResponse>>(`/api/v1/tenants/${tenantId}/email/domains/${domainId}`, {
        method: 'PATCH', body: JSON.stringify(input),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['email-domains', tenantId] });
      qc.invalidateQueries({ queryKey: ['admin-email-domains'] });
    },
  });
}

// ─── Mailboxes ───

export function useMailboxes(tenantId?: string) {
  return useQuery({
    queryKey: ['mailboxes', tenantId],
    queryFn: () => apiFetch<ApiEnvelope<readonly MailboxResponse[]>>(`/api/v1/tenants/${tenantId}/mailboxes`),
    enabled: !!tenantId,
  });
}

export function useCreateMailbox(tenantId: string, emailDomainId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<ApiEnvelope<MailboxResponse>>(`/api/v1/tenants/${tenantId}/email/domains/${emailDomainId}/mailboxes`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] }),
  });
}

export function useUpdateMailbox(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Record<string, unknown> }) =>
      apiFetch<ApiEnvelope<MailboxResponse>>(`/api/v1/tenants/${tenantId}/mailboxes/${id}`, {
        method: 'PATCH', body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] }),
  });
}

export function useDeleteMailbox(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/v1/tenants/${tenantId}/mailboxes/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] }),
  });
}

// ─── Email Aliases ───

export function useEmailAliases(tenantId?: string) {
  return useQuery({
    queryKey: ['email-aliases', tenantId],
    queryFn: () => apiFetch<ApiEnvelope<readonly EmailAliasResponse[]>>(`/api/v1/tenants/${tenantId}/email/aliases`),
    enabled: !!tenantId,
  });
}

export function useCreateEmailAlias(tenantId: string, emailDomainId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<ApiEnvelope<EmailAliasResponse>>(`/api/v1/tenants/${tenantId}/email/domains/${emailDomainId}/aliases`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-aliases', tenantId] }),
  });
}

export function useDeleteEmailAlias(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/v1/tenants/${tenantId}/email/aliases/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-aliases', tenantId] }),
  });
}

// ─── SMTP Relay ───

export function useSmtpRelays() {
  return useQuery({
    queryKey: ['smtp-relays'],
    queryFn: () => apiFetch<ApiEnvelope<readonly SmtpRelayResponse[]>>('/api/v1/admin/email/smtp-relays'),
  });
}

export function useCreateSmtpRelay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<ApiEnvelope<SmtpRelayResponse>>('/api/v1/admin/email/smtp-relays', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['smtp-relays'] }),
  });
}

export function useDeleteSmtpRelay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/v1/admin/email/smtp-relays/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['smtp-relays'] }),
  });
}

export function useTestSmtpRelay() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<ApiEnvelope<SmtpRelayTestResponse>>(`/api/v1/admin/email/smtp-relays/${id}/test`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['smtp-relays'] }),
  });
}

// ─── Webmail Token ───

export function useWebmailToken() {
  return useMutation({
    mutationFn: (mailboxId: string) =>
      apiFetch<ApiEnvelope<WebmailTokenResponse>>('/api/v1/email/webmail-token', {
        method: 'POST', body: JSON.stringify({ mailbox_id: mailboxId }),
      }),
  });
}

export function useAccessibleMailboxes() {
  return useQuery({
    queryKey: ['accessible-mailboxes'],
    queryFn: () => apiFetch<ApiEnvelope<readonly MailboxResponse[]>>('/api/v1/email/accessible-mailboxes'),
  });
}

// ─── M12 — Read-only DKIM status via Stalwart JMAP ───

export function useDkimStatus(emailDomainId?: string) {
  return useQuery({
    queryKey: ['dkim-status', emailDomainId],
    queryFn: () =>
      apiFetch<ApiEnvelope<DkimStatusResponse>>(`/api/v1/admin/email/domains/${emailDomainId}/dkim-status`),
    enabled: !!emailDomainId,
    staleTime: 30_000, // 30 s — zone file doesn't change that fast
  });
}

// mail-submit (PHP sendmail-compat credentials) removed — see CHANGELOG.

// ─── Phase 3 T2.1 — IMAPSync job runner ───

/** Wire shape from @insula/api-contracts. */
type CreateImapSyncJobInput = CreateImapSyncJobRequest;

export function useImapSyncJobs(tenantId?: string) {
  return useQuery({
    queryKey: ['imapsync-jobs', tenantId],
    queryFn: () =>
      apiFetch<{ data: readonly ImapSyncJob[] }>(`/api/v1/tenants/${tenantId}/mail/imapsync`),
    enabled: !!tenantId,
    // Poll while running so the UI shows progress without manual refresh.
    refetchInterval: (query) => {
      const data = query.state.data as { data?: readonly ImapSyncJob[] } | undefined;
      const hasRunning = data?.data?.some(
        (j) => j.status === 'running' || j.status === 'pending',
      );
      return hasRunning ? 5000 : false;
    },
  });
}

export function useCreateImapSyncJob(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateImapSyncJobInput) =>
      apiFetch<{ data: ImapSyncJob }>(`/api/v1/tenants/${tenantId}/mail/imapsync`, {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['imapsync-jobs', tenantId] }),
  });
}

export function useCancelImapSyncJob(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) =>
      apiFetch<{ data: { id: string; status: string } }>(
        `/api/v1/tenants/${tenantId}/mail/imapsync/${jobId}`,
        { method: 'DELETE' },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['imapsync-jobs', tenantId] }),
  });
}

// ─── Login passwords (Stalwart app passwords) — admin/support, cross-tenant ──
//
// Backed by /admin/mailboxes/:mailboxId/login-passwords (ADR-049). The
// secret is server-generated, shown ONCE in the create response.

export type AdminLoginPassword = LoginPassword;
export type AdminCreateLoginPasswordResult = CreateLoginPasswordResult;

/** Wire shape from @insula/api-contracts. */
type AdminCreateLoginPasswordInput = CreateLoginPasswordRequest;

export function useAdminLoginPasswords(mailboxId?: string) {
  return useQuery({
    queryKey: ['admin-login-passwords', mailboxId],
    queryFn: () =>
      apiFetch<{ data: AdminLoginPassword[] }>(`/api/v1/admin/mailboxes/${mailboxId}/login-passwords`),
    enabled: !!mailboxId,
  });
}

export function useAdminCreateLoginPassword(mailboxId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: AdminCreateLoginPasswordInput) =>
      apiFetch<{ data: AdminCreateLoginPasswordResult }>(
        `/api/v1/admin/mailboxes/${mailboxId}/login-passwords`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-login-passwords', mailboxId] }),
  });
}

export function useAdminRevokeLoginPassword(mailboxId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (credentialId: string) =>
      apiFetch<void>(
        `/api/v1/admin/mailboxes/${mailboxId}/login-passwords/${credentialId}`,
        { method: 'DELETE' },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['admin-login-passwords', mailboxId] }),
  });
}
