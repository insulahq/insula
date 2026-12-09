/**
 * Release source settings (roadmap R49).
 *
 *   GET  /admin/platform/release-source         the effective source and where it came from
 *   PUT  /admin/platform/release-source         save it (super_admin + step-up)
 *   POST /admin/platform/release-source/check   evaluate a source like the poller would; saves nothing
 *
 * Changing the source decides where every host fetches the `insula` binary
 * from, so a save asks for a fresh step-up — although the binary is still
 * verified against the pinned key on the host, whatever the source.
 */

import type { FastifyInstance } from 'fastify';
import {
  checkReleaseSourceRequestSchema,
  updateReleaseSourceRequestSchema,
  type ReleaseSourceCheck,
} from '@insula/api-contracts';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { addAuditChanges } from '../../middleware/audit.js';
import { assertFreshStepUp, type StepUpCaller } from '../auth/step-up-service.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { success } from '../../shared/response.js';
import { parseBody } from '../../shared/validate-body.js';
import { ApiError } from '../../shared/errors.js';
import { checkReleaseSource, readPinnedPublicKey, SETTING_KEYS } from '../platform-updates/poller/index.js';
import type { ReleaseEvaluation } from '../platform-updates/poller/index.js';
import { describeReleaseSource } from './resolve.js';
import {
  k8sReleaseSourceConfigMapApi,
  loadReleaseSourceState,
  reconcileReleaseSourceConfigMap,
  saveReleaseSource,
  type ReleaseSourceConfigMapApi,
} from './store.js';
import { eq } from 'drizzle-orm';
import { platformSettings } from '../../db/schema.js';

export interface ReleaseSourceRouteDeps {
  /** The ConfigMap the hosts read; a seam for tests. */
  readonly configMap?: () => ReleaseSourceConfigMapApi;
  readonly publicKeyPem?: () => string;
}

function toCheck(e: ReleaseEvaluation): ReleaseSourceCheck {
  switch (e.kind) {
    case 'verified':
      return { status: 'verified', releasesFound: e.releasesFound, newestTag: e.tag, version: e.version, reason: null };
    case 'list-unreachable':
      return { status: 'unreachable', releasesFound: 0, newestTag: null, version: null, reason: 'The release list could not be read.' };
    case 'no-releases':
      return { status: 'no-releases', releasesFound: e.releasesFound, newestTag: null, version: null, reason: null };
    case 'asset-unreachable':
      return { status: 'unreachable', releasesFound: e.releasesFound, newestTag: e.tag, version: null, reason: e.reason };
    default:
      return { status: e.kind, releasesFound: e.releasesFound, newestTag: e.tag, version: null, reason: e.reason };
  }
}

export async function releaseSourceRoutes(app: FastifyInstance, deps: ReleaseSourceRouteDeps = {}): Promise<void> {
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireRole('super_admin', 'admin'));

  const configMap = deps.configMap ?? (() => k8sReleaseSourceConfigMapApi(createK8sClients().core));
  const publicKeyPem = deps.publicKeyPem ?? (() => readPinnedPublicKey(process.env));

  app.get('/admin/platform/release-source', {
    schema: {
      tags: ['Platform Updates'],
      summary: 'Where releases are fetched from (R49)',
      security: [{ bearerAuth: [] }],
    },
  }, async () => success(await loadReleaseSourceState(app.db)));

  app.put('/admin/platform/release-source', {
    preHandler: requireRole('super_admin'),
    schema: {
      tags: ['Platform Updates'],
      summary: 'Change where releases are fetched from (super_admin, step-up)',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const { source } = parseBody(updateReleaseSourceRequestSchema, request.body);
    await assertFreshStepUp(app.db, request.user as StepUpCaller, 'release_source');
    const before = await loadReleaseSourceState(app.db);
    await saveReleaseSource(app.db, source);
    addAuditChanges(request, {
      from: describeReleaseSource(before.source),
      to: describeReleaseSource(source),
    });
    try {
      await reconcileReleaseSourceConfigMap(app.db, configMap());
    } catch (err) {
      request.log.error({ err }, '[release-source] saved, but the ConfigMap for the hosts was not written');
      throw new ApiError(
        'RELEASE_SOURCE_HOSTS_NOT_UPDATED',
        'The release source was saved and the cluster uses it, but the setting could not be handed to the servers. '
          + 'Save again to retry; the platform also retries when it restarts.',
        502,
      );
    }
    return success(await loadReleaseSourceState(app.db));
  });

  app.post('/admin/platform/release-source/check', {
    // super_admin: the check fetches a URL the caller chose, from inside the cluster.
    preHandler: requireRole('super_admin'),
    schema: {
      tags: ['Platform Updates'],
      summary: 'Check a release source the way the poller would (nothing is saved)',
      security: [{ bearerAuth: [] }],
    },
  }, async (request) => {
    const body = parseBody(checkReleaseSourceRequestSchema, request.body);
    const source = body.source ?? (await loadReleaseSourceState(app.db)).source;
    let pem: string;
    try {
      pem = publicKeyPem();
    } catch {
      throw new ApiError(
        'RELEASE_KEY_UNAVAILABLE',
        'The platform cannot read its release signing key, so it cannot verify any release. Check the platform-api image.',
        500,
      );
    }
    const [row] = await app.db.select().from(platformSettings)
      .where(eq(platformSettings.key, SETTING_KEYS.includePrereleases));
    const evaluation = await checkReleaseSource({
      source,
      env: process.env,
      publicKeyPem: pem,
      includePrereleases: row?.value === 'true',
    });
    return success(toCheck(evaluation));
  });
}

/**
 * Bring the hosts' ConfigMap in line with the saved setting (and adopt a
 * bootstrap-written value) at API start. Never throws: a failure is logged and
 * the next start or save retries.
 */
export async function reconcileReleaseSourceAtStartup(
  app: Pick<FastifyInstance, 'db' | 'log'>,
  configMap: () => ReleaseSourceConfigMapApi = () => k8sReleaseSourceConfigMapApi(createK8sClients().core),
): Promise<void> {
  try {
    const r = await reconcileReleaseSourceConfigMap(app.db, configMap());
    if (r.ignoredBootstrapValue) app.log.warn('[release-source] the bootstrap-written ConfigMap did not describe a valid source and was removed');
    if (r.outcome === 'removed') {
      app.log.info('[release-source] ConfigMap removed: no source is saved, so each server uses its own fallback');
    } else if (r.outcome !== 'unchanged') {
      app.log.info(`[release-source] ConfigMap ${r.outcome}: ${describeReleaseSource(r.state.source)}`);
    }
  } catch (err) {
    app.log.warn({ err }, '[release-source] could not reconcile the hosts\' ConfigMap (continuing)');
  }
}
