import { useEffect, useState, type FormEvent } from 'react';
import { Save, Loader2, CheckCircle, Server, AlertTriangle, RotateCcw } from 'lucide-react';
import { useWebmailSettings, useUpdateWebmailSettings } from '@/hooks/use-webmail-settings';
import { usePlatformUrls, useUpdatePlatformUrls } from '@/hooks/use-platform-urls';
import DmarcReportSenderSelect from './DmarcReportSenderSelect';
import MailBanExpirySection, {
  draftFromSetting,
  settingFromDraft,
  type MailBanExpiryDraft,
} from './MailBanExpirySection';
import MailSpamFilterSection, {
  spamDraftFromSettings,
  spamThresholdsFromDraft,
  type SpamFilterDraft,
} from './MailSpamFilterSection';

const INPUT_CLASS =
  'w-full rounded-lg border border-gray-300 dark:border-gray-600 px-3 py-2 text-sm text-gray-900 dark:bg-gray-700 dark:text-gray-100 placeholder:text-gray-500 dark:placeholder:text-gray-400 focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500';

const FQDN_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?)+$/i;

type MailEnforcementMode = 'notify' | 'off';

/**
 * The Sending Protection modes, in the order an operator would consider them.
 *
 * There are two, and there is deliberately no enforcing mode. The evaluator
 * this setting governs only ever NOTIFIES — `mail_enforcement_mode` is read in
 * exactly one place in the backend (`thresholds.ts`), where `off` returns
 * early and anything else notifies. Enforcement of the send limits themselves
 * happens in Stalwart, unconditionally, and is not governed by this control.
 *
 * A third `auto` mode existed once. It acted solely on FBL
 * complaint rates, and when FBL was retired it became a setting that promised
 * automatic action and silently did nothing — so it was deleted rather than
 * left in the dropdown. Adding an enforcing mode back means first deciding and
 * building what it enforces; listing it here before then would recreate
 * exactly the stored-and-ignored control that was removed.
 */
const ENFORCEMENT_MODES: ReadonlyArray<{
  value: MailEnforcementMode;
  label: string;
  help: string;
}> = [
  {
    value: 'notify',
    label: 'Notify only (recommended)',
    help: 'Send notifications on threshold crossings; admins act manually via the tenant levers.',
  },
  {
    value: 'off',
    label: 'Off',
    help: 'No threshold evaluation at all. Stalwart still enforces the configured send limits.',
  },
];

/**
 * Mail-side platform settings — the SMTP/IMAP hostname Stalwart
 * advertises and the URL the admin panel uses to embed Stalwart's
 * upstream web-admin UI.
 *
 * Hostname changes go through Stalwart's JMAP `SystemSettings.defaultHostname`
 * first; only after Stalwart accepts does the platform_settings row
 * update. The Stalwart Web-Admin URL lives in platform_urls — moved
 * here from the System Settings → Integrations card so all
 * mail-related toggles are co-located.
 */
export default function MailSettingsTab() {
  const webmail = useWebmailSettings();
  const updateWebmail = useUpdateWebmailSettings();
  const urls = usePlatformUrls();
  const updateUrls = useUpdatePlatformUrls();

  const settings = webmail.data?.data;
  const stalwartUrl = urls.data?.stalwartAdminUrl;

  const [mailServerHostname, setMailServerHostname] = useState('');
  const [stalwartAdminUrl, setStalwartAdminUrl] = useState('');
  const [enforcementMode, setEnforcementMode] = useState<'off' | 'notify'>('notify');
  // `undefined` = the operator has not touched the control this session.
  // Distinct from `null`, which IS a choice — "turn reporting off" — and must
  // be savable. Collapsing the two would make disabling impossible.
  const [dmarcSender, setDmarcSender] = useState<string | null | undefined>(undefined);
  const [banDraft, setBanDraft] = useState<MailBanExpiryDraft>(() => draftFromSetting(undefined));
  const [spamDraft, setSpamDraft] = useState<SpamFilterDraft>(() => spamDraftFromSettings(undefined, undefined));
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    if (settings) {
      setMailServerHostname(settings.mailServerHostname ?? '');
      setEnforcementMode(settings.mailEnforcementMode ?? 'notify');
      setDmarcSender(undefined);
      setBanDraft(draftFromSetting(settings.mailBanExpiryHours));
      setSpamDraft(spamDraftFromSettings(settings.spamJunkScore, settings.spamRejectScore));
    }
  }, [settings]);

  useEffect(() => {
    if (stalwartUrl) setStalwartAdminUrl(stalwartUrl.source === 'db' ? stalwartUrl.value : '');
  }, [stalwartUrl]);

  const trimmedHostname = mailServerHostname.trim();
  const hostnameChanged =
    trimmedHostname.length > 0 && trimmedHostname !== (settings?.mailServerHostname ?? '');
  const hostnameLooksValid = !hostnameChanged || FQDN_RE.test(trimmedHostname);

  const stalwartUrlChanged =
    (stalwartUrl?.source === 'db' ? stalwartUrl.value : '') !== stalwartAdminUrl;
  const enforcementChanged =
    enforcementMode !== (settings?.mailEnforcementMode ?? 'notify');
  const dmarcSenderChanged =
    dmarcSender !== undefined && dmarcSender !== (settings?.dmarcReportSender ?? null);
  const effectiveDmarcSender =
    dmarcSender !== undefined ? dmarcSender : (settings?.dmarcReportSender ?? null);
  // undefined = the typed hours are not valid; null = never lift.
  const banExpiry = settingFromDraft(banDraft);
  const banExpiryChanged =
    banExpiry !== undefined && settings !== undefined && banExpiry !== settings.mailBanExpiryHours;
  // undefined = the typed scores are not valid. Compared with what the draft
  // was built from, so an untouched control never writes.
  const spamThresholds = spamThresholdsFromDraft(spamDraft);
  const savedSpam = settings ? spamThresholdsFromDraft(spamDraftFromSettings(settings.spamJunkScore, settings.spamRejectScore)) : undefined;
  const spamChanged =
    spamThresholds !== undefined && savedSpam !== undefined
    && (spamThresholds.junk !== savedSpam.junk || spamThresholds.reject !== savedSpam.reject);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    setSaved(false);
    setSaveError(null);

    // Validate hostname before any network call so a typo doesn't get a
    // half-applied save (hostname rejected, but Stalwart URL committed).
    if (hostnameChanged && !hostnameLooksValid) {
      setSaveError('Mail server hostname must be a valid FQDN (e.g. mail.example.com).');
      return;
    }
    if (banExpiry === undefined) {
      setSaveError('Automatic bans: enter a whole number of hours, or choose to never lift them.');
      return;
    }
    if (spamThresholds === undefined) {
      setSaveError('Spam filter: enter a Junk score, and a refuse score above it (or turn refusing off).');
      return;
    }

    const tasks: Array<Promise<unknown>> = [];

    if (hostnameChanged) {
      tasks.push(
        updateWebmail.mutateAsync({ mailServerHostname: trimmedHostname }),
      );
    }
    if (enforcementChanged) {
      tasks.push(
        updateWebmail.mutateAsync({ mailEnforcementMode: enforcementMode }),
      );
    }
    if (dmarcSenderChanged) {
      tasks.push(
        updateWebmail.mutateAsync({ dmarcReportSender: dmarcSender ?? null }),
      );
    }
    if (banExpiryChanged) {
      tasks.push(
        updateWebmail.mutateAsync({ mailBanExpiryHours: banExpiry }),
      );
    }
    if (spamChanged) {
      // Both together: the server checks the refuse score against the Junk
      // score, and two separate saves could each be checked against the other's old value.
      tasks.push(
        updateWebmail.mutateAsync({ spamJunkScore: spamThresholds.junk, spamRejectScore: spamThresholds.reject }),
      );
    }
    if (stalwartUrlChanged) {
      tasks.push(
        updateUrls.mutateAsync({
          stalwartAdminUrl: stalwartAdminUrl.trim() === '' ? null : stalwartAdminUrl.trim(),
        }),
      );
    }

    if (tasks.length === 0) {
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
      return;
    }

    try {
      await Promise.all(tasks);
      setSaved(true);
      setTimeout(() => setSaved(false), 3000);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Failed to save mail settings');
    }
  };

  const handleResetStalwart = async () => {
    setSaved(false);
    setSaveError(null);
    try {
      await updateUrls.mutateAsync({ stalwartAdminUrl: null });
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : 'Reset failed');
    }
  };

  if (webmail.isLoading || urls.isLoading) {
    return (
      <div className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm p-5">
        <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
          <Loader2 size={14} className="animate-spin" /> Loading mail settings…
        </div>
      </div>
    );
  }

  if (webmail.isError) {
    return (
      <div className="rounded-xl border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-900/20 shadow-sm p-5 text-sm text-red-700 dark:text-red-300">
        Failed to load mail settings:{' '}
        {webmail.error instanceof Error ? webmail.error.message : 'unknown error'}
      </div>
    );
  }

  const saving = updateWebmail.isPending || updateUrls.isPending;

  return (
    <form
      onSubmit={handleSave}
      className="rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 shadow-sm p-5 space-y-5"
      data-testid="mail-settings-tab"
    >
      <div className="flex items-center gap-3">
        <Server size={20} className="text-gray-700 dark:text-gray-300" />
        <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Mail Settings</h2>
      </div>

      <p className="text-sm text-gray-600 dark:text-gray-400">
        The SMTP/IMAP hostname drives Stalwart&apos;s connection banners and
        outbound EHLO. The Stalwart Web-Admin URL is embedded in the
        &ldquo;Stalwart admin UI&rdquo; card below for direct access to the
        upstream admin.
      </p>

      {/* Sending Protection. Thresholds: tenant quota warnings at 80%/100% of
          the hourly/daily send limits, and operator alerts on send-limit
          saturation. The 'auto' mode and the FBL complaint thresholds it acted
          on were retired 2026-09-15. */}
      <fieldset className="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-3" data-testid="sending-protection-section">
        <legend className="px-1 text-sm font-semibold text-gray-900 dark:text-gray-100">Sending Protection</legend>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Governs the outbound-mail threshold evaluator: tenant quota warnings
          (80% / 100% of send limits) and operator alerts when a sender
          saturates its limits. Send activity appears under Monitoring → Mail.
        </p>
        <div>
          <label
            htmlFor="mail-enforcement-mode"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Mode
          </label>
          <select
            id="mail-enforcement-mode"
            name="mail-enforcement-mode"
            value={enforcementMode}
            onChange={(e) => setEnforcementMode(e.target.value as MailEnforcementMode)}
            className={`mt-1 ${INPUT_CLASS}`}
            data-testid="enforcement-mode-select"
          >
            {ENFORCEMENT_MODES.map(({ value, label }) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400" data-testid="enforcement-mode-help">
            {ENFORCEMENT_MODES.find((m) => m.value === enforcementMode)?.help}
          </p>
        </div>
      </fieldset>

      <fieldset
        className="rounded-lg border border-gray-200 dark:border-gray-700 p-4 space-y-3"
        data-testid="dmarc-reporting-section"
      >
        <legend className="px-1 text-sm font-semibold text-gray-900 dark:text-gray-100">
          Outbound DMARC Reporting
        </legend>
        <p className="text-xs text-gray-500 dark:text-gray-400">
          Sends daily DMARC aggregate reports to the domains whose mail this
          server receives — the other half of the reports shown under
          Monitoring → Mail. Reports need a return address that actually
          accepts mail, so pick a <code className="font-mono">postmaster@</code>{' '}
          on a domain this platform hosts. Off by default: the platform does
          not necessarily control its own apex domain, and reporting from an
          address nobody can reply to just generates bounces at the receiver.
        </p>
        <DmarcReportSenderSelect
          options={settings?.dmarcReportSenderOptions ?? []}
          value={effectiveDmarcSender}
          onChange={setDmarcSender}
          disabled={saving}
        />
      </fieldset>

      <MailBanExpirySection draft={banDraft} onChange={setBanDraft} disabled={saving} />

      <MailSpamFilterSection draft={spamDraft} onChange={setSpamDraft} disabled={saving} />

      <div>
        <label
          htmlFor="mail-hostname"
          className="block text-sm font-medium text-gray-700 dark:text-gray-300"
        >
          SMTP/IMAP hostname
        </label>
        <input
          id="mail-hostname"
          type="text"
          inputMode="url"
          value={mailServerHostname}
          onChange={(e) => setMailServerHostname(e.target.value)}
          placeholder="mail.example.com"
          className={`mt-1 ${INPUT_CLASS} font-mono ${
            hostnameChanged && !hostnameLooksValid
              ? 'border-amber-400 dark:border-amber-500 focus:border-amber-500 focus:ring-amber-500'
              : ''
          }`}
          data-testid="mail-hostname-input"
          autoComplete="off"
          spellCheck={false}
          aria-invalid={hostnameChanged && !hostnameLooksValid}
        />
        {hostnameChanged && !hostnameLooksValid ? (
          <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
            Must be a valid FQDN (e.g. mail.example.com).
          </p>
        ) : (
          <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
            Pushes to Stalwart&apos;s <code>SystemSettings.defaultHostname</code>{' '}
            — drives banners + outbound EHLO. Cert SAN, DNS MX records, and
            reverse DNS still need operator-side coordination.
          </p>
        )}
      </div>

      <div>
        <div className="flex items-end justify-between gap-3">
          <label
            htmlFor="stalwart-admin-url"
            className="block text-sm font-medium text-gray-700 dark:text-gray-300"
          >
            Stalwart Web-Admin URL
          </label>
          <button
            type="button"
            onClick={handleResetStalwart}
            disabled={stalwartUrl?.source !== 'db' || saving}
            className="inline-flex items-center gap-1 text-xs text-gray-500 dark:text-gray-400 hover:text-brand-600 dark:hover:text-brand-400 disabled:opacity-40 disabled:cursor-not-allowed"
            data-testid="stalwart-admin-url-reset"
          >
            <RotateCcw size={11} /> Reset to default
          </button>
        </div>
        <input
          id="stalwart-admin-url"
          type="url"
          value={stalwartAdminUrl}
          onChange={(e) => setStalwartAdminUrl(e.target.value)}
          placeholder={stalwartUrl?.default || 'https://stalwart.example.com'}
          className={`mt-1 ${INPUT_CLASS}`}
          data-testid="stalwart-admin-url-input"
          autoComplete="off"
          spellCheck={false}
        />
        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Embedded in the &ldquo;Stalwart admin UI&rdquo; card. Leave blank to
          use the apex-derived default.
          {stalwartUrl?.default && (
            <>
              {' '}
              <span className="text-gray-500 dark:text-gray-400">
                Default: <code className="font-mono">{stalwartUrl.default}</code>
              </span>
              {stalwartUrl.source === 'default' && (
                <span className="ml-1 inline-flex items-center rounded bg-gray-100 dark:bg-gray-700 px-1.5 py-0.5 text-[10px] font-medium text-gray-600 dark:text-gray-300">
                  using default
                </span>
              )}
            </>
          )}
        </p>
      </div>

      {hostnameChanged && (
        <div
          className="flex items-start gap-2 rounded-lg border border-amber-200 dark:border-amber-800/60 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          role="alert"
          data-testid="hostname-change-warning"
        >
          <AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            <strong>Hostname change requires manual follow-up.</strong> After
            saving: (1) add the new hostname to the Stalwart Domain&apos;s{' '}
            <code>subjectAlternativeNames</code> so the ACME loop re-issues a
            cert that covers it; (2) update the cluster&apos;s DNS MX + A
            records to point at the new name; (3) coordinate reverse DNS /
            FCrDNS at the IP-provider level so outbound mail isn&apos;t
            penalised.
          </span>
        </div>
      )}

      <div className="flex items-center gap-3">
        <button
          type="submit"
          disabled={saving}
          className="inline-flex items-center gap-2 rounded-lg bg-brand-500 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-brand-600 disabled:opacity-50"
          data-testid="mail-settings-save"
        >
          {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
          {saving ? 'Saving…' : 'Save'}
        </button>

        {saved && (
          <span className="inline-flex items-center gap-1 text-sm text-emerald-600 dark:text-emerald-400">
            <CheckCircle size={14} /> Saved
          </span>
        )}

        {saveError && <span className="text-sm text-red-600 dark:text-red-400">{saveError}</span>}
      </div>
    </form>
  );
}
