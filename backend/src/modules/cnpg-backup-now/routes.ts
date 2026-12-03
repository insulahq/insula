import type { FastifyInstance } from 'fastify';
import { authenticate, requireRole, requirePanel } from '../../middleware/auth.js';
import { success } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import {
  cnpgBackupNowRequestSchema,
  type CnpgBackupNowResponse,
  type CnpgBackupRunStatus,
} from '@insula/api-contracts';
import { createBackupNow, CnpgBackupNowError } from './service.js';
import { enrollBackupTask, readBackupRun, watchBackupRun } from './progress.js';

// DNS-1123 label for the namespace; a Backup's name is a DNS-1123 subdomain.
const NAMESPACE_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;
const BACKUP_NAME_RE = /^[a-z0-9]([-.a-z0-9]{0,251}[a-z0-9])?$/;

export async function cnpgBackupNowRoutes(app: FastifyInstance): Promise<void> {
  // Stops the "Backup now" watchers when the API shuts down; the CNPG
  // backup-health tick finishes their tasks after that.
  const watchers = new AbortController();
  app.addHook('onClose', async () => { watchers.abort(); });
  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requirePanel('admin'));
  // Backups are a destructive write surface (consumes storage, can
  // surface auth/connection problems on the upstream); super_admin
  // only — mirrors the postgres-barman-restore + cnpg-backup-now gate.
  app.addHook('onRequest', requireRole('super_admin'));

  // POST /api/v1/admin/cnpg-backup-now
  //
  // Operator-triggered "Backup Now" — creates a single Backup CR for the
  // named cluster. Returns immediately once Kubernetes accepts the CR;
  // the actual barman-cloud upload happens asynchronously in the cluster
  // control plane. The run is a `postgres.backup` task: the page opens its
  // progress modal from the answer, the task center re-opens it, and this
  // process follows the Backup to its end (progress.ts).
  app.post('/admin/cnpg-backup-now', {
    schema: {
      tags: ['CnpgBackupNow'],
      summary: 'Create a CNPG Backup CR for on-demand base backup.',
      security: [{ bearerAuth: [] }],
    },
  }, async (request): Promise<{ data: CnpgBackupNowResponse }> => {
    const parsed = cnpgBackupNowRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      throw new ApiError('VALIDATION_ERROR', parsed.error.message, 400);
    }

    const kc = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kc);

    try {
      const result = await createBackupNow(
        k8s.custom,
        {
          namespace: parsed.data.namespace,
          clusterName: parsed.data.clusterName,
          description: parsed.data.description,
        },
        request.log,
      );
      const clients = { custom: k8s.custom, core: k8s.core };
      const userId = request.user?.sub;
      if (userId) {
        await enrollBackupTask(app.db, request.log, {
          userId, namespace: result.namespace, clusterName: result.clusterName, backupName: result.backupName,
        });
        // Not awaited: it follows the Backup for as long as it runs. It logs
        // through app.log, which outlives this request.
        void watchBackupRun(app.db, clients, app.log, result.namespace, result.backupName, { signal: watchers.signal });
      }
      return success(result);
    } catch (err) {
      if (err instanceof CnpgBackupNowError) {
        throw new ApiError('CNPG_BACKUP_NOW_FAILED', err.message, err.statusCode);
      }
      throw err;
    }
  });

  // GET /api/v1/admin/cnpg-backup-now/:namespace/:backupName
  //
  // One Backup's progress, for the modal "Backup now" opens and the task
  // center re-opens: phase, timing, instance, WAL range, and — when it
  // failed — barman-cloud's own error line. A Backup that no longer exists
  // answers `gone`, not 404: the modal says it was deleted.
  app.get('/admin/cnpg-backup-now/:namespace/:backupName', {
    schema: {
      tags: ['CnpgBackupNow'],
      summary: 'Read one CNPG Backup\'s progress.',
      security: [{ bearerAuth: [] }],
    },
  }, async (request): Promise<{ data: CnpgBackupRunStatus }> => {
    const { namespace, backupName } = request.params as { namespace: string; backupName: string };
    if (!NAMESPACE_RE.test(namespace) || !BACKUP_NAME_RE.test(backupName)) {
      throw new ApiError('VALIDATION_ERROR', 'namespace and backupName must be Kubernetes names', 400);
    }
    const kc = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    const k8s = createK8sClients(kc);
    try {
      return success(await readBackupRun({ custom: k8s.custom, core: k8s.core }, namespace, backupName, { onDemandOnly: true }));
    } catch (err) {
      request.log.warn({ err, namespace, backupName }, 'cnpg-backup-now: reading the Backup failed');
      throw new ApiError('CNPG_BACKUP_READ_FAILED', 'The Backup could not be read from Kubernetes; try again shortly.', 502);
    }
  });
}
