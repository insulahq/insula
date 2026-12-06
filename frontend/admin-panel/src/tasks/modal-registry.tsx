// Task target modal registry.
//
// `TaskTarget.modal` is a string key into this registry. Adding a new
// task kind that opens a modal requires touching this file (intended
// friction — the chip stays free of per-kind switch statements).

import { lazy, Suspense, type ComponentType } from 'react';

interface ModalCloseProps {
  readonly onClose: () => void;
}

interface RegistryEntry {
  readonly Component: ComponentType<Record<string, unknown> & ModalCloseProps>;
}

const TransitionProgressModal = lazy(() => import('@/components/TransitionProgressModal'));
const BulkProgressModal = lazy(() => import('@/components/BulkProgressModal'));
const OperationProgressModal = lazy(() => import('@/components/OperationProgressModal'));
const ProvisioningProgressModal = lazy(() => import('@/components/ProvisioningProgressModal'));
const ApplyHaProgressModal = lazy(() => import('@/components/ApplyHaProgressModal'));
// long-running mail ops registered with the task center.
// `mail-operation` is the generic kind for port-exposure flips +
// snapshot triggers (one-page lifecycle visible via task chip).
// `mail-migration` reuses the dedicated migration modal that already
// polls /admin/mail/migrate/:runId (per-step state machine UI).
const MailTaskProgressModal = lazy(() => import('@/components/MailTaskProgressModal'));
const MailMigrationProgressModal = lazy(() => import('@/components/MailMigrationProgressModal'));
// Phase 10 of snapshot-storage overhaul. Speedtest is a
// platform-scoped op (NOT tenant-scoped) — modal polls /me/tasks +
// /admin/backup-configs for the latest result.
const SpeedtestProgressModal = lazy(() => import('@/components/SpeedtestProgressModal'));
// Phase 4b PITR progress modal — chip click re-opens the
// step-stream timeline pointed at the in-flight Job. Without this
// the task's target was `type: 'route'` to the API path which 404'd.
const PitrProgressModal = lazy(() => import('@/components/backups/PitrProgressModal'));
// snapshot create enrolls a `storage.snapshot` task with a
// `snapshot-create` modal target so the chip re-opens this progress modal.
// an on-demand tenant bundle. The task used to target the route
// `/tenants/<id>?tab=backups`, which reaches the page but not the progress —
// and in the TENANT panel that path does not exist at all. Both panels now
// re-open their own bundle modal instead.
const AdminBundleProgressModal = lazy(async () => ({
  default: (await import('@/components/AdminBundleProgressModal')).AdminBundleProgressModal,
}));
const SnapshotCreateProgressModal = lazy(() => import('@/components/SnapshotCreateProgressModal'));
// an in-place tenant snapshot restore records a step timeline; its
// `storage.restore` task targets `snapshot-restore` ({ operationId, tenantId })
// so the chip re-opens the step-by-step view instead of the generic one.
const SnapshotRestoreProgressModal = lazy(() => import('@/components/SnapshotRestoreProgressModal'));
// platform upgrade (ADR-045 re-pin). The apply enrolls a
// `platform.upgrade` task with `target.modal = 'platform-upgrade'` so the chip
// re-opens live roll progress + post-flight convergence.
const PlatformUpgradeProgressModal = lazy(() => import('@/components/PlatformUpgradeProgressModal'));
// additive apex-DNS repair. Detection is passive; this modal only
// appears for the operator-invoked fix, and the chip re-opens it so closing the
// modal never abandons an in-flight repair.
const DnsApexDriftTaskModal = lazy(() => import('@/components/DnsApexDriftTaskModal'));
// on-demand TLS certificate reissue (ADR-058 follow-up). The
// chip re-opens the step checklist, which carries cert-manager's own
// message for a stuck order.
const TlsReissueTaskModal = lazy(() => import('@/components/TlsReissueTaskModal'));
// tenant recovery from an off-site bundle (Disaster Recovery → Recover
// Tenant / Recover All). The recovery runs on the server as a `dr.recover`
// task (the batch as `dr.recover-all`, with one child per tenant); the chip
// re-opens the step-by-step view, so closing it never abandons a recovery.
const DrRecoverProgressModal = lazy(() => import('@/components/DrRecoverProgressModal'));
const DrRecoverAllProgressModal = lazy(() => import('@/components/DrRecoverAllProgressModal'));
// an operator's "Backup now" of a system database (`postgres.backup`). The
// chip re-opens its step view until the Backup completes or fails.
const PostgresBackupProgressModal = lazy(() => import('@/components/backups/PostgresBackupProgressModal'));
// a restore cart's run (`restore.cart`). /execute runs the whole cart before it
// answers; the chip re-opens the item-by-item view, so leaving the cart page
// never loses sight of a restore.
const RestoreCartProgressTaskModal = lazy(() => import('@/components/RestoreCartProgressTaskModal'));

// Registry: modal key (matches `TaskTarget.modal`) → component. The
// chip wraps the rendered component in <Suspense> so the lazy import
// doesn't block the chip click handler.
//
// Each entry below corresponds to one or more `kind` values on the
// task row. The backend chooses `target.modal = 'foo'` and supplies
// the matching `target.modalProps` shape:
//
//   transition            → TransitionProgressModal     (tenant.transition)
//   bulk                  → BulkProgressModal           (tenant.*.bulk)
//   operation             → OperationProgressModal      (storage.*)
//   snapshot-restore      → SnapshotRestoreProgressModal (storage.restore, in-place snapshot revert)
//   provisioning          → ProvisioningProgressModal   (tenant.provision)
//   platform-storage-apply→ ApplyHaProgressModal        (storage.tier-flip)
//   mail-operation        → MailTaskProgressModal       (mail.port-exposure, mail.snapshot.trigger, webmail.engine-flip)
//   mail-migration        → MailMigrationProgressModal  (mail.migration)
//   dr-recover            → DrRecoverProgressModal      (dr.recover)
//   dr-recover-all        → DrRecoverAllProgressModal   (dr.recover-all)
//   restore-cart-progress → RestoreCartProgressTaskModal (restore.cart)
//   postgres-backup-progress → PostgresBackupProgressModal (postgres.backup)
//
// Surfaces without a dedicated modal use `target.type = 'route'`
// instead.
const REGISTRY: Record<string, RegistryEntry> = {
  'admin-bundle-progress': {
    Component: AdminBundleProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  transition: {
    Component: TransitionProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  bulk: {
    Component: BulkProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  operation: {
    Component: OperationProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  provisioning: {
    Component: ProvisioningProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'platform-storage-apply': {
    Component: ApplyHaProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'dns-apex-drift-fix': {
    Component: DnsApexDriftTaskModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'tls-cert-reissue': {
    Component: TlsReissueTaskModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'mail-operation': {
    Component: MailTaskProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'mail-migration': {
    Component: MailMigrationProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'backup-speedtest': {
    Component: SpeedtestProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'pitr-progress': {
    Component: PitrProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'snapshot-create': {
    Component: SnapshotCreateProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'snapshot-restore': {
    Component: SnapshotRestoreProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'platform-upgrade': {
    Component: PlatformUpgradeProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'dr-recover': {
    Component: DrRecoverProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'dr-recover-all': {
    Component: DrRecoverAllProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'restore-cart-progress': {
    Component: RestoreCartProgressTaskModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
  'postgres-backup-progress': {
    Component: PostgresBackupProgressModal as unknown as ComponentType<Record<string, unknown> & ModalCloseProps>,
  },
};

interface TaskModalHostProps {
  readonly modal: string;
  readonly props: Record<string, unknown>;
  readonly onClose: () => void;
}

/**
 * Lookup + render the modal that matches `target.modal`. Unknown keys
 * render nothing (and log a console warning) so a missing registry
 * entry doesn't crash the chip.
 */
export function TaskModalHost({ modal, props, onClose }: TaskModalHostProps) {
  const entry = REGISTRY[modal];
  if (!entry) {
    if (typeof console !== 'undefined') {
      console.warn(`[task-center] no modal registered for key "${modal}"`);
    }
    return null;
  }
  const { Component } = entry;
  return (
    <Suspense fallback={null}>
      <Component {...props} onClose={onClose} />
    </Suspense>
  );
}
