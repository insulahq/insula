import { useState, type ReactElement } from 'react';
import { AlertTriangle, CheckCircle, Loader2, ShieldAlert, XCircle } from 'lucide-react';
import {
  DEFAULT_RELEASE_REPO, releaseSourceSchema,
  type ReleaseSource, type ReleaseSourceCheck, type ReleaseSourceCheckStatus, type ReleaseSourceOrigin,
} from '@insula/api-contracts';
import ErrorPanel from '@insula/ui-shared/components/ErrorPanel';
import { extractOperatorError } from '@insula/ui-shared/lib/extract-operator-error';
import { useStepUpGate } from '@insula/ui-shared/hooks/use-step-up-gate';
import { useCheckReleaseSource, useReleaseSource, useSaveReleaseSource } from '@/hooks/use-platform-updates';

/**
 * R49 — where this cluster fetches releases from: a GitHub repository, or an
 * https:// mirror (`insula release mirror`). Signatures are checked against the
 * platform's key either way, so the source is transport, never trust.
 */
type Driver = ReleaseSource['driver'];

interface Draft {
  readonly driver: Driver;
  readonly repo: string;
  readonly base: string;
}

const ORIGIN_LABEL: Record<ReleaseSourceOrigin, string> = {
  setting: 'saved setting',
  environment: 'from the PLATFORM_RELEASES_REPO environment variable',
  default: 'default',
};

const INPUT = 'w-full rounded border border-gray-300 px-2 py-1 font-mono text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-100';

export function describeSource(source: ReleaseSource): string {
  return source.driver === 'github' ? `GitHub · ${source.repo}` : source.base;
}

function draftFrom(source: ReleaseSource): Draft {
  return source.driver === 'github'
    ? { driver: 'github', repo: source.repo, base: '' }
    : { driver: 'http', repo: DEFAULT_RELEASE_REPO, base: source.base };
}

/** The draft as a source, or the reason it is not one. */
function parseDraft(d: Draft): { readonly source: ReleaseSource } | { readonly problem: string } {
  const parsed = releaseSourceSchema.safeParse(
    d.driver === 'github' ? { driver: 'github', repo: d.repo.trim() } : { driver: 'http', base: d.base.trim() },
  );
  return parsed.success ? { source: parsed.data } : { problem: parsed.error.issues[0]?.message ?? 'Not a valid release source.' };
}

const CHECK_ICON: Record<'good' | 'warn' | 'bad', ReactElement> = {
  good: <CheckCircle size={14} className="mt-0.5 shrink-0 text-green-600 dark:text-green-400" />,
  warn: <AlertTriangle size={14} className="mt-0.5 shrink-0 text-amber-500 dark:text-amber-400" />,
  bad: <XCircle size={14} className="mt-0.5 shrink-0 text-red-600 dark:text-red-400" />,
};

export function describeCheck(c: ReleaseSourceCheck): { readonly tone: 'good' | 'warn' | 'bad'; readonly text: string } {
  const tag = c.newestTag ?? 'the newest release';
  const why = c.reason ? ` (${c.reason})` : '';
  const texts: Record<ReleaseSourceCheckStatus, { tone: 'good' | 'warn' | 'bad'; text: string }> = {
    verified: { tone: 'good', text: `Found ${c.releasesFound} release(s). ${tag} verifies against the platform's signing key.` },
    unreachable: { tone: 'bad', text: `The release list could not be read${why}.` },
    'no-releases': { tone: 'warn', text: `The source lists no releases this cluster would take${c.releasesFound > 0 ? ` (${c.releasesFound} found, none on this channel)` : ''}.` },
    unsigned: { tone: 'bad', text: `${tag} has no signature, so the platform would refuse it${why}.` },
    'verify-failed': { tone: 'bad', text: `${tag} does not verify against the platform's signing key, so the platform would refuse it${why}.` },
    'invalid-manifest': { tone: 'bad', text: `${tag} has a release manifest the platform cannot read${why}.` },
  };
  return texts[c.status];
}

export default function ReleaseSourceSettings({ canEdit, className }: { readonly canEdit: boolean; readonly className?: string }) {
  const query = useReleaseSource();
  const save = useSaveReleaseSource();
  const check = useCheckReleaseSource();
  const gate = useStepUpGate('change where releases come from');
  const [draft, setDraft] = useState<Draft | null>(null);
  // True from the Save click until the save (and any step-up it needed) is over.
  const [saving, setSaving] = useState(false);

  const state = query.data?.data;
  const parsed = draft ? parseDraft(draft) : null;
  const draftSource = parsed && 'source' in parsed ? parsed.source : null;

  const edit = (patch: Partial<Draft>) => {
    check.reset();
    save.reset();
    setDraft((d) => ({ ...(d ?? draftFrom(state?.source ?? { driver: 'github', repo: DEFAULT_RELEASE_REPO })), ...patch }));
  };
  const onCheck = () => { if (draftSource) check.mutate(draftSource); };
  // Saving the source already in use is allowed on purpose: it re-sends it to
  // the servers, which is how "Save again to retry" after a 502 is followed.
  const onSave = async () => {
    if (!draftSource || saving) return;
    setSaving(true);
    try {
      const saved = await gate.run(() => save.mutateAsync(draftSource));
      if (saved) {
        setDraft(null);
        check.reset();
      }
    } catch {
      // Shown from save.error below.
    } finally {
      setSaving(false);
    }
  };
  const startEditing = (source: ReleaseSource) => { check.reset(); save.reset(); setDraft(draftFrom(source)); };
  const cancel = () => { setDraft(null); check.reset(); save.reset(); };

  return (
    <div className={className} data-testid="release-source-settings">
      <h2 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Release source</h2>
      <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
        Where this cluster looks for new releases, reads their notes, and where every server downloads the <code>insula</code> binary
        from. Each release is still checked against the platform&apos;s signing key, so a mirror can only serve what was signed.
      </p>

      {query.isLoading && (
        <div className="mt-3 flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400"><Loader2 size={14} className="animate-spin" /> Loading…</div>
      )}
      {query.isError && <div className="mt-3"><ErrorPanel error={extractOperatorError(query.error)} compact testId="release-source-load-error" /></div>}

      {state && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="font-mono text-gray-900 dark:text-gray-100" data-testid="release-source-current">{describeSource(state.source)}</span>
            <span className="rounded bg-gray-100 px-1.5 py-0.5 text-xs text-gray-600 dark:bg-gray-700 dark:text-gray-300" data-testid="release-source-origin">
              {ORIGIN_LABEL[state.origin]}
            </span>
            {canEdit && !draft && (
              <button type="button" onClick={() => startEditing(state.source)} data-testid="release-source-change"
                className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">
                Change
              </button>
            )}
          </div>
          {state.savedValueInvalid && (
            <p className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300" data-testid="release-source-invalid">
              <ShieldAlert size={14} className="mt-0.5 shrink-0" />
              The saved release source is not valid, so the one shown is used instead. Save a source to replace it.
            </p>
          )}

          {draft && (
            <div className="space-y-3 rounded-md border border-gray-200 p-3 dark:border-gray-700" data-testid="release-source-editor">
              <div className="flex flex-wrap gap-4 text-sm text-gray-700 dark:text-gray-300" role="radiogroup" aria-label="Release source type">
                {(['github', 'http'] as const).map((driver) => (
                  <label key={driver} className="flex items-center gap-1.5">
                    <input type="radio" name="release-source-driver" value={driver} checked={draft.driver === driver}
                      onChange={() => edit({ driver })} data-testid={`release-source-driver-${driver}`}
                      className="h-4 w-4 border-gray-300 text-blue-600 focus:ring-blue-500 dark:border-gray-600" />
                    {driver === 'github' ? 'GitHub repository' : 'Own mirror (https)'}
                  </label>
                ))}
              </div>
              {draft.driver === 'github' ? (
                <label className="block text-xs text-gray-600 dark:text-gray-300">
                  Repository (owner/name)
                  <input value={draft.repo} onChange={(e) => edit({ repo: e.target.value })} placeholder={DEFAULT_RELEASE_REPO}
                    data-testid="release-source-repo" className={`mt-1 ${INPUT}`} />
                </label>
              ) : (
                <label className="block text-xs text-gray-600 dark:text-gray-300">
                  Mirror URL — the folder holding <code>index.json</code>, filled by <code>insula release mirror</code>
                  <input value={draft.base} onChange={(e) => edit({ base: e.target.value })} placeholder="https://releases.example.test/insula"
                    data-testid="release-source-base" className={`mt-1 ${INPUT}`} />
                </label>
              )}
              {parsed && 'problem' in parsed && (draft.driver === 'github' ? draft.repo : draft.base).trim() !== '' && (
                <p className="text-xs text-red-700 dark:text-red-400" data-testid="release-source-problem">{parsed.problem}</p>
              )}

              {check.data && (() => {
                const d = describeCheck(check.data.data);
                return <p className="flex items-start gap-1.5 text-xs text-gray-700 dark:text-gray-300" data-testid="release-source-check-result">{CHECK_ICON[d.tone]} {d.text}</p>;
              })()}
              {check.isError && <ErrorPanel error={extractOperatorError(check.error)} compact testId="release-source-check-error" />}
              {save.isError && <ErrorPanel error={extractOperatorError(save.error)} compact testId="release-source-save-error" />}

              <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={onCheck} disabled={!draftSource || check.isPending} data-testid="release-source-check"
                  className="inline-flex items-center gap-1 rounded border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600">
                  {check.isPending && <Loader2 size={12} className="animate-spin" />} Check source
                </button>
                <button type="button" onClick={() => { void onSave(); }} disabled={!draftSource || saving} data-testid="release-source-save"
                  className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600">
                  {saving && <Loader2 size={12} className="animate-spin" />} Save
                </button>
                <button type="button" onClick={cancel} data-testid="release-source-cancel"
                  className="text-xs text-gray-500 hover:underline dark:text-gray-400">
                  Cancel
                </button>
                {draftSource && !check.data && (
                  <span className="text-xs text-gray-500 dark:text-gray-400">Check the source before saving it.</span>
                )}
              </div>
            </div>
          )}
        </div>
      )}
      {gate.dialog}
    </div>
  );
}
