import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { eq } from 'drizzle-orm';
import { authenticate, requireRole, requireTenantRoleByMethod, requireTenantAccess } from '../../middleware/auth.js';
import { writeFileInputSchema, createDirectoryInputSchema, renameInputSchema, deleteInputSchema, bulkDeleteInputSchema, bulkMoveInputSchema, bulkCopyInputSchema, bulkChmodInputSchema, bulkChownInputSchema, copyInputSchema, archiveInputSchema, extractInputSchema, gitCloneInputSchema, chmodInputSchema, chownInputSchema, trashRestoreInputSchema, trashPurgeInputSchema, listDirectoryQuerySchema, readFileQuerySchema } from '@insula/api-contracts';
import type { TrashListResponse } from '@insula/api-contracts';
import { tenants } from '../../db/schema.js';
import { success, errorResponse } from '../../shared/response.js';
import { ApiError } from '../../shared/errors.js';
import { createK8sClients } from '../k8s-provisioner/k8s-client.js';
import { fileManagerRequest, streamToFileManager, streamFromFileManager, proxyToFileManagerStream, getFileManagerStatus, ensureFileManagerRunning, stopFileManager, ensureFileManagerReady, withReadyFileManager } from './service.js';
import type { K8sClients } from '../k8s-provisioner/k8s-client.js';
import { getFileManagerImage } from './image.js';
import { recordFileManagerAccess } from './idle-cleanup.js';
import { streamBulkPathOperation, failBulkStream, joinDestination, type BulkPathOutcome } from './bulk-stream.js';
import { getTrashRetentionDays, sweepTrashOpportunistically } from './trash-service.js';
import { noteTrashActivity, recordTrashSummary } from './trash-reconciler.js';
import { bodyField } from '../../shared/api-scope.js';

async function resolveNamespace(
  app: FastifyInstance,
  tenantId: string,
  // `allowDuringStorageOp` is for the two routes that MUST stay reachable while
  // a destructive resize is in flight: GET …/files/status (read-only; lets the
  // UI show "paused") and POST …/files/stop (idempotent down). Every other
  // route either starts file-manager or talks to it, and must be blocked —
  // see the storage-op guard below.
  opts: { allowDuringStorageOp?: boolean } = {},
): Promise<string> {
  const [tenant] = await app.db.select().from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) throw new ApiError('TENANT_NOT_FOUND', `Tenant '${tenantId}' not found`, 404);
  if (tenant.provisioningStatus !== 'provisioned') {
    throw new ApiError('NOT_PROVISIONED', 'Tenant must be provisioned before accessing files', 409);
  }
  // A destructive PVC resize quiesces the whole namespace — including the
  // file-manager sidecar — to 0 and waits for the PVC's RWO lock to release.
  // The tenant-panel keepalive (use-file-manager-keepalive.ts) POSTs
  // /files/start on mount, which would restart file-manager and re-grab that
  // lock, hanging `waitForQuiesced` until it times out and failing the resize.
  // Refuse file-manager start/access for the duration so the resize can
  // complete. `failed` is intentionally NOT blocked: by then the op has
  // rolled back (workloads unquiesced) and the tenant is usable again.
  const state = tenant.storageLifecycleState;
  if (!opts.allowDuringStorageOp && state !== 'idle' && state !== 'failed') {
    throw new ApiError(
      'STORAGE_OP_IN_PROGRESS',
      'The file manager is paused while a storage operation (resize / snapshot / restore) is in progress. It will be available again when the operation completes.',
      409,
      { storageLifecycleState: state },
    );
  }
  return tenant.kubernetesNamespace;
}

/**
 * Relay a streamed file-manager answer (a download, or NDJSON progress) to
 * the tenant. `run` takes the reply over and pipes what the file manager
 * sends; it is sent a second time when the file manager turned out to be
 * gone (withReadyFileManager).
 *
 * Once the reply is taken over Fastify no longer answers for it, so an
 * error after that point is answered here: with the error envelope when
 * nothing was sent yet, by ending the stream when it had started. A thrown
 * error there used to leave the tenant's request open with no answer.
 */
async function relayFromFileManager(
  request: FastifyRequest,
  reply: FastifyReply,
  k8sTenants: K8sClients,
  namespace: string,
  fallbackMessage: string,
  run: (directUrl: string | null) => Promise<void>,
): Promise<void> {
  let hijacked = false;
  try {
    await withReadyFileManager(k8sTenants, namespace, getFileManagerImage(), (directUrl) => {
      if (!hijacked) {
        reply.hijack();
        hijacked = true;
      }
      return run(directUrl);
    });
  } catch (err) {
    if (!hijacked) throw err;
    if (reply.raw.headersSent) {
      // Streaming already started: ending the connection is the only honest signal.
      try { reply.raw.end(); } catch { /* ignore */ }
      return;
    }
    const e = err as { upstreamStatus?: number; upstreamBody?: string };
    let code = 'FILE_ERROR';
    let status = e.upstreamStatus ?? 500;
    let message = fallbackMessage;
    if (err instanceof ApiError) {
      ({ code, status, message } = err);
    } else if (e.upstreamBody) {
      try {
        const parsed = JSON.parse(e.upstreamBody) as { error?: string; message?: string };
        message = parsed.error ?? parsed.message ?? message;
      } catch { /* non-JSON body: keep the generic message */ }
    } else if (e.upstreamStatus === undefined) {
      request.log.error({ err }, `[file-manager] ${fallbackMessage}`);
    }
    // Match errorResponse() so clients parse it like any other API error.
    const body = JSON.stringify(errorResponse(code, message, status, request.id));
    reply.raw.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) });
    reply.raw.end(body);
  }
}

/** A file delete is recoverable unless the body asks for `permanent`. */
function permanentIsDelete(request: FastifyRequest): 'write' | 'delete' {
  return bodyField(request, 'permanent') === true ? 'delete' : 'write';
}

export async function fileManagerRoutes(app: FastifyInstance): Promise<void> {
  // Support ?token= query param for <img src> (browser can't set Authorization
  // header). LOW-hardening: only honour it on safe, idempotent reads
  // (GET/HEAD) — the <img>/<a download> use case. A URL-embedded bearer token
  // leaks into access logs, the Referer header, and browser history, so a
  // mutating request (write/rm/rename/…) must present a real Authorization
  // header instead.
  app.addHook('onRequest', (request, _reply, done) => {
    const method = request.method.toUpperCase();
    if (!request.headers.authorization && (method === 'GET' || method === 'HEAD')) {
      const query = request.query as Record<string, string>;
      if (query.token) {
        request.headers.authorization = `Bearer ${query.token}`;
      }
    }
    done();
  });

  app.addHook('onRequest', authenticate);
  app.addHook('onRequest', requireTenantRoleByMethod());
  app.addHook('onRequest', requireTenantAccess());

  // Register content type parser for binary uploads — do NOT buffer the body.
  // The upload-raw route streams request.raw directly to the sidecar.
  app.addContentTypeParser('application/octet-stream', (_req, _payload, done) => {
    done(null, undefined);
  });
  // Accept multipart so the /upload handler can return a clean 410 Gone
  // instead of Fastify's generic "Unsupported Media Type" 415 (which the
  // error pipeline masks as a 500). We never actually parse the body —
  // the deprecated handler short-circuits before needing it.
  app.addContentTypeParser(/^multipart\//, (_req, _payload, done) => {
    done(null, undefined);
  });

  const getK8s = () => {
    const kubeconfigPath = (app.config as Record<string, unknown>).KUBECONFIG_PATH as string | undefined;
    return { k8sTenants: createK8sClients(kubeconfigPath), kubeconfigPath };
  };

  // GET /api/v1/tenants/:tenantId/files/status — check file manager pod status
  app.get('/tenants/:tenantId/files/status', {
    schema: { tags: ['Files'], summary: 'Get file manager status', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    // Stays reachable during a resize so the UI can keep polling and show the
    // file manager as paused rather than erroring.
    const namespace = await resolveNamespace(app, tenantId, { allowDuringStorageOp: true });
    const { k8sTenants } = getK8s();
    // Status polling counts as activity — without this, a UI that
    // sits on the loading screen for ~10min would have its pod
    // scaled back to 0 by the idle-cleanup loop while still being
    // actively waited-on by the user.
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const status = await getFileManagerStatus(k8sTenants, namespace);
    return success(status);
  });

  // POST /api/v1/tenants/:tenantId/files/start — start file manager pod
  app.post('/tenants/:tenantId/files/start', {
    schema: { tags: ['Files'], summary: 'Start file manager pod', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const namespace = await resolveNamespace(app, tenantId);
    const { k8sTenants } = getK8s();
    // initialReplicas=1: this endpoint's whole job is to START the file
    // manager, and it was the only "want it running" caller relying on the
    // default of 0 (service.ts passes 1 in all three of its call sites). With
    // 0, a spec mismatch recreated the Deployment at zero replicas and the
    // request reported "Pod is being created" while nothing was scheduled.
    await ensureFileManagerRunning(k8sTenants, namespace, getFileManagerImage(), 1);
    // Refresh idle timer so the cleanup loop doesn't immediately
    // scale the pod we just asked for back down. /start is a clear
    // user intent to USE the file-manager.
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const status = await getFileManagerStatus(k8sTenants, namespace);
    return success(status);
  });

  // POST /api/v1/tenants/:tenantId/files/stop — stop file manager pod
  app.post('/tenants/:tenantId/files/stop', {
    onRequest: [authenticate, requireRole('super_admin', 'admin')],
    schema: { tags: ['Files'], summary: 'Stop file manager pod', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    // Stopping is idempotent and harmless during a resize (quiesce already
    // scaled it to 0), so it stays reachable.
    const namespace = await resolveNamespace(app, tenantId, { allowDuringStorageOp: true });
    const { k8sTenants } = getK8s();
    await stopFileManager(k8sTenants, namespace);
    return success({ stopped: true });
  });

  // GET /api/v1/tenants/:tenantId/files/disk-usage — get disk usage
  app.get('/tenants/:tenantId/files/disk-usage', {
    schema: { tags: ['Files'], summary: 'Get disk usage', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();
    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/disk-usage', {});
    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to get disk usage', result.status);
    }
    // Retention rides along here because the panel needs it for the delete
    // dialog ("kept N days") BEFORE the recycle bin has ever been opened, and
    // disk-usage is already polled. Fetching the bin just to learn the policy
    // would list every entry for a single number.
    const trashRetentionDays = await getTrashRetentionDays(app.db);
    return success({ ...JSON.parse(result.body), trashRetentionDays });
  });

  // GET /api/v1/tenants/:tenantId/files/folder-size — calculate folder size
  app.get('/tenants/:tenantId/files/folder-size', {
    schema: { tags: ['Files'], summary: 'Calculate folder size', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, string>;
    if (!query.path) throw new ApiError('INVALID_FIELD_VALUE', 'path query parameter required', 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();
    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/folder-size', {
      query: { path: query.path },
    });
    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to calculate folder size', result.status);
    }
    return success(JSON.parse(result.body));
  });

  // GET /api/v1/tenants/:tenantId/files — list directory
  app.get('/tenants/:tenantId/files', {
    schema: { tags: ['Files'], summary: 'List directory', security: [{ bearerAuth: [] }] },
    config: { apiQuery: listDirectoryQuerySchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, string>;
    const path = query.path || '/';
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/ls', {
      query: { path },
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to list directory', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // GET /api/v1/tenants/:tenantId/files/read — read file content
  app.get('/tenants/:tenantId/files/read', {
    schema: { tags: ['Files'], summary: 'Read file content', security: [{ bearerAuth: [] }] },
    config: { apiQuery: readFileQuerySchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, string>;
    if (!query.path) throw new ApiError('INVALID_FIELD_VALUE', 'path query parameter required', 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/read', {
      query: { path: query.path },
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to read file', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // GET /api/v1/tenants/:tenantId/files/download — download file (streaming, no RAM buffering)
  app.get('/tenants/:tenantId/files/download', {
    schema: { tags: ['Files'], summary: 'Download file', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, string>;
    if (!query.path) throw new ApiError('INVALID_FIELD_VALUE', 'path query parameter required', 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    // Probe-first ready helper (inside relayFromFileManager): ~10 ms when
    // FM is healthy (most calls), skips the K8s API ensure+status round-trips
    // that previously made download/preview cold-start take 3-7 s.
    //
    // streamFromFileManager throws on non-2xx upstream BEFORE writing
    // any response headers (it drains a bounded 16 KiB error buffer
    // and re-throws with `upstreamStatus` + `upstreamBody`). On 2xx it
    // writes upstream headers to reply.raw and pipes the body. Either way
    // Fastify-compress is bypassed (reply.send is never called).
    await relayFromFileManager(request, reply, k8sTenants, namespace, 'Failed to download file', (directUrl) =>
      streamFromFileManager(kubeconfigPath, namespace, '/download', reply.raw, {
        query: { path: query.path },
        ...(directUrl ? { directUrl } : {}),
      }));
  });

  // POST /api/v1/tenants/:tenantId/files/mkdir — create directory
  app.post('/tenants/:tenantId/files/mkdir', {
    schema: { tags: ['Files'], summary: 'Create directory', security: [{ bearerAuth: [] }] },
    config: { apiBody: createDirectoryInputSchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = createDirectoryInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/mkdir', {
      method: 'POST',
      body: JSON.stringify({ path: parsed.data.path }),
      contentType: 'application/json',
    });

    if (result.status !== 201) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to create directory', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/write — write file content
  app.post('/tenants/:tenantId/files/write', {
    schema: { tags: ['Files'], summary: 'Write file content', security: [{ bearerAuth: [] }] },
    config: { apiBody: writeFileInputSchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = writeFileInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/write', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to write file', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/rename — rename/move
  app.post('/tenants/:tenantId/files/rename', {
    schema: { tags: ['Files'], summary: 'Rename file or directory', security: [{ bearerAuth: [] }] },
    config: { apiBody: renameInputSchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = renameInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/rename', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to rename', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/delete — delete file or directory
  // Uses POST instead of DELETE because K8s API proxy can strip DELETE body
  app.post('/tenants/:tenantId/files/delete', {
    schema: { tags: ['Files'], summary: 'Delete file or directory', security: [{ bearerAuth: [] }] },
    // Moving to the recycle bin is recoverable (write); `permanent` is not (delete).
    config: { apiScope: permanentIsDelete, apiBody: deleteInputSchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = deleteInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/rm', {
      method: 'POST',
      body: JSON.stringify({ ...parsed.data, actor: request.user?.sub ?? null }),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to delete', result.status);
    }

    const payload = JSON.parse(result.body);
    // Mark the bin non-empty so the reconciler can find this tenant later
    // without starting their pod just to look.
    if (payload.trashed) await noteTrashActivity(app.db, tenantId);
    // Deleting is the natural moment to expire old entries: the pod is warm and
    // the tenant is already paying attention to their storage.
    sweepTrashOpportunistically(app.db, k8sTenants, kubeconfigPath, namespace);
    return success(payload);
  });

  // ─── Bulk operations over a selection ──────────────────────────────────────
  //
  // ONE request per selection, NDJSON progress streamed back in the same frame
  // shapes /files/archive and /files/extract already use.
  //
  // The panel used to loop the single-path endpoint once per selected file.
  // Delete looped sequentially; move and copy were worse — `paths.map()` +
  // `Promise.all` put every request in flight at once. A production move of
  // ~120 files fired 62 requests in two seconds, tripped the
  // global rate limit (100/window), and the 429s hit the panel's directory
  // listings and /files/status too — so the page looked dead while the moves
  // that HAD got through kept running. The `Promise.all` rejected on the first
  // 429, so the user was told "Too many requests" about a move that had partly
  // succeeded. See `bulkOperationResultSchema` in @insula/api-contracts.
  //
  // Every route below follows the same shape:
  //   parse → resolve namespace → record last-access ONCE → hijack → stream.
  //
  // Order matters: `resolveNamespace` can throw (tenant gone, storage op in
  // flight) and must do so BEFORE the reply is hijacked, or the error handler
  // has no response left to write a proper envelope to.
  //
  // `recordFileManagerAccess` is called once for the whole batch, never per
  // path — it PATCHes the file-manager Deployment, and doing that per file
  // turned one selection into dozens of concurrent writes on one object.

  /** Run one sidecar call and translate its reply into a per-path outcome. */
  const bulkSidecarCall = async (
    namespace: string,
    sidecarPath: string,
    body: Record<string, unknown>,
  ): Promise<BulkPathOutcome> => {
    const { k8sTenants, kubeconfigPath } = getK8s();
    const result = await fileManagerRequest(
      k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), sidecarPath,
      { method: 'POST', body: JSON.stringify(body), contentType: 'application/json' },
    );
    if (result.status === 200) {
      let trashedId: string | undefined;
      try {
        trashedId = (JSON.parse(result.body) as { trashEntry?: { id?: string } }).trashEntry?.id;
      } catch { /* non-JSON body — the operation still succeeded */ }
      return { ok: true, trashedId };
    }
    let error = `HTTP ${result.status}`;
    try { error = (JSON.parse(result.body) as { error?: string }).error || error; } catch { /* non-JSON body */ }
    return { ok: false, error };
  };

  // POST /api/v1/tenants/:tenantId/files/bulk-delete — delete many paths
  app.post('/tenants/:tenantId/files/bulk-delete', {
    schema: { tags: ['Files'], summary: 'Delete many files or directories', security: [{ bearerAuth: [] }] },
    config: { apiScope: permanentIsDelete, apiBody: bulkDeleteInputSchema },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = bulkDeleteInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();
    const { paths, permanent } = parsed.data;
    const actor = request.user?.sub ?? null;

    reply.hijack();
    try {
      const summary = await streamBulkPathOperation(reply.raw, paths, (path) =>
        // `permanent` rides on EVERY path in the batch — the opt-out is a
        // property of the user's choice in the dialog, not of one entry.
        bulkSidecarCall(namespace, '/rm', { path, permanent, actor }));

      if (!permanent && summary.succeeded.length > 0) await noteTrashActivity(app.db, tenantId);
      sweepTrashOpportunistically(app.db, k8sTenants, kubeconfigPath, namespace);
    } catch (err) {
      failBulkStream(reply.raw, err instanceof Error ? err.message : String(err));
    }
  });

  // POST /api/v1/tenants/:tenantId/files/bulk-move — move many paths into a dir
  app.post('/tenants/:tenantId/files/bulk-move', {
    schema: { tags: ['Files'], summary: 'Move many files or directories', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = bulkMoveInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { paths, destDir } = parsed.data;

    reply.hijack();
    try {
      await streamBulkPathOperation(reply.raw, paths, (path) =>
        bulkSidecarCall(namespace, '/rename', { oldPath: path, newPath: joinDestination(destDir, path) }));
    } catch (err) {
      failBulkStream(reply.raw, err instanceof Error ? err.message : String(err));
    }
  });

  // POST /api/v1/tenants/:tenantId/files/bulk-copy — copy many paths into a dir
  app.post('/tenants/:tenantId/files/bulk-copy', {
    schema: { tags: ['Files'], summary: 'Copy many files or directories', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = bulkCopyInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { paths, destDir } = parsed.data;

    reply.hijack();
    try {
      await streamBulkPathOperation(reply.raw, paths, (path) =>
        bulkSidecarCall(namespace, '/copy', { sourcePath: path, destPath: joinDestination(destDir, path) }));
    } catch (err) {
      failBulkStream(reply.raw, err instanceof Error ? err.message : String(err));
    }
  });

  // POST /api/v1/tenants/:tenantId/files/bulk-chmod — chmod many paths
  app.post('/tenants/:tenantId/files/bulk-chmod', {
    schema: { tags: ['Files'], summary: 'Change permissions on many entries', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = bulkChmodInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { paths, mode, recursive } = parsed.data;

    reply.hijack();
    try {
      await streamBulkPathOperation(reply.raw, paths, (path) =>
        bulkSidecarCall(namespace, '/chmod', { path, mode, recursive }));
    } catch (err) {
      failBulkStream(reply.raw, err instanceof Error ? err.message : String(err));
    }
  });

  // POST /api/v1/tenants/:tenantId/files/bulk-chown — chown many paths
  app.post('/tenants/:tenantId/files/bulk-chown', {
    schema: { tags: ['Files'], summary: 'Change ownership on many entries', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = bulkChownInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { paths, uid, gid, owner, group, recursive } = parsed.data;

    reply.hijack();
    try {
      await streamBulkPathOperation(reply.raw, paths, (path) =>
        bulkSidecarCall(namespace, '/chown', { path, uid, gid, owner, group, recursive }));
    } catch (err) {
      failBulkStream(reply.raw, err instanceof Error ? err.message : String(err));
    }
  });

  // ─── Recycle bin ───────────────────────────────────────────────────────────

  // GET /api/v1/tenants/:tenantId/files/trash — list trashed entries
  app.get('/tenants/:tenantId/files/trash', {
    schema: { tags: ['Files'], summary: 'List recycle-bin entries', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/trash/list', { method: 'GET' });
    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to list trash', result.status);
    }

    // Retention travels with the listing so the UI shows a real "purged in N
    // days" instead of duplicating the policy client-side.
    const retentionDays = await getTrashRetentionDays(app.db);
    const body = JSON.parse(result.body) as Omit<TrashListResponse, 'retentionDays'>;

    // Authoritative refresh of the reconciler's cache — this is a real read of
    // the bin, so it beats anything inferred from delete traffic.
    const oldest = body.entries.reduce<string | null>(
      (acc, e) => (acc === null || e.deletedAt < acc ? e.deletedAt : acc), null,
    );
    await recordTrashSummary(app.db, tenantId, {
      count: body.entries.length,
      oldestDeletedAt: oldest,
      usedBytes: body.usedBytes,
    });

    return success({ ...body, retentionDays });
  });

  // POST /api/v1/tenants/:tenantId/files/trash/restore — restore one entry
  app.post('/tenants/:tenantId/files/trash/restore', {
    schema: { tags: ['Files'], summary: 'Restore an entry from the recycle bin', security: [{ bearerAuth: [] }] },
    // Putting a trashed file back overwrites nothing — not the destructive "restore".
    config: { apiScope: 'write', apiBody: trashRestoreInputSchema },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = trashRestoreInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/trash/restore', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      // 409 carries the occupied path so the panel can offer "restore
      // alongside" or "overwrite" without a second round-trip.
      throw new ApiError(
        result.status === 409 ? 'FILE_EXISTS' : 'FILE_ERROR',
        err.error || 'Failed to restore',
        result.status,
        err.conflictPath ? { conflictPath: err.conflictPath } : undefined,
      );
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/trash/purge — delete entries for good
  //
  // The tenant may purge explicit ids or empty the bin. `olderThanDays` is
  // deliberately NOT accepted here — expiry is platform policy, driven by the
  // reconciler and the opportunistic sweep, and letting a panel request set it
  // would let any tenant expire their own bin on someone else's schedule.
  app.post('/tenants/:tenantId/files/trash/purge', {
    schema: { tags: ['Files'], summary: 'Permanently delete recycle-bin entries', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = trashPurgeInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/trash/purge', {
      method: 'POST',
      body: JSON.stringify({ ids: parsed.data.ids ?? null, all: parsed.data.all === true }),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to purge trash', result.status);
    }

    // Re-read the bin so the reconciler's cache reflects the purge instead of
    // continuing to advertise entries that are gone.
    const summary = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/trash/summary', { method: 'GET' });
    if (summary.status === 200) await recordTrashSummary(app.db, tenantId, JSON.parse(summary.body));

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/copy — copy file or directory
  app.post('/tenants/:tenantId/files/copy', {
    schema: { tags: ['Files'], summary: 'Copy file or directory', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = copyInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/copy', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to copy', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/archive — create archive
  app.post('/tenants/:tenantId/files/archive', {
    schema: { tags: ['Files'], summary: 'Create archive from files', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = archiveInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    // Streamed NDJSON, not a buffered call: archiving a large tree runs for
    // minutes and the panel shows a running file count while it does. Same
    // relay as /fetch-url and /clone-site.
    await relayFromFileManager(request, reply, k8sTenants, namespace, 'The file manager request failed', (directUrl) =>
      proxyToFileManagerStream(
        kubeconfigPath, namespace, '/archive', JSON.stringify(parsed.data), reply.raw,
        directUrl ? { directUrl } : {},
      ));
  });

  // POST /api/v1/tenants/:tenantId/files/extract — extract archive
  app.post('/tenants/:tenantId/files/extract', {
    schema: { tags: ['Files'], summary: 'Extract archive', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = extractInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    // Streamed NDJSON. A buffered call could not report progress AND held the
    // whole extraction behind one request timeout; a 14k-entry archive took
    // minutes of silence before failing. Same relay as /fetch-url.
    await relayFromFileManager(request, reply, k8sTenants, namespace, 'The file manager request failed', (directUrl) =>
      proxyToFileManagerStream(
        kubeconfigPath, namespace, '/extract', JSON.stringify(parsed.data), reply.raw,
        directUrl ? { directUrl } : {},
      ));
  });

  // POST /api/v1/tenants/:tenantId/files/git-clone — clone git repository
  app.post('/tenants/:tenantId/files/git-clone', {
    schema: { tags: ['Files'], summary: 'Clone git repository', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = gitCloneInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/git-clone', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 201) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to clone repository', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/chmod — change file/directory permissions
  app.post('/tenants/:tenantId/files/chmod', {
    schema: { tags: ['Files'], summary: 'Change file or directory permissions', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = chmodInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/chmod', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to change permissions', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/chown — change file/directory ownership
  app.post('/tenants/:tenantId/files/chown', {
    schema: { tags: ['Files'], summary: 'Change file or directory ownership', security: [{ bearerAuth: [] }] },
  }, async (request) => {
    const { tenantId } = request.params as { tenantId: string };
    const parsed = chownInputSchema.safeParse(request.body);
    if (!parsed.success) throw new ApiError('INVALID_FIELD_VALUE', parsed.error.issues[0].message, 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    const result = await fileManagerRequest(k8sTenants, kubeconfigPath, namespace, getFileManagerImage(), '/chown', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
      contentType: 'application/json',
    });

    if (result.status !== 200) {
      const err = JSON.parse(result.body);
      throw new ApiError('FILE_ERROR', err.error || 'Failed to change ownership', result.status);
    }

    return success(JSON.parse(result.body));
  });

  // POST /api/v1/tenants/:tenantId/files/upload-raw — streaming raw binary upload
  // Body limit raised to effectively unbounded (5 TiB; Fastify rejects 0).
  // The route never buffers anyway — request.raw is piped straight to the
  // sidecar. Only the PVC quota actually gates upload size.
  app.post('/tenants/:tenantId/files/upload-raw', {
    bodyLimit: 5 * 1024 * 1024 * 1024 * 1024,
    schema: { tags: ['Files'], summary: 'Upload file (raw binary, streaming)', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const query = request.query as Record<string, string>;
    if (!query.path) throw new ApiError('INVALID_FIELD_VALUE', 'path query parameter required', 400);
    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    // The body streams straight through, so the upload cannot be sent twice:
    // ask the file manager (~10 ms) instead of trusting the 10 s ready cache,
    // which would send it to one that has just gone.
    const { directUrl } = await ensureFileManagerReady(k8sTenants, namespace, getFileManagerImage(), { skipCache: true });

    // Forward `offset` query param to enable parallel-chunked uploads.
    // When the tenant splits a file into N chunks and POSTs each with
    // ?offset=<absolute byte offset>, the sidecar pwrites at that
    // offset without truncating — so concurrent chunks land in their
    // correct slot and the file is whole when all chunks complete.
    // `total` carries the FINAL length of the whole file so the sidecar can
    // set the file's length exactly and drop any tail left by a previous,
    // larger upload to the same path (see handleWriteRaw). Order-independent,
    // so it rides on every chunk rather than only the first.
    const fwdQuery: Record<string, string> = { path: query.path };
    if (query.offset !== undefined) fwdQuery.offset = query.offset;
    if (query.total !== undefined) fwdQuery.total = query.total;

    // Stream the raw request body directly to the sidecar
    const result = await streamToFileManager(kubeconfigPath, namespace, '/write-raw', request.raw, {
      contentType: 'application/octet-stream',
      contentLength: request.headers['content-length'],
      query: fwdQuery,
      ...(directUrl ? { directUrl } : {}),
    });

    if (result.status !== 200) {
      let errMsg = 'Failed to upload';
      try { errMsg = JSON.parse(result.body).error || errMsg; } catch { /* ignore parse error */ }
      throw new ApiError('FILE_ERROR', errMsg, result.status);
    }

    return reply.send(success(JSON.parse(result.body)));
  });

  // POST /api/v1/tenants/:tenantId/files/upload — deprecated multipart path.
  // Responds 410 Gone with a pointer to /upload-raw. The multipart handler
  // used to buffer the whole request body in memory inside the sidecar pod
  // (limits.memory=128Mi), which meant any upload over ~80 MiB OOM-killed
  // the sidecar. The streaming /upload-raw replacement has no in-RAM buffer
  // and is what the UI has used from the start. This stub stays so any
  // external tool still hitting the old URL gets a clear error instead of
  // a 404 guessing game.
  app.post('/tenants/:tenantId/files/upload', {
    schema: { tags: ['Files'], summary: 'Upload file (deprecated — use /upload-raw)', security: [{ bearerAuth: [] }] },
  }, async (_request, reply) => {
    return reply.status(410).send({
      error: {
        code: 'DEPRECATED_ENDPOINT',
        message: 'Multipart /files/upload was removed. Stream the body to /files/upload-raw instead (Content-Type: application/octet-stream, path=<dest> query).',
      },
    });
  });

  // POST /api/v1/tenants/:tenantId/files/fetch-url — download file from URL
  // Uses streaming proxy (not buffered fileManagerRequest) for real-time progress
  app.post('/tenants/:tenantId/files/fetch-url', {
    schema: { tags: ['Files'], summary: 'Download file from URL to PVC', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const { url, path: destPath, force } = request.body as { url?: string; path?: string; force?: boolean };
    if (!url || !destPath) throw new ApiError('MISSING_REQUIRED_FIELD', 'url and path required', 400);

    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    await relayFromFileManager(request, reply, k8sTenants, namespace, 'The file manager request failed', (directUrl) =>
      proxyToFileManagerStream(
        kubeconfigPath,
        namespace,
        '/fetch-url',
        JSON.stringify({ url, path: destPath, force: force ?? false }),
        reply.raw,
        directUrl ? { directUrl } : {},
      ));
  });

  // POST /api/v1/tenants/:tenantId/files/clone-site — clone entire website
  app.post('/tenants/:tenantId/files/clone-site', {
    schema: { tags: ['Files'], summary: 'Clone website to PVC', security: [{ bearerAuth: [] }] },
  }, async (request, reply) => {
    const { tenantId } = request.params as { tenantId: string };
    const { url, path: destPath, maxPages, maxDepth, prettifyHtml, prettifyCss, prettifyJs } = request.body as {
      url?: string; path?: string; maxPages?: number; maxDepth?: number;
      prettifyHtml?: boolean; prettifyCss?: boolean; prettifyJs?: boolean;
    };
    if (!url || !destPath) throw new ApiError('MISSING_REQUIRED_FIELD', 'url and path required', 400);

    const namespace = await resolveNamespace(app, tenantId);
    recordFileManagerAccess(namespace, getK8s().k8sTenants);
    const { k8sTenants, kubeconfigPath } = getK8s();

    await relayFromFileManager(request, reply, k8sTenants, namespace, 'The file manager request failed', (directUrl) =>
      proxyToFileManagerStream(
        kubeconfigPath,
        namespace,
        '/clone-site',
        JSON.stringify({ url, path: destPath, maxPages: maxPages ?? 50, maxDepth: maxDepth ?? 3, prettifyHtml: prettifyHtml ?? false, prettifyCss: prettifyCss ?? false, prettifyJs: prettifyJs ?? false }),
        reply.raw,
        directUrl ? { directUrl } : {},
      ));
  });
}
