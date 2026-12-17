import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { MutationCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TASK_CENTER_QUERY_KEY } from '@/hooks/use-task-center';
import Layout from '@/components/layout/Layout';
import ProtectedRoute from '@/components/layout/ProtectedRoute';
import RouteFallback from '@insula/ui-shared/components/RouteFallback';
import TabRoute from '@/routes/TabRoute';
const Login = lazy(() => import('@/pages/Login'));
const Dashboard = lazy(() => import('@/pages/Dashboard'));
const Domains = lazy(() => import('@/pages/Domains'));
const Applications = lazy(() => import('@/pages/Applications'));
const CronJobs = lazy(() => import('@/pages/CronJobs'));
const Backups = lazy(() => import('@/pages/Backups'));
const TenantRestoreCart = lazy(() => import('@/pages/RestoreCart'));
const Email = lazy(() => import('@/pages/Email'));
const Files = lazy(() => import('@/pages/Files'));
const Snapshots = lazy(() => import('@/pages/Snapshots'));
const Settings = lazy(() => import('@/pages/Settings'));
const OidcProviders = lazy(() => import('@/pages/settings/OidcProviders'));
const MtlsProviders = lazy(() => import('@/pages/settings/MtlsProviders'));
const OpenZitiProviders = lazy(() => import('@/pages/settings/OpenZitiProviders'));
const ZrokProviders = lazy(() => import('@/pages/settings/ZrokProviders'));
const UserSettings = lazy(() => import('@/pages/UserSettings'));
const DomainDetail = lazy(() => import('@/pages/DomainDetail'));
const RouteDetail = lazy(() => import('@/pages/RouteDetail'));
const SubUsers = lazy(() => import('@/pages/SubUsers'));
const DatabaseManager = lazy(() => import('@/pages/DatabaseManager'));
const SshKeys = lazy(() => import('@/pages/SshKeys'));
const SftpUsers = lazy(() => import('@/pages/SftpUsers'));
const Monitoring = lazy(() => import('@/pages/Monitoring'));
const Notifications = lazy(() => import('@/pages/Notifications'));
const NotificationPreferences = lazy(() => import('@/pages/NotificationPreferences'));
const Placeholder = lazy(() => import('@insula/ui-shared/pages/Placeholder'));
const OAuthConsent = lazy(() => import('@/pages/OAuthConsent'));
import LifecycleGate from '@/components/LifecycleGate';
import ErrorBoundary from '@/components/ErrorBoundary';

// MutationCache subscriber refreshes the Task Center chip after every
// successful mutation so a freshly-triggered task row surfaces in the
// chip immediately, instead of waiting for the next 3 s poll. Skips
// task-center-internal mutations to avoid feedback loops.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      staleTime: 30_000,
      refetchOnWindowFocus: false,
    },
  },
  mutationCache: new MutationCache({
    onSuccess: (_data, _vars, _ctx, mutation) => {
      const key = mutation.options.mutationKey;
      if (Array.isArray(key) && key[0] === 'task-center') return;
      void queryClient.invalidateQueries({ queryKey: TASK_CENTER_QUERY_KEY });
    },
  }),
});

export default function App() {
  return (
    <ErrorBoundary>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
          <Route path="/login" element={<Login />} />
          {/* AI-agent (MCP) OAuth consent: signed in, but outside the app chrome. */}
          <Route path="/oauth/consent" element={<ProtectedRoute><OAuthConsent /></ProtectedRoute>} />
          <Route
            element={
              <ProtectedRoute>
                <Layout />
              </ProtectedRoute>
            }
          >
            {/* Always-allowed routes (admin/user-facing account info that stays
                visible during suspension):
                  Dashboard — overall state summary
                  settings — subscription details
                  notifications — account notifications
                  user-settings — profile/password
                  resource-usage — read-only metrics  */}
            <Route index element={<Dashboard />} />
            <Route path="settings" element={<Settings />} />
            <Route path="settings/oidc-providers" element={<OidcProviders />} />
            <Route path="settings/mtls-providers" element={<MtlsProviders />} />
            <Route path="settings/openziti-providers" element={<OpenZitiProviders />} />
            <Route path="settings/zrok-providers" element={<ZrokProviders />} />
            <Route path="monitoring/:tab?" element={<TabRoute page="/monitoring"><Monitoring /></TabRoute>} />
            {/* The page was Resource Usage before Traffic joined it. Old links
                and bookmarks redirect to the tab they meant — a redirect, not
                a second mount, so Monitoring keeps exactly one canonical URL
                and does not appear twice in search. `<page>/:tab?` routes
                carry the tab in the path; tabs live in routes/tabbed-pages.ts. */}
            <Route
              path="resource-usage"
              element={<Navigate to="/monitoring/resource-usage" replace />}
            />
            <Route path="notifications" element={<Notifications />} />
            <Route path="notification-preferences" element={<NotificationPreferences />} />
            <Route path="user-settings" element={<UserSettings />} />

            {/* Gated routes (blocked on suspend/archived, or during any
                non-idle storage lifecycle op). */}
            <Route path="domains" element={<LifecycleGate><Domains /></LifecycleGate>} />
            <Route path="domains/:domainId" element={<LifecycleGate><DomainDetail /></LifecycleGate>} />
            <Route path="domains/:domainId/routes/:routeId" element={<LifecycleGate><RouteDetail /></LifecycleGate>} />
            <Route path="applications/:tab?" element={<LifecycleGate><TabRoute page="/applications"><Applications /></TabRoute></LifecycleGate>} />
            <Route path="cron-jobs" element={<LifecycleGate><CronJobs /></LifecycleGate>} />
            <Route path="files" element={<LifecycleGate><Files /></LifecycleGate>} />
            <Route path="snapshots" element={<LifecycleGate allowDuringStorageOp><Snapshots /></LifecycleGate>} />
            <Route path="email/:tab?" element={<LifecycleGate><TabRoute page="/email"><Email /></TabRoute></LifecycleGate>} />
            <Route path="backups" element={<LifecycleGate><Backups /></LifecycleGate>} />
            <Route path="backups/restore/:bundleId" element={<LifecycleGate><TenantRestoreCart /></LifecycleGate>} />
            <Route path="users" element={<LifecycleGate><SubUsers /></LifecycleGate>} />
            <Route path="ssh-keys" element={<LifecycleGate><SshKeys /></LifecycleGate>} />
            <Route path="sftp" element={<LifecycleGate><SftpUsers /></LifecycleGate>} />
            {/* Private Workers moved onto the Applications page, after Custom
                Containers. Old links and bookmarks land on that tab. */}
            <Route path="private-workers" element={<Navigate to="/applications/workers" replace />} />
            <Route path="database-manager" element={<LifecycleGate><DatabaseManager /></LifecycleGate>} />
            <Route path="*" element={<Placeholder title="Page Not Found" />} />
          </Route>
        </Routes>
        </Suspense>
      </BrowserRouter>
    </QueryClientProvider>
    </ErrorBoundary>
  );
}
