import type { ApiEnvelope, MonitoringAlert } from '@insula/api-contracts';
import { useQuery } from '@tanstack/react-query';
import { apiFetch } from '@/lib/api-client';

/**
 * The platform's real alerting surface: rows the SLO evaluator writes to
 * alert_state. Never derive alerts from the audit log: a routine 401 on
 * /api/v1/auth/refresh is the refresh flow working, not a warning.
 */
export function useMonitoringAlerts() {
  return useQuery({
    queryKey: ['monitoring', 'alerts'],
    queryFn: () => apiFetch<ApiEnvelope<readonly MonitoringAlert[]>>('/api/v1/admin/monitoring/alerts'),
    // The evaluator runs on its own cadence; polling faster than it evaluates
    // just adds load without adding truth.
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
}

/** Firing now — the only thing that should ever colour a card red. */
export function firingAlerts(alerts: readonly MonitoringAlert[]): readonly MonitoringAlert[] {
  return alerts.filter((a) => a.state === 'firing');
}

/** Everything that has stopped firing — history, not a problem. */
export function resolvedAlerts(alerts: readonly MonitoringAlert[]): readonly MonitoringAlert[] {
  return alerts.filter((a) => a.state !== 'firing');
}
