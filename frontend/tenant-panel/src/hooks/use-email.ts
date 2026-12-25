import type { MailUsageResponse, MailDomainStatsResponse, MailDailyResponse, EmailConnectionInfo, CreateImapSyncJobRequest, UpdateImapSyncJobRequest, CreateLoginPasswordRequest, DkimKeysResponse, DkimPrivateKey, DkimRotateResult, MailDnsCheck, MailDnsRepairRequest, MailDnsRepairResult, WebmailTokenRequest } from '@insula/api-contracts';
export type { MailDnsCheck, MailDnsRepairResult } from '@insula/api-contracts';
export type { DkimKey, DkimPrivateKey, DkimRotateResult } from '@insula/api-contracts';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

export interface EmailDomain {
  readonly id: string;
  readonly domainId: string;
  readonly domainName: string;
  readonly enabled: number;
  readonly webmailEnabled?: number;
  // Round-4 Phase 2 — webmail provisioning lifecycle status.
  readonly webmailStatus?: 'pending' | 'ready' | 'ready_no_tls' | 'failed';
  readonly webmailStatusMessage?: string | null;
  readonly webmailStatusUpdatedAt?: string | null;
  readonly maxMailboxes: number;
  readonly maxQuotaMb: number;
  readonly mailboxCount?: number;
  readonly catchAllAddress?: string | null;
  readonly dnsMode?: string;
}

// ─── Email domain update (settings tab) ─────────────────────────────

export interface DnsRecordDisplay {
  readonly type: string;
  readonly name: string;
  readonly value: string;
  readonly ttl: number;
  readonly priority: number | null;
  // Round-3: `purpose` lets the UI distinguish webmail / dkim /
  // dmarc / mta_sts / srv / autoconfig rows without string-matching
  // on the record name.
  readonly purpose?: string;
}

export interface DnsRecordsResponse {
  readonly dnsMode: string;
  readonly manualRequired: boolean;
  readonly mailServerHostname: string;
  readonly records: readonly DnsRecordDisplay[];
}

export interface Mailbox {
  readonly id: string;
  readonly localPart: string;
  readonly fullAddress: string;
  readonly displayName: string | null;
  readonly quotaMb: number;
  readonly usedMb: number;
  readonly status: string;
  readonly mailboxType: string;
  readonly forwardingAddresses?: readonly string[] | null;
  /** Enabled per-mailbox alias addresses (filled on list responses). */
  readonly aliases?: readonly string[];
  readonly autoReply: number;
  readonly autoReplySubject?: string | null;
  readonly autoReplyBody?: string | null;
  readonly createdAt: string;
}

export interface MailboxAlias {
  readonly id: string;
  readonly mailboxId: string;
  readonly localPart: string;
  readonly fullAddress: string;
  readonly enabled: number;
}

export interface EmailAlias {
  readonly id: string;
  readonly sourceAddress: string;
  readonly destinationAddresses: readonly string[];
  readonly enabled: number;
  /** Stalwart MailingList id — null while unprovisioned (domain not
   *  enabled on the mail server yet). */
  readonly stalwartListId?: string | null;
}

interface DomainsResponse { readonly data: readonly EmailDomain[] }
interface MailboxesResponse { readonly data: readonly Mailbox[] }
interface MailboxResponse { readonly data: Mailbox }
interface AliasesResponse { readonly data: readonly EmailAlias[] }
interface AliasResponse { readonly data: EmailAlias }
interface WebmailTokenResponse {
  readonly data: {
    token: string;
    mailbox: string;
    webmailUrl: string;
    /**
     * Engine that minted this token. Roundcube is the historic
     * default; Bulwark adds JMAP-native UI (ADR-039). The URL is
     * already engine-shaped — the tenant just window.open()s it.
     */
    engine: 'roundcube' | 'bulwark';
  };
}

export function useEmailDomains(tenantId?: string) {
  return useQuery({
    queryKey: ['email-domains', tenantId],
    queryFn: () => apiFetch<DomainsResponse>(`/api/v1/tenants/${tenantId}/email/domains`),
    enabled: !!tenantId,
  });
}

export function useEnableEmailDomain(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ domainId, input }: { domainId: string; input: Record<string, unknown> }) =>
      apiFetch(`/api/v1/tenants/${tenantId}/email/domains/${domainId}/enable`, { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['email-domains', tenantId] });
      // These operations write or remove dns_records rows server-side, so the
      // domain's DNS Records list is stale the moment they succeed. Without this
      // the new records only appear after a full page reload.
      qc.invalidateQueries({ queryKey: ['dns-records'] });
      qc.invalidateQueries({ queryKey: ['mailbox-usage', tenantId] });
    },
  });
}

export function useUpdateEmailDomain(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ domainId, input }: { domainId: string; input: Record<string, unknown> }) =>
      apiFetch(`/api/v1/tenants/${tenantId}/email/domains/${domainId}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-domains', tenantId] }),
  });
}

// Round-4 Phase 1: disable preview + mutation
//
// `useEmailDomainDisablePreview(tenantId, domainId, enabled)` is
// guarded by an `enabled` flag so the modal only fetches when open.
// `useDisableEmailDomain(tenantId)` invalidates email-domains,
// mailboxes, mailbox-usage, and email-aliases on success.
//
// Review HIGH-5: type imported from @insula/api-contracts —
// the local interface that previously lived here was a duplicate
// and violated the project's single-source-of-truth rule.
export type { EmailDomainDisablePreview } from '@insula/api-contracts';
import type { EmailDomainDisablePreview } from '@insula/api-contracts';

export function useEmailDomainDisablePreview(
  tenantId: string | undefined,
  domainId: string | undefined,
  enabled: boolean,
) {
  return useQuery({
    queryKey: ['email-domain-disable-preview', tenantId, domainId],
    queryFn: () =>
      apiFetch<{ data: EmailDomainDisablePreview }>(
        `/api/v1/tenants/${tenantId}/email/domains/${domainId}/disable-preview`,
      ),
    enabled: enabled && Boolean(tenantId && domainId),
    staleTime: 0,
  });
}

export function useDisableEmailDomain(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (domainId: string) =>
      apiFetch<void>(
        `/api/v1/tenants/${tenantId}/email/domains/${domainId}/disable`,
        { method: 'DELETE' },
      ),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['email-domains', tenantId] });
      qc.invalidateQueries({ queryKey: ['dns-records'] });
      qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] });
      qc.invalidateQueries({ queryKey: ['email-aliases', tenantId] });
      qc.invalidateQueries({ queryKey: ['mailbox-usage', tenantId] });
    },
  });
}

/**
 * Server hostname, port table and webmail entry points for one email domain —
 * what the "How to connect to your email accounts" guide renders. Cached for a
 * while: the values change only when an operator edits platform settings.
 */
export function useEmailConnectionInfo(tenantId?: string, domainId?: string) {
  return useQuery({
    queryKey: ['email-connection-info', tenantId, domainId],
    queryFn: () =>
      apiFetch<{ data: EmailConnectionInfo }>(
        `/api/v1/tenants/${tenantId}/email/domains/${domainId}/connection-info`,
      ),
    enabled: !!tenantId && !!domainId,
    staleTime: 5 * 60 * 1000,
  });
}

/** The live zone against the platform's mail records (only where the platform hosts the zone). */
export function useEmailDomainDnsCheck(tenantId?: string, domainId?: string) {
  return useQuery({
    queryKey: ['email-domain-dns-check', tenantId, domainId],
    queryFn: () =>
      apiFetch<{ data: MailDnsCheck }>(
        `/api/v1/tenants/${tenantId}/email/domains/${domainId}/dns-check`,
      ),
    enabled: !!tenantId && !!domainId,
    staleTime: 30_000,
  });
}

/** "Re-create mail records": publish the missing ones, remove the conflicting ones. */
export function useRepairEmailDomainDns(tenantId?: string, domainId?: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: MailDnsRepairRequest) =>
      apiFetch<{ data: MailDnsRepairResult }>(
        `/api/v1/tenants/${tenantId}/email/domains/${domainId}/dns-records/repair`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    onSuccess: (res) => {
      queryClient.setQueryData(['email-domain-dns-check', tenantId, domainId], { data: res.data.check });
      void queryClient.invalidateQueries({ queryKey: ['email-domain-dns-records', tenantId, domainId] });
      void queryClient.invalidateQueries({ queryKey: ['dns-records', tenantId, domainId] });
      // The DMARC policy buttons read the `_dmarc` rows the repair settles.
      void queryClient.invalidateQueries({ queryKey: ['tenant-dmarc', tenantId] });
    },
  });
}

export function useEmailDomainDnsRecords(tenantId?: string, domainId?: string) {
  return useQuery({
    queryKey: ['email-domain-dns-records', tenantId, domainId],
    queryFn: () =>
      apiFetch<{ data: DnsRecordsResponse }>(
        `/api/v1/tenants/${tenantId}/email/domains/${domainId}/dns-records`,
      ),
    enabled: !!tenantId && !!domainId,
  });
}

// Round-4 Phase 1: optional emailDomainId scopes the query to a
// specific domain. The backend route at
// `GET /tenants/:tenantId/mailboxes` already accepts this filter
// via ?email_domain_id=. Cache key includes the filter so different
// domains do not collide.
export function useMailboxes(tenantId?: string, emailDomainId?: string) {
  return useQuery({
    queryKey: ['mailboxes', tenantId, emailDomainId ?? null],
    queryFn: () => {
      const url = emailDomainId
        ? `/api/v1/tenants/${tenantId}/mailboxes?email_domain_id=${encodeURIComponent(emailDomainId)}`
        : `/api/v1/tenants/${tenantId}/mailboxes`;
      return apiFetch<MailboxesResponse>(url);
    },
    enabled: !!tenantId,
  });
}

// Create returns the mailbox + the auto-issued first login password
// (secret shown ONCE), or null when the domain isn't provisioned yet.
export interface CreateMailboxResult extends Mailbox {
  readonly initialLoginPassword: CreateLoginPasswordResult | null;
}

export function useCreateMailbox(tenantId: string, emailDomainId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<{ data: CreateMailboxResult }>(`/api/v1/tenants/${tenantId}/email/domains/${emailDomainId}/mailboxes`, { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] });
      qc.invalidateQueries({ queryKey: ['mailbox-usage', tenantId] });
    },
  });
}

export function useUpdateMailbox(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Record<string, unknown> }) =>
      apiFetch<MailboxResponse>(`/api/v1/tenants/${tenantId}/mailboxes/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] }),
  });
}

export function useDeleteMailbox(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/v1/tenants/${tenantId}/mailboxes/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] });
      qc.invalidateQueries({ queryKey: ['mailbox-usage', tenantId] });
    },
  });
}

// ─── Login passwords (Stalwart app passwords) — per mailbox ──────────
//
// The human-facing credential set for a mailbox (ADR-049). The secret is
// server-generated and shown ONCE in the create response; the list never
// carries it.

export type { LoginPassword, CreateLoginPasswordResult } from '@insula/api-contracts';
import type { LoginPassword, CreateLoginPasswordResult } from '@insula/api-contracts';

/** Wire shape from @insula/api-contracts. */
type CreateLoginPasswordInput = CreateLoginPasswordRequest;

export function useLoginPasswords(tenantId: string, mailboxId?: string) {
  return useQuery({
    queryKey: ['login-passwords', tenantId, mailboxId],
    queryFn: () =>
      apiFetch<{ data: LoginPassword[] }>(
        `/api/v1/tenants/${tenantId}/mailboxes/${mailboxId}/login-passwords`,
      ),
    enabled: !!tenantId && !!mailboxId,
  });
}

export function useCreateLoginPassword(tenantId: string, mailboxId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateLoginPasswordInput) =>
      apiFetch<{ data: CreateLoginPasswordResult }>(
        `/api/v1/tenants/${tenantId}/mailboxes/${mailboxId}/login-passwords`,
        { method: 'POST', body: JSON.stringify(input) },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['login-passwords', tenantId, mailboxId] }),
  });
}

export function useRevokeLoginPassword(tenantId: string, mailboxId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (credentialId: string) =>
      apiFetch<void>(
        `/api/v1/tenants/${tenantId}/mailboxes/${mailboxId}/login-passwords/${credentialId}`,
        { method: 'DELETE' },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['login-passwords', tenantId, mailboxId] }),
  });
}

// Round-4 Phase 1: optional emailDomainId scopes the query.
export function useEmailAliases(tenantId?: string, emailDomainId?: string) {
  return useQuery({
    queryKey: ['email-aliases', tenantId, emailDomainId ?? null],
    queryFn: () => {
      const url = emailDomainId
        ? `/api/v1/tenants/${tenantId}/email/aliases?email_domain_id=${encodeURIComponent(emailDomainId)}`
        : `/api/v1/tenants/${tenantId}/email/aliases`;
      return apiFetch<AliasesResponse>(url);
    },
    enabled: !!tenantId,
  });
}

export function useCreateEmailAlias(tenantId: string, emailDomainId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: Record<string, unknown>) =>
      apiFetch<AliasResponse>(`/api/v1/tenants/${tenantId}/email/domains/${emailDomainId}/aliases`, { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-aliases', tenantId] }),
  });
}

export function useUpdateEmailAlias(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, input }: { id: string; input: Record<string, unknown> }) =>
      apiFetch<AliasResponse>(`/api/v1/tenants/${tenantId}/email/aliases/${id}`, { method: 'PATCH', body: JSON.stringify(input) }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-aliases', tenantId] }),
  });
}

export function useDeleteEmailAlias(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<void>(`/api/v1/tenants/${tenantId}/email/aliases/${id}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['email-aliases', tenantId] }),
  });
}

// ── Per-mailbox aliases (alternate receive+send-as addresses) ────────────────
// Distinct from the MailingList-backed "mailing lists" above: an alias is
// attached to ONE mailbox, delivers into it, and the mailbox can reply AS
// the alias. Mutations also invalidate the mailboxes list — its rows carry
// the enabled alias addresses.

interface MailboxAliasesResponse { readonly data: readonly MailboxAlias[] }
interface MailboxAliasResponse { readonly data: MailboxAlias }

export function useMailboxAliases(tenantId?: string, mailboxId?: string) {
  return useQuery({
    queryKey: ['mailbox-aliases', tenantId, mailboxId ?? null],
    queryFn: () =>
      apiFetch<MailboxAliasesResponse>(
        `/api/v1/tenants/${tenantId}/email/mailbox-aliases?mailbox_id=${encodeURIComponent(mailboxId ?? '')}`,
      ),
    enabled: !!tenantId && !!mailboxId,
  });
}

export function useCreateMailboxAlias(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ mailboxId, localPart }: { mailboxId: string; localPart: string }) =>
      apiFetch<MailboxAliasResponse>(
        `/api/v1/tenants/${tenantId}/email/mailboxes/${mailboxId}/aliases`,
        { method: 'POST', body: JSON.stringify({ local_part: localPart }) },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mailbox-aliases', tenantId] });
      void qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] });
    },
  });
}

export function useUpdateMailboxAlias(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, enabled }: { id: string; enabled: boolean }) =>
      apiFetch<MailboxAliasResponse>(
        `/api/v1/tenants/${tenantId}/email/mailbox-aliases/${id}`,
        { method: 'PATCH', body: JSON.stringify({ enabled }) },
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mailbox-aliases', tenantId] });
      void qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] });
    },
  });
}

export function useDeleteMailboxAlias(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) =>
      apiFetch<void>(`/api/v1/tenants/${tenantId}/email/mailbox-aliases/${id}`, { method: 'DELETE' }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['mailbox-aliases', tenantId] });
      void qc.invalidateQueries({ queryKey: ['mailboxes', tenantId] });
    },
  });
}

export interface WebmailTokenArgs {
  mailboxId: string;
  /**
   * Optional engine override. When unset the backend uses the platform's
   * default engine (Bulwark unless an operator chose Roundcube).
   */
  engine?: WebmailTokenRequest['engine'];
}

export function useWebmailToken() {
  return useMutation({
    mutationFn: (input: string | WebmailTokenArgs) => {
      const args: WebmailTokenArgs = typeof input === 'string' ? { mailboxId: input } : input;
      const body: WebmailTokenRequest = {
        mailbox_id: args.mailboxId,
        ...(args.engine ? { engine: args.engine } : {}),
      };
      return apiFetch<WebmailTokenResponse>('/api/v1/email/webmail-token', {
        method: 'POST',
        body: JSON.stringify(body),
      });
    },
  });
}

// ─── DKIM signing keys ─────────────────────────────────────────────
//
// Both routes take the EMAIL-DOMAIN id (`EmailDomain.id`), not the domain id
// the `/email/domains/:domainId/...` routes take. Passing the domain id made
// every rotation answer "Email domain not found".

interface DkimKeysEnvelope { readonly data: DkimKeysResponse }
interface DkimRotateEnvelope { readonly data: DkimRotateResult }

export function useDkimKeys(tenantId?: string, emailDomainId?: string) {
  return useQuery({
    queryKey: ['dkim-keys', tenantId, emailDomainId],
    queryFn: () =>
      apiFetch<DkimKeysEnvelope>(`/api/v1/tenants/${tenantId}/email-domains/${emailDomainId}/dkim/keys`),
    enabled: !!tenantId && !!emailDomainId,
  });
}

/**
 * The private key of the domain's signing selector. A plain call, not a query:
 * the key must not sit in the query cache, and the server answers
 * STEP_UP_REQUIRED until the person has confirmed it is them (useStepUpGate).
 */
export async function fetchDkimPrivateKey(tenantId: string, emailDomainId: string): Promise<DkimPrivateKey> {
  const res = await apiFetch<{ readonly data: DkimPrivateKey }>(
    `/api/v1/tenants/${tenantId}/email-domains/${emailDomainId}/dkim/private-key`,
  );
  return res.data;
}

export function useRotateDkimKey(tenantId: string, emailDomainId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () =>
      apiFetch<DkimRotateEnvelope>(`/api/v1/tenants/${tenantId}/email-domains/${emailDomainId}/dkim/rotate`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['dkim-keys', tenantId, emailDomainId] });
      // Rotation writes the new selector's TXT row: both the mail Settings
      // tab's record list and the domain's DNS page show it.
      qc.invalidateQueries({ queryKey: ['email-domain-dns-records', tenantId] });
      qc.invalidateQueries({ queryKey: ['dns-records'] });
    },
  });
}

// mail-submit (PHP sendmail-compat credentials) removed — see CHANGELOG.

// ─── Phase 3 T2.1 — IMAPSync job runner ───────────────────────────

export type ImapSyncJobStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ImapSyncJob {
  readonly id: string;
  readonly tenantId: string;
  readonly mailboxId: string;
  /** The LOCAL mailbox this job syncs into. Null if the mailbox row is gone. */
  readonly mailboxAddress: string | null;
  readonly sourceHost: string;
  readonly sourcePort: number;
  readonly sourceUsername: string;
  readonly sourceSsl: boolean;
  readonly options: Record<string, unknown>;
  readonly status: ImapSyncJobStatus;
  readonly k8sJobName: string | null;
  readonly k8sNamespace: string;
  readonly logTail: string | null;
  readonly errorMessage: string | null;
  // Round-4 Phase 3: progress tracking columns. Reconciler updates
  // these on every tick while a job is running. Required-nullable
  // to match @insula/api-contracts (review HIGH-1 fix).
  readonly messagesTotal: number | null;
  readonly messagesTransferred: number | null;
  readonly currentFolder: string | null;
  /** One-line outcome for a finished job; null while running. */
  readonly summary: string | null;
  readonly lastProgressAt: string | null;
  // IMAP Phase 3: pod-level observability from migration 0023.
  // `podPhase` is the K8s Pod phase (Pending / Running / etc.);
  // `podMessage` is the condition message when the pod is stuck
  // (FailedScheduling, ImagePullBackOff). Null until the
  // reconciler sees the pod.
  readonly podPhase: string | null;
  readonly podMessage: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Wire shape from @insula/api-contracts. */
type CreateImapSyncJobInput = CreateImapSyncJobRequest;

export function useImapSyncJobs(tenantId?: string) {
  return useQuery({
    queryKey: ['imapsync-jobs', tenantId],
    queryFn: () =>
      apiFetch<{ data: readonly ImapSyncJob[] }>(`/api/v1/tenants/${tenantId}/mail/imapsync`),
    enabled: !!tenantId,
    // TanStack v5 infers the callback parameter as Query<TData,...>,
    // so query.state.data is already typed as the queryFn return
    // type. No cast needed — letting TypeScript keep the inference
    // means a future envelope rename will be caught at compile time.
    refetchInterval: (query) => {
      const hasRunning = query.state.data?.data?.some(
        (j) => j.status === 'running' || j.status === 'pending',
      );
      return hasRunning ? 10_000 : false;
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

// Round-4 Phase 1: purge a TERMINAL job row. The backend route
// `DELETE /tenants/:cid/mail/imapsync/:jobId/purge` 409s on active
// jobs and 204s on terminal — wraps service.deleteTerminalJob.
export function usePurgeImapSyncJob(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) =>
      apiFetch<void>(
        `/api/v1/tenants/${tenantId}/mail/imapsync/${jobId}/purge`,
        { method: 'DELETE' },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['imapsync-jobs', tenantId] }),
  });
}

// Re-sync a terminal job. Resets the existing row in-place and
// creates a new K8s Job. Returns the same job with status=running.
export function useResyncImapSyncJob(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) =>
      apiFetch<{ data: ImapSyncJob }>(
        `/api/v1/tenants/${tenantId}/mail/imapsync/${jobId}/resync`,
        { method: 'POST' },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['imapsync-jobs', tenantId] }),
  });
}

/** Wire shape from @insula/api-contracts. */
type UpdateImapSyncJobInput = UpdateImapSyncJobRequest;

// Update source settings on a terminal (non-running) job.
export function useUpdateImapSyncJob(tenantId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ jobId, input }: { jobId: string; input: UpdateImapSyncJobInput }) =>
      apiFetch<{ data: ImapSyncJob }>(
        `/api/v1/tenants/${tenantId}/mail/imapsync/${jobId}`,
        { method: 'PATCH', body: JSON.stringify(input) },
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['imapsync-jobs', tenantId] }),
  });
}

// ─── Rate limit inspection (Round B) ─────────────────────────────

// R6 PR 1: superset response — hourly/daily windows resolve through
// the hosting plan; legacy limitPerHour/source keys are kept by the API.
export interface RateLimitInfo {
  readonly limitPerHour: number;
  readonly source: 'tenant_override' | 'platform_default' | 'hardcoded_default' | 'suspended';
  readonly suspended: boolean;
  readonly hourly?: { readonly limit: number; readonly source: string };
  readonly daily?: { readonly limit: number; readonly source: string };
  readonly outboundSuspended?: boolean;
  readonly planCode?: string | null;
}

export function useMailRateLimit(tenantId?: string) {
  return useQuery({
    queryKey: ['mail-rate-limit', tenantId],
    queryFn: () =>
      apiFetch<{ data: RateLimitInfo }>(`/api/v1/tenants/${tenantId}/mail/rate-limit`),
    enabled: !!tenantId,
  });
}

// R6 PR 2: current-hour/day send usage vs the effective limits.
// Shape lives in @insula/api-contracts (single source of truth).
export type MailUsageInfo = MailUsageResponse;

export function useMailUsage(tenantId?: string) {
  return useQuery({
    queryKey: ['mail-usage', tenantId],
    queryFn: () =>
      apiFetch<{ data: MailUsageResponse }>(`/api/v1/tenants/${tenantId}/mail/usage`),
    enabled: !!tenantId,
    refetchInterval: 60_000,
  });
}

/** One sending domain's mail per UTC day, last 14 days — Email → Statistics' chart. */
export function useMailDaily(tenantId?: string, domain?: string) {
  return useQuery({
    queryKey: ['mail-daily', tenantId, domain],
    queryFn: () =>
      apiFetch<{ data: MailDailyResponse }>(`/api/v1/tenants/${tenantId}/mail/daily?domain=${encodeURIComponent(domain ?? '')}`),
    enabled: !!tenantId && !!domain,
    refetchInterval: 60_000,
  });
}

/** Outbound mail per domain, rolling 24 hours and 7 days — Email → Statistics. */
export function useMailDomainStats(tenantId?: string) {
  return useQuery({
    queryKey: ['mail-domain-stats', tenantId],
    queryFn: () =>
      apiFetch<{ data: MailDomainStatsResponse }>(`/api/v1/tenants/${tenantId}/mail/domain-stats`),
    enabled: !!tenantId,
    refetchInterval: 60_000,
  });
}

// ─── Mailbox usage / plan limit (Phase 4/5 round 2) ──────────────

export interface MailboxUsageInfo {
  readonly limit: number;
  readonly current: number;
  readonly remaining: number;
  readonly source: 'plan' | 'tenant_override';
  // Per-mailbox size cap (MB) — defaults + bounds the quota field.
  readonly maxMailboxSizeMb: number;
  readonly maxMailboxSizeSource: 'plan' | 'tenant_override';
}

export function useMailboxUsage(tenantId?: string) {
  return useQuery({
    queryKey: ['mailbox-usage', tenantId],
    queryFn: () =>
      apiFetch<{ data: MailboxUsageInfo }>(
        `/api/v1/tenants/${tenantId}/mail/mailbox-usage`,
      ),
    enabled: !!tenantId,
  });
}
