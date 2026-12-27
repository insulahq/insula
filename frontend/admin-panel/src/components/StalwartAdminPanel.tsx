import { useState } from 'react';
import {
  Server,
  Eye,
  EyeOff,
  Copy,
  Check,
  ExternalLink,
  RefreshCw,
  Loader2,
  AlertTriangle,
  Info,
  Mail,
  X,
} from 'lucide-react';
import {
  useStalwartCredentials,
  useRotateStalwartPassword,
  useRotateWebmailMasterPassword,
} from '@/hooks/use-stalwart';
import { config } from '@/lib/runtime-config';
import { usePlatformUrls, resolveStalwartAdminUrl } from '@/hooks/use-platform-urls';

/**
 * Admin panel controls for the Stalwart mail-server.
 *
 *  • SHOW STALWART CREDENTIALS — reveals username + password (click to copy)
 *  • OPEN STALWART             — opens the Stalwart web-admin in a modal
 *                                iframe whose src is the dedicated
 *                                stalwart.${DOMAIN} subdomain (resolved via
 *                                /api/v1/admin/platform-urls). The subdomain
 *                                is gated by ingress auth_request which
 *                                validates the platform_session cookie set
 *                                with Domain=.${APEX} so SSO is automatic.
 *                                Sub-path embedding (`/__stalwart/`) is NOT
 *                                viable because Stalwart 0.16's bundled
 *                                WebUI uses root-relative asset URLs.
 *  • ROTATE PASSWORD           — confirmation modal → rotate endpoint
 *                                (in-flight via JMAP — no Stalwart restart)
 */
export default function StalwartAdminPanel() {
  const [revealed, setRevealed] = useState(false);
  const [showIframe, setShowIframe] = useState(false);
  const [confirmRotate, setConfirmRotate] = useState(false);
  const [confirmWebmailRotate, setConfirmWebmailRotate] = useState(false);
  // After webmail rotation succeeds the cleartext is shown ONCE in a
  // copy-able panel — Roundcube reads it from a Secret-mounted env var
  // so this is the only chance the operator has to capture it before
  // it's only readable via `kubectl get secret`. Clears on dismiss.
  const [revealedWebmailMaster, setRevealedWebmailMaster] = useState<{
    username: string;
    password: string;
  } | null>(null);
  // (Phase 2A.C): captured from the rotation response so the UI
  // can show "N pods recycled" or "recycle failed" without operators having
  // to grep platform-api logs. null when the last rotation didn't recycle
  // (webmail-master path) OR no rotation has happened in this session yet.
  const [lastRecycle, setLastRecycle] = useState<{
    deletedCount: number;
    errors: readonly string[];
  } | null>(null);

  const creds = useStalwartCredentials(revealed);
  const rotate = useRotateStalwartPassword();
  const rotateWebmail = useRotateWebmailMasterPassword();
  const { data: urls, isLoading: urlsLoading } = usePlatformUrls();
  const stalwartUrl = resolveStalwartAdminUrl(urls) || config.STALWART_ADMIN_URL || '';
  const canOpen = !urlsLoading && stalwartUrl !== '';

  return (
    <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm p-5 space-y-4">
      <div className="flex items-center gap-3">
        <Server size={20} className="text-gray-700 dark:text-gray-300" />
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Stalwart Mail Server</h2>
      </div>

      <p className="text-sm text-gray-600 dark:text-gray-400">
        Manage the Stalwart mail server via its built-in admin UI. The UI is
        not exposed publicly — it is served through the admin panel origin,
        so only authenticated platform admins can reach it.
      </p>

      <div
        role="note"
        data-testid="stalwart-jmap-directory-note"
        className="flex items-start gap-2.5 rounded-lg border border-blue-200 dark:border-blue-900/50 bg-blue-50 dark:bg-blue-900/20 px-3 py-2.5 text-sm text-blue-900 dark:text-blue-200"
      >
        <Info size={16} className="mt-0.5 shrink-0 text-blue-600 dark:text-blue-300" />
        <div>
          <p>
            Platform mailboxes and domains are{' '}
            <strong>JMAP-provisioned</strong> and appear natively in
            Stalwart&apos;s <em>Accounts</em> and <em>Domains</em> pages.
          </p>
          <p className="mt-1 text-blue-800 dark:text-blue-300">
            Use this admin panel for per-tenant mailboxes and domains. Use the
            Stalwart UI for operational mail-server config (spam scoring, DNSBL,
            TLS, ACLs, queue inspection).
          </p>
        </div>
      </div>

      <div className="flex flex-wrap gap-3">
        <button
          type="button"
          onClick={() => setRevealed((v) => !v)}
          data-testid="stalwart-show-credentials"
          className="inline-flex items-center gap-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 shadow-sm hover:bg-gray-50 dark:hover:bg-gray-800"
        >
          {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
          {revealed ? 'Hide credentials' : 'Show Stalwart credentials'}
        </button>

        <button
          type="button"
          onClick={() => setShowIframe(true)}
          disabled={!canOpen}
          data-testid="stalwart-open"
          title={canOpen ? 'Open Stalwart admin in modal iframe' : 'Resolving Stalwart admin URL…'}
          className="inline-flex items-center gap-2 rounded-lg border border-brand-500 bg-brand-500 px-3 py-2 text-sm font-medium text-white shadow-sm hover:bg-brand-600 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {urlsLoading ? <Loader2 size={14} className="animate-spin" /> : <ExternalLink size={14} />}
          Open Stalwart
        </button>
        {canOpen ? (
          <a
            href={stalwartUrl}
            target="_blank"
            rel="noreferrer noopener"
            data-testid="stalwart-open-tab"
            className="inline-flex items-center gap-2 rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 shadow-sm hover:bg-gray-50 dark:hover:bg-gray-800"
          >
            <ExternalLink size={14} /> Open in new tab
          </a>
        ) : null}

        <button
          type="button"
          onClick={() => setConfirmRotate(true)}
          data-testid="stalwart-rotate"
          className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/30 dark:border-amber-700 px-3 py-2 text-sm font-medium text-amber-800 dark:text-amber-200 shadow-sm hover:bg-amber-100 dark:hover:bg-amber-900/50"
        >
          <RefreshCw size={14} /> Rotate admin password
        </button>

        <button
          type="button"
          onClick={() => setConfirmWebmailRotate(true)}
          data-testid="stalwart-rotate-webmail-master"
          title="Rotate the master credential the webmail uses to sign users in"
          className="inline-flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 dark:bg-amber-900/30 dark:border-amber-700 px-3 py-2 text-sm font-medium text-amber-800 dark:text-amber-200 shadow-sm hover:bg-amber-100 dark:hover:bg-amber-900/50"
        >
          <Mail size={14} /> Rotate webmail master password
        </button>
      </div>

      {revealed && (
        <CredentialsReveal
          loading={creds.isLoading}
          error={creds.error}
          username={creds.data?.data.username}
          password={creds.data?.data.password}
        />
      )}

      {showIframe && canOpen && (
        <StalwartIframeModal url={stalwartUrl} onClose={() => setShowIframe(false)} />
      )}

      {confirmRotate && (
        <RotateConfirmModal
          pending={rotate.isPending}
          error={rotate.error}
          onClose={() => {
            if (!rotate.isPending) {
              setConfirmRotate(false);
              rotate.reset();
            }
          }}
          onConfirm={async () => {
            try {
              const resp = await rotate.mutateAsync();
              setConfirmRotate(false);
              rotate.reset();
              setRevealed(true);
              // If the Stalwart iframe was open, close it — its cached
              // SPA state references the old token and will not pick up
              // the rotated password without a clean reload.
              setShowIframe(false);
              // Phase 2A.C: capture recycle outcome (may be null when the
              // backend version is older and doesn't include the field).
              setLastRecycle(resp.data.recycleResult
                ? { deletedCount: resp.data.recycleResult.deletedCount, errors: resp.data.recycleResult.errors }
                : null);
            } catch {
              // error state is surfaced via rotate.error
            }
          }}
        />
      )}

      {lastRecycle && (
        <RecycleResultBanner
          deletedCount={lastRecycle.deletedCount}
          errors={lastRecycle.errors}
          onDismiss={() => setLastRecycle(null)}
        />
      )}

      {confirmWebmailRotate && (
        <RotateWebmailMasterConfirmModal
          pending={rotateWebmail.isPending}
          error={rotateWebmail.error}
          onClose={() => {
            if (!rotateWebmail.isPending) {
              setConfirmWebmailRotate(false);
              rotateWebmail.reset();
            }
          }}
          onConfirm={async () => {
            try {
              const result = await rotateWebmail.mutateAsync();
              setRevealedWebmailMaster({
                username: result.data.username,
                password: result.data.password,
              });
              setConfirmWebmailRotate(false);
              rotateWebmail.reset();
            } catch {
              // surfaced via rotateWebmail.error
            }
          }}
        />
      )}

      {revealedWebmailMaster && (
        <WebmailMasterRevealCard
          username={revealedWebmailMaster.username}
          password={revealedWebmailMaster.password}
          onDismiss={() => setRevealedWebmailMaster(null)}
        />
      )}
    </div>
  );
}

interface CredentialsRevealProps {
  readonly loading: boolean;
  readonly error: unknown;
  readonly username: string | undefined;
  readonly password: string | undefined;
}

function CredentialsReveal({ loading, error, username, password }: CredentialsRevealProps) {
  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
        <Loader2 size={14} className="animate-spin" /> Loading credentials…
      </div>
    );
  }
  if (error || !username || !password) {
    return (
      <div className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 text-sm text-red-700 dark:text-red-300">
        Could not load Stalwart credentials. Check that STALWART_ADMIN_PASSWORD (or ADMIN_SECRET_PLAIN) is configured on the platform.
      </div>
    );
  }
  return (
    <div className="rounded-lg border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900 p-4 space-y-2">
      <CopyableField label="Username" value={username} testId="stalwart-username" />
      <CopyableField label="Password" value={password} testId="stalwart-password" mono />
    </div>
  );
}

interface CopyableFieldProps {
  readonly label: string;
  readonly value: string;
  readonly testId: string;
  readonly mono?: boolean;
}

function CopyableField({ label, value, testId, mono }: CopyableFieldProps) {
  const [copied, setCopied] = useState(false);
  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard API can fail on non-secure contexts — ignore silently
    }
  };
  return (
    <div className="flex items-center gap-3" data-testid={`${testId}-row`}>
      <span className="w-24 text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400">{label}</span>
      <code
        data-testid={testId}
        className={`flex-1 rounded bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 px-2 py-1 text-sm text-gray-800 dark:text-gray-200 ${mono ? 'font-mono' : ''} select-all`}
      >
        {value}
      </code>
      <button
        type="button"
        onClick={handleCopy}
        data-testid={`${testId}-copy`}
        className="inline-flex items-center gap-1 rounded-md border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-2 py-1 text-xs text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700"
      >
        {copied ? <Check size={12} className="text-green-600" /> : <Copy size={12} />}
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

interface StalwartIframeModalProps {
  readonly url: string;
  readonly onClose: () => void;
}

function StalwartIframeModal({ url, onClose }: StalwartIframeModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="stalwart-iframe-title"
      data-testid="stalwart-iframe-modal"
    >
      <div className="relative w-full max-w-[1400px] h-[90vh] bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700 overflow-hidden flex flex-col">
        <div className="flex items-center justify-between px-4 py-2 border-b border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-800">
          <h2 id="stalwart-iframe-title" className="flex items-center gap-2 text-sm font-semibold text-gray-700 dark:text-gray-200">
            <Server size={14} /> Stalwart Web Admin
          </h2>
          <button
            type="button"
            onClick={onClose}
            data-testid="stalwart-iframe-close"
            className="rounded-md p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700"
          >
            <X size={18} />
          </button>
        </div>
        <iframe
          // Dedicated subdomain gated by ingress auth_request — the
          // browser's platform_session cookie (Domain=.<apex>) authenticates
          // the whole SPA traffic, including WebSocket upgrades for live
          // metrics. First open still shows Stalwart's own login screen;
          // paste the credentials from "Show Stalwart credentials". Stalwart
          // stores its own token in localStorage under THIS origin, so
          // subsequent opens skip login until the token expires.
          src={url}
          title="Stalwart Web Admin"
          className="flex-1 w-full border-0 bg-white"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
          data-testid="stalwart-iframe"
        />
      </div>
    </div>
  );
}

interface RotateConfirmModalProps {
  readonly pending: boolean;
  readonly error: unknown;
  readonly onClose: () => void;
  readonly onConfirm: () => Promise<void>;
}

function RotateConfirmModal({ pending, error, onClose, onConfirm }: RotateConfirmModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      data-testid="stalwart-rotate-modal"
    >
      <div className="relative w-full max-w-md bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700 p-6 space-y-4">
        <div className="flex items-start gap-3">
          <div className="shrink-0 rounded-full bg-amber-100 dark:bg-amber-900/30 p-2">
            <AlertTriangle size={20} className="text-amber-600" />
          </div>
          <div className="flex-1">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
              Rotate Stalwart admin password?
            </h2>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
              This generates a new random password and updates it{' '}
              <strong>in-flight via JMAP</strong> — no Stalwart restart required.
              The{' '}
              <code className="rounded bg-gray-100 dark:bg-gray-800 px-1">stalwart-admin-creds</code>{' '}
              Kubernetes Secret is also patched; platform-api picks it up
              from its volume mount within ~60 s (no restart needed).
            </p>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
              The new password will be shown after rotation succeeds.
            </p>
          </div>
        </div>

        {error ? (
          <div className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-2 text-sm text-red-700 dark:text-red-300">
            {error instanceof Error ? error.message : 'Rotation failed — see server logs.'}
          </div>
        ) : null}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending}
            data-testid="stalwart-rotate-confirm"
            className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-sm font-semibold text-white shadow-sm hover:bg-amber-700 disabled:opacity-50"
          >
            {pending && <Loader2 size={14} className="animate-spin" />}
            {pending ? 'Rotating…' : 'Rotate password'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface RotateWebmailMasterConfirmModalProps {
  readonly pending: boolean;
  readonly error: unknown;
  readonly onClose: () => void;
  readonly onConfirm: () => Promise<void>;
}

function RotateWebmailMasterConfirmModal({
  pending,
  error,
  onClose,
  onConfirm,
}: RotateWebmailMasterConfirmModalProps) {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      data-testid="stalwart-rotate-webmail-master-modal"
    >
      <div className="relative w-full max-w-md bg-white dark:bg-gray-900 rounded-xl shadow-2xl border border-gray-200 dark:border-gray-700 p-6 space-y-4">
        <div className="flex items-start gap-3">
          <div className="shrink-0 rounded-full bg-amber-100 dark:bg-amber-900/30 p-2">
            <Mail size={20} className="text-amber-600" />
          </div>
          <div className="flex-1">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">
              Rotate webmail master password?
            </h2>
            <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
              The <strong>master credential</strong> the webmail uses to open
              tenant mailboxes for &ldquo;Open Webmail&rdquo; is rotated in three
              steps:
            </p>
            <ul className="mt-2 ml-5 list-disc text-sm text-gray-600 dark:text-gray-400 space-y-1">
              <li>
                JMAP <code className="rounded bg-gray-100 dark:bg-gray-800 px-1">x:Account/set</code> updates the
                master Account&apos;s secret in-flight (no Stalwart restart).
              </li>
              <li>
                <code className="rounded bg-gray-100 dark:bg-gray-800 px-1">mail-secrets/STALWART_MASTER_PASSWORD</code>{' '}
                is patched.
              </li>
              <li>
                The webmail restarts (~30 s) to pick up the new value: Roundcube
                is restarted directly, Bulwark by the cluster&apos;s Reloader when
                the secret changes. <strong>Active webmail sessions stay live.</strong>
              </li>
            </ul>
            <p className="mt-3 text-sm text-amber-700 dark:text-amber-300">
              The new password will be shown <strong>once</strong> after the
              rotation completes — capture it then. You won&apos;t be able to read
              it from the UI again afterwards.
            </p>
          </div>
        </div>

        {error ? (
          <div className="rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-3 py-2 text-sm text-red-700 dark:text-red-300">
            {error instanceof Error ? error.message : 'Rotation failed — see server logs.'}
          </div>
        ) : null}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={pending}
            className="rounded-lg border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-800 px-3 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={pending}
            data-testid="stalwart-rotate-webmail-master-confirm"
            className="inline-flex items-center gap-2 rounded-lg bg-amber-600 px-3 py-2 text-sm font-semibold text-white shadow-sm hover:bg-amber-700 disabled:opacity-50"
          >
            {pending && <Loader2 size={14} className="animate-spin" />}
            {pending ? 'Rotating…' : 'Rotate master password'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface WebmailMasterRevealCardProps {
  readonly username: string;
  readonly password: string;
  readonly onDismiss: () => void;
}

/**
 * One-shot copy panel shown right after a successful master-password
 * rotation. Roundcube reads the value from a Secret-mounted env var so
 * the admin panel cannot retrieve it again — there is no equivalent
 * GET /admin/mail/webmail-master-credentials endpoint by design (the
 * value is plaintext-stored in the Secret, an operator with kubectl
 * access can read it from there).
 */
function WebmailMasterRevealCard({ username, password, onDismiss }: WebmailMasterRevealCardProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="webmail-master-reveal"
      className="rounded-lg border-2 border-amber-300 dark:border-amber-700 bg-amber-50 dark:bg-amber-900/20 p-4 space-y-3"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          <Mail size={16} className="text-amber-600" />
          <h3 className="text-sm font-semibold text-amber-900 dark:text-amber-100">
            Webmail master password rotated — capture now
          </h3>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          data-testid="webmail-master-reveal-dismiss"
          className="rounded-md p-1 text-amber-700 hover:bg-amber-100 dark:text-amber-300 dark:hover:bg-amber-900/40"
          aria-label="Dismiss"
        >
          <X size={16} />
        </button>
      </div>
      <p className="text-xs text-amber-800 dark:text-amber-200">
        The cleartext is not stored anywhere reachable from this UI. Copy it now
        if you need it for an external password vault. The webmail picks up the
        new value as it restarts (~30 s).
      </p>
      <div className="rounded-md border border-amber-200 dark:border-amber-800 bg-white dark:bg-gray-900 p-3 space-y-2">
        <CopyableField label="Username" value={username} testId="webmail-master-username" />
        <CopyableField label="Password" value={password} testId="webmail-master-password" mono />
      </div>
    </div>
  );
}

interface RecycleResultBannerProps {
  readonly deletedCount: number;
  readonly errors: readonly string[];
  readonly onDismiss: () => void;
}

/**
 * (Phase 2A.C): visible outcome of the post-rotation pod-
 * recycle step. Green when all pods deleted cleanly; amber when at
 * least one pod failed to delete (likely RBAC). Without this, an RBAC
 * regression on pods/delete would silently leave drift in place
 * because Reloader's async rollout would eventually catch up — but
 * in the meantime the operator wouldn't know whether the new password
 * is actually live.
 */
function RecycleResultBanner({ deletedCount, errors, onDismiss }: RecycleResultBannerProps) {
  const hasErrors = errors.length > 0;
  const palette = hasErrors
    ? {
        border: 'border-amber-300 dark:border-amber-700',
        bg: 'bg-amber-50 dark:bg-amber-900/20',
        text: 'text-amber-900 dark:text-amber-100',
        icon: <AlertTriangle size={16} className="text-amber-600 dark:text-amber-400" />,
      }
    : {
        border: 'border-green-200 dark:border-green-800',
        bg: 'bg-green-50 dark:bg-green-900/20',
        text: 'text-green-900 dark:text-green-100',
        icon: <Check size={16} className="text-green-600 dark:text-green-400" />,
      };

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="rotate-recycle-banner"
      className={`rounded-lg border ${palette.border} ${palette.bg} p-3 space-y-2`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2">
          {palette.icon}
          <span className={`text-sm font-medium ${palette.text}`}>
            {hasErrors
              ? `Stalwart pods recycled with ${errors.length} failure${errors.length === 1 ? '' : 's'} (${deletedCount} deleted)`
              : `Stalwart pods recycled cleanly (${deletedCount} deleted)`}
          </span>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          className={`rounded-md p-1 hover:bg-white/40 dark:hover:bg-black/40 ${palette.text}`}
          aria-label="Dismiss"
        >
          <X size={14} />
        </button>
      </div>
      {hasErrors && (
        <ul className={`text-xs ${palette.text} list-disc pl-5 space-y-0.5`}>
          {errors.map((e, i) => <li key={i} className="font-mono">{e}</li>)}
        </ul>
      )}
      {hasErrors && (
        <p className={`text-xs ${palette.text}`}>
          The Secret rotation succeeded — Reloader will eventually replace
          remaining pods. Drift may persist for a few minutes. Common cause:
          missing pods/delete or pods/list RBAC on platform-api ServiceAccount.
        </p>
      )}
    </div>
  );
}
