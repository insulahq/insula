/**
 * The encryption-key preflight, on "Recover all" and on "Migrate tenants".
 *
 * Three states, three different jobs:
 *  - `mismatch` blocks, because every tenant recover provisions a namespace,
 *    PVC and quota BEFORE it needs a secret — running anyway leaves a fleet of
 *    empty tenants behind a failure that was knowable now.
 *  - `unverified` is NOT a pass and does not read like one. Nothing was
 *    testable, so nothing is claimed.
 *  - `ok` is stated rather than left silent, and says what it does not cover.
 */
import type { ReactNode } from 'react';
import { HelpCircle, KeyRound, ShieldAlert } from 'lucide-react';
import type { DrEncryptionKeyPreflight } from '@insula/api-contracts';

export default function EncryptionKeyPanel({ check, mismatchTitle, children }: {
  readonly check: DrEncryptionKeyPreflight;
  readonly mismatchTitle: string;
  /** Below the list on a mismatch — e.g. a way to go on regardless. */
  readonly children?: ReactNode;
}) {
  if (check.verdict === 'ok') {
    return (
      <p className="flex items-start gap-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-200">
        <KeyRound size={15} className="mt-0.5 flex-shrink-0" />
        <span className="min-w-0 break-words">
          <span className="font-medium">Encryption key verified</span> — {check.summary}
        </span>
      </p>
    );
  }

  if (check.verdict === 'unverified') {
    return (
      <p className="flex items-start gap-2 rounded-md border border-gray-200 bg-gray-50 p-3 text-sm text-gray-700 dark:border-gray-700 dark:bg-gray-800/50 dark:text-gray-300">
        <HelpCircle size={15} className="mt-0.5 flex-shrink-0" />
        <span className="min-w-0 break-words">
          <span className="font-medium">Encryption key not verified</span> — {check.summary}
        </span>
      </p>
    );
  }

  // The migration preview marks the tenants in its own table.
  const failing = check.probes.filter((p) => p.verdict === 'wrong_key' && p.source !== 'bundle_repository');
  return (
    <div className="rounded-md border border-red-300 bg-red-50 p-3 dark:border-red-800 dark:bg-red-900/30">
      <div className="flex items-start gap-2">
        <ShieldAlert size={16} className="mt-0.5 flex-shrink-0 text-red-600 dark:text-red-400" />
        <div className="min-w-0 space-y-2 text-sm">
          <p className="font-medium text-red-900 dark:text-red-200">{mismatchTitle}</p>
          <p className="break-words text-red-800 dark:text-red-300">{check.summary}</p>
          {check.remedy && <p className="break-words text-red-800 dark:text-red-300">{check.remedy}</p>}
          {failing.length > 0 && (
            <ul className="list-inside list-disc text-xs text-red-700 dark:text-red-400">
              {failing.map((p) => (
                <li key={`${p.source}:${p.ref}`}>
                  {p.label ?? p.ref} <span>({p.source.replace(/_/g, ' ')})</span>
                </li>
              ))}
            </ul>
          )}
          {children}
        </div>
      </div>
    </div>
  );
}
