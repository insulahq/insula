/**
 * Webmail feature-visibility CSS reconciler.
 *
 * the platform default ships with Contacts / Calendar /
 * Files hidden in the webmail UIs (Bulwark + Roundcube). Operators
 * can re-enable each independently via admin → Email → Webmail
 * settings. The user-visible mechanism is **CSS-only** — Stalwart's
 * DAV endpoints stay reachable so DAV clients (Thunderbird, iOS,
 * macOS Contacts, etc.) keep working.
 *
 * Architecture:
 *
 *   platform_settings (3 boolean keys)
 *           │
 *           ▼
 *   reconcileWebmailFeatureCss(db, k8s)
 *           │
 *           ├─ computes two CSS blobs (Bulwark + Roundcube) whose
 *           │  `display: none !important` rules cover the nav-bar
 *           │  selectors for each feature that is currently hidden.
 *           │
 *           └─ writes them into a ConfigMap
 *              `mail/webmail-feature-overrides` with data keys
 *              `bulwark-overrides.css` + `roundcube-overrides.css`.
 *
 * Both Deployments name that ConfigMap in their Reloader annotation
 * (ADR-066), so a content change rolls them and the new pods pick the CSS
 * up at startup: Roundcube's wrapper script copies the file into the
 * webroot, Bulwark's initContainer appends it to the bundled Tailwind CSS.
 *
 * Idempotent: if the ConfigMap already matches, the reconciler is a no-op.
 *
 * Selectors(locked by Phase-0 image inspection on):
 *
 *   Bulwark v1.6.7  — nav items rendered as `<a href="/contacts">`,
 *   `<a href="/calendar">`, `<a href="/files">`. Use `[href$="/x"]`
 *   to also match locale-prefixed routes (`/en/contacts`, …).
 *
 *   Roundcube Elastic skin — `a.button.contacts` (taskbar entry).
 *   Calendar / Files plugins are not installed; the CI guard
 *   `ci-roundcube-plugins-check.sh` rejects them, so no Roundcube
 *   rules are emitted for those features.
 */

import type * as k8s from '@kubernetes/client-node';
import type { Logger } from 'pino';
import type { Database } from '../../db/index.js';
import { MERGE_PATCH } from '../../shared/k8s-patch.js';
import { getWebmailFeatureVisibility } from '../webmail-settings/service.js';

export const WEBMAIL_FEATURE_CM_NAME = 'webmail-feature-overrides';
export const WEBMAIL_FEATURE_CM_NAMESPACE = 'mail';
export const WEBMAIL_FEATURE_CM_BULWARK_KEY = 'bulwark-overrides.css';
export const WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY = 'roundcube-overrides.css';
export const WEBMAIL_FEATURE_FIELD_MANAGER =
  'platform-api-webmail-feature-css';

/**
 * Compose the Bulwark override CSS from the visibility flags.
 *
 * Returns an empty string when ALL three features are visible — the
 * ConfigMap entry then carries an empty CSS body, which produces a
 * Bulwark image that ships exactly the upstream UI (no override
 * applied). This is the "re-enable everything" exit path the
 * operator gets from flipping all three flags to true.
 */
export function renderBulwarkOverrideCss(
  visibility: {
    readonly webmailShowContacts: boolean;
    readonly webmailShowCalendar: boolean;
    readonly webmailShowFiles: boolean;
  },
): string {
  const rules: string[] = [];
  if (!visibility.webmailShowContacts) {
    // Catches `/contacts`, `/en/contacts`, etc.
    rules.push('a[href$="/contacts"]');
  }
  if (!visibility.webmailShowCalendar) {
    rules.push('a[href$="/calendar"]');
  }
  if (!visibility.webmailShowFiles) {
    rules.push('a[href$="/files"]');
  }
  if (rules.length === 0) return '';
  return [
    '/* webmail-feature-css reconciler — Bulwark overrides.',
    '   Hides nav entries for features the operator has not enabled.',
    '   Stalwart DAV endpoints remain reachable for native clients. */',
    `${rules.join(', ')} { display: none !important; }`,
    '',
  ].join('\n');
}

export function renderRoundcubeOverrideCss(
  visibility: {
    readonly webmailShowContacts: boolean;
  },
): string {
  if (visibility.webmailShowContacts) return '';
  return [
    '/* webmail-feature-css reconciler — Roundcube overrides.',
    '   Hides the Address Book taskbar icon (Elastic skin).',
    '   Stalwart CardDAV endpoint remains reachable. */',
    'a.button.contacts { display: none !important; }',
    '',
  ].join('\n');
}

interface ConfigMapShape {
  metadata?: { name?: string; namespace?: string };
  data?: Record<string, string>;
}

export interface FeatureCssClients {
  readonly core: k8s.CoreV1Api;
}

export interface FeatureCssReconcileResult {
  readonly cmCreated: boolean;
  readonly cmUpdated: boolean;
}

/**
 * One reconcile pass: reads platform_settings, computes the CSS and writes the
 * ConfigMap when it differs. A failed write throws; the caller logs it and the
 * next tick tries again.
 */
export async function reconcileWebmailFeatureCss(
  db: Database,
  clients: FeatureCssClients,
  log: Pick<Logger, 'info' | 'warn' | 'error'>,
): Promise<FeatureCssReconcileResult> {
  const visibility = await getWebmailFeatureVisibility(db);
  const bulwarkCss = renderBulwarkOverrideCss(visibility);
  const roundcubeCss = renderRoundcubeOverrideCss(visibility);

  // ─── Ensure the ConfigMap exists with the current content ────────
  let cmCreated = false;
  let cmUpdated = false;
  const desiredData: Record<string, string> = {
    [WEBMAIL_FEATURE_CM_BULWARK_KEY]: bulwarkCss,
    [WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY]: roundcubeCss,
  };

  let live: ConfigMapShape | null = null;
  try {
    live = (await clients.core.readNamespacedConfigMap({
      name: WEBMAIL_FEATURE_CM_NAME,
      namespace: WEBMAIL_FEATURE_CM_NAMESPACE,
    } as unknown as Parameters<typeof clients.core.readNamespacedConfigMap>[0])) as ConfigMapShape;
  } catch (err) {
    const statusCode = (err as { statusCode?: number; code?: number })?.statusCode
      ?? (err as { code?: number })?.code;
    if (statusCode !== 404) {
      log.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'webmail-feature-css: ConfigMap read failed (non-404) — bailing this pass',
      );
      throw err;
    }
    // 404 → create below.
    live = null;
  }

  if (!live) {
    await clients.core.createNamespacedConfigMap({
      namespace: WEBMAIL_FEATURE_CM_NAMESPACE,
      body: {
        metadata: {
          name: WEBMAIL_FEATURE_CM_NAME,
          namespace: WEBMAIL_FEATURE_CM_NAMESPACE,
          labels: {
            'app.kubernetes.io/part-of': 'hosting-platform',
            'app.kubernetes.io/component': 'webmail',
            'app.kubernetes.io/managed-by': WEBMAIL_FEATURE_FIELD_MANAGER,
          },
        },
        data: desiredData,
      },
    } as unknown as Parameters<typeof clients.core.createNamespacedConfigMap>[0]);
    cmCreated = true;
    log.info('webmail-feature-css: ConfigMap created');
  } else {
    const drift =
      live.data?.[WEBMAIL_FEATURE_CM_BULWARK_KEY] !== bulwarkCss
      || live.data?.[WEBMAIL_FEATURE_CM_ROUNDCUBE_KEY] !== roundcubeCss;
    if (drift) {
      await clients.core.patchNamespacedConfigMap(
        {
          name: WEBMAIL_FEATURE_CM_NAME,
          namespace: WEBMAIL_FEATURE_CM_NAMESPACE,
          body: { data: desiredData },
        } as unknown as Parameters<typeof clients.core.patchNamespacedConfigMap>[0],
        MERGE_PATCH,
      );
      cmUpdated = true;
      log.info('webmail-feature-css: ConfigMap updated (drift detected)');
    }
  }

  return { cmCreated, cmUpdated };
}
