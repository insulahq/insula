/**
 * The edge guards on the mail web surfaces — webmail and the Stalwart host
 * (web admin + JMAP) — the runtime half of their manifests.
 *
 * Every other platform UI runs `crowdsec` first and the WAF (`waf-body-limit`
 * then `modsecurity-crs`) after its auth gate (system-settings/
 * ingress-reconciler.ts PANEL_EDGE_GUARDS). These two IngressRoutes had
 * neither: webmail's login and the Stalwart admin login were reachable by any
 * address CrowdSec had banned, with no request inspection at all.
 *
 * Both IngressRoutes are `kustomize.toolkit.fluxcd.io/reconcile: disabled`
 * (R16 seed-then-disown), so the manifest change reaches fresh installs only;
 * this converges running clusters, on every webmail-router tick.
 *
 * What a mailbox owner writes reads as injection to the CRS, so the two routes
 * that carry it — the JMAP API and webmail — get the WAF only together with
 * the exclusion that lets mail through (modsec-crs 9000118 for the Stalwart
 * host, 9000119 for webmail). Those exclusions are host-scoped, rendered with
 * the cluster's apex, and loaded by the sidecar only when it restarts. So the
 * WAF goes onto such a route when, and only when, the sidecar RUNS an
 * exclusion whose host pattern matches that route's host: a renamed webmail
 * host, or a boot before the release's exclusions are live, keeps CrowdSec
 * without the WAF instead of refusing ordinary mail. The Stalwart admin route
 * carries no mail and always gets both.
 *
 * ONE carve-out route, for JMAP's three blob and stream paths, with CrowdSec
 * and Stalwart's own authentication but neither the cap nor the WAF:
 *   - upload: an attachment is a raw body of up to Stalwart's upload limit
 *     (100 MB), and `waf-body-limit` refuses anything over 12.5 MiB;
 *   - download and eventsource: `waf-body-limit` is Traefik's `buffering`
 *     middleware and holds the WHOLE response before sending a byte (measured,
 *     system-settings/ingress-reconciler.ts DOWNLOAD carve-out). The event
 *     stream never ends, so webmail's live updates never arrived, and a large
 *     attachment was spooled to the node's disk first. The WAF goes with the
 *     cap, as on the panels' download route: without the cap it would read a
 *     body a GET is not prevented from carrying.
 * The JMAP route gets the WAF only once this route exists.
 *
 * A SECOND ungated route, for the two calendar calls Bulwark's server makes
 * with the mailbox owner's credentials: PROPFIND (list the calendars) and
 * MKCALENDAR (create one). JMAP has neither, so without it they met the admin
 * gate — and Bulwark takes any 401 as "Stalwart refused this password", then
 * stops reading and saving that user's settings for an hour. Stalwart
 * authenticates them, as it does for /jmap. No WAF: the CRS refuses both
 * methods. Every other DAV method and path stays behind the gate.
 */
import type * as k8s from '@kubernetes/client-node';
import type { Logger } from 'pino';
import { MERGE_PATCH } from './k8s-patch.js';
import { extractHostFromMatch } from './traefik-host-reconcile.js';
import { COMPRESS_MIDDLEWARE, INFLIGHT_MIDDLEWARE, type MiddlewareRef } from './traefik-compress-bounds.js';
import {
  MODSEC_DEPLOY_NAME,
  WAF_EXCLUSION_CM_NAME,
  WAF_EXCLUSION_CM_NAMESPACE,
  WAF_EXCLUSION_HASH_ANNOTATION,
  WAF_STATIC_EXCLUSION_CM_KEY,
  WAF_STATIC_EXCLUSION_CM_NAME,
  modsecDeployHash,
} from '../modules/waf-rule-exclusions/reconciler.js';

export const CROWDSEC_MIDDLEWARE: Readonly<Required<MiddlewareRef>> = { name: 'crowdsec', namespace: 'traefik' };
export const WAF_BODY_LIMIT_MIDDLEWARE: Readonly<Required<MiddlewareRef>> = { name: 'waf-body-limit', namespace: 'traefik' };
export const WAF_MIDDLEWARE: Readonly<Required<MiddlewareRef>> = { name: 'modsecurity-crs', namespace: 'traefik' };

export const MAIL_WAF_ROUTES: ReadonlyArray<{ readonly namespace: string; readonly name: string }> = [
  { namespace: 'mail', name: 'platform-webmail-ingress' },
  { namespace: 'mail', name: 'stalwart-webadmin' },
];

const WEBMAIL_ROUTE = 'platform-webmail-ingress';
const STALWART_ROUTE = 'stalwart-webadmin';
/** The exclusion each message-carrying route needs (exclusion-rules-configmap.yaml). */
export const JMAP_EXCLUSION_ID = '9000118';
export const WEBMAIL_EXCLUSION_ID = '9000119';
/** The JMAP paths that carry raw blobs or a never-ending response (see the header). */
export const JMAP_STREAM_PREFIXES = ['/jmap/upload', '/jmap/download', '/jmap/eventsource'] as const;
/**
 * Above the JMAP route, whose default priority is its rule's length (~90 with
 * a long apex). Traefik orders routers by priority, then rule length — an
 * explicit priority makes the carve-out win whatever the two rules' lengths.
 * Higher than the panels' 101 because the competitor grows with the apex.
 */
export const JMAP_UPLOAD_PRIORITY = 1000;

/** The calendar route (see the header): one path, two methods. */
export const DAV_CALENDAR_PREFIX = '/dav/cal/';
export const DAV_CALENDAR_METHODS = ['PROPFIND', 'MKCALENDAR'] as const;
/** Above the gated catch-all, whatever the two rules' lengths (see JMAP_UPLOAD_PRIORITY). */
export const DAV_CALENDAR_PRIORITY = 1000;

/** The admin-UI gate (k8s/base/traefik/middlewares-admin-auth.yaml; rebound by the oauth2 component). */
export const ADMIN_GATE_MIDDLEWARE: Readonly<Required<MiddlewareRef>> = { name: 'admin-auth-cookie', namespace: 'traefik' };
/**
 * Bulwark's ways in to its admin dashboard: the dashboard pages, its sign-in
 * and password change, and the first-run setup wizard. The rest of
 * /api/admin/* needs the session only these issue — and some of it (branding
 * images, theme CSS, plugin bundles) is what every webmail user loads, so it
 * stays on the public route.
 */
export const WEBMAIL_ADMIN_PREFIXES = ['/admin', '/api/admin/auth', '/api/admin/change-password', '/setup', '/api/setup'] as const;
/** Above the webmail route, whatever the two rules' lengths (see JMAP_UPLOAD_PRIORITY). */
export const WEBMAIL_ADMIN_PRIORITY = 1000;

/** The gated admin route's rule for `host`. */
export function webmailAdminMatch(host: string): string {
  return `Host(\`${host}\`) && (${WEBMAIL_ADMIN_PREFIXES.map((p) => `PathPrefix(\`${p}\`)`).join(' || ')})`;
}

/** True for the gated admin route's rule. */
export function isWebmailAdminMatch(match: string): boolean {
  return match.includes('PathPrefix(`/api/admin/auth`)');
}

const is = (m: MiddlewareRef, want: Required<MiddlewareRef>): boolean =>
  m.name === want.name && (m.namespace ?? '') === want.namespace;
const isGuard = (m: MiddlewareRef): boolean =>
  is(m, CROWDSEC_MIDDLEWARE) || is(m, WAF_BODY_LIMIT_MIDDLEWARE) || is(m, WAF_MIDDLEWARE);
const hasWaf = (list: ReadonlyArray<MiddlewareRef> | undefined): boolean => (list ?? []).some((m) => is(m, WAF_MIDDLEWARE));

/**
 * Pure: `crowdsec` first, and — when `waf` — the body cap then the WAF
 * directly before `inflight-per-client` (else before `compress`, else last).
 * Everything between, the auth gate or the CORS headers, runs before the WAF,
 * as on the panels: a request refused by the WAF still carries CORS, so the
 * webmail SPA reports a refusal rather than a network error.
 */
export function withEdgeGuards(
  middlewares: ReadonlyArray<MiddlewareRef>,
  opts: { readonly waf: boolean },
): { readonly middlewares: MiddlewareRef[]; readonly changed: boolean } {
  const rest = middlewares.filter((m) => !isGuard(m));
  const inflightAt = rest.findIndex((m) => is(m, INFLIGHT_MIDDLEWARE));
  const compressAt = rest.findIndex((m) => is(m, COMPRESS_MIDDLEWARE));
  const at = inflightAt >= 0 ? inflightAt : compressAt >= 0 ? compressAt : rest.length;
  const next: MiddlewareRef[] = [
    { ...CROWDSEC_MIDDLEWARE },
    ...rest.slice(0, at),
    ...(opts.waf ? [{ ...WAF_BODY_LIMIT_MIDDLEWARE }, { ...WAF_MIDDLEWARE }] : []),
    ...rest.slice(at),
  ];
  const key = (list: ReadonlyArray<MiddlewareRef>) => list.map((m) => `${m.namespace ?? ''}/${m.name ?? ''}`).join(',');
  return { middlewares: next, changed: key(next) !== key(middlewares) };
}

/**
 * withEdgeGuards for the gated admin route: CrowdSec, then the gate, then
 * the rest — the gate refuses before the WAF spends anything, as on the
 * Stalwart admin route.
 */
function withGateFirst(
  middlewares: ReadonlyArray<MiddlewareRef>,
  waf: boolean,
): { readonly middlewares: MiddlewareRef[]; readonly changed: boolean } {
  const base = withEdgeGuards(middlewares.filter((m) => !is(m, ADMIN_GATE_MIDDLEWARE)), { waf });
  const next = [base.middlewares[0], { ...ADMIN_GATE_MIDDLEWARE }, ...base.middlewares.slice(1)];
  const key = (list: ReadonlyArray<MiddlewareRef>) => list.map((m) => `${m.namespace ?? ''}/${m.name ?? ''}`).join(',');
  return { middlewares: next, changed: key(next) !== key(middlewares) };
}

interface Route {
  readonly match?: string;
  readonly middlewares?: MiddlewareRef[];
  readonly priority?: number;
  readonly [key: string]: unknown;
}

/**
 * Which hosts the running sidecar lets mail through on: exclusion id → its
 * host pattern. Null when that is not known (a read failed, the sidecar has
 * not rolled onto the current exclusions yet) — the converger then leaves
 * the WAF on each message-carrying route exactly as it is.
 */
export type LiveExclusions = ReadonlyMap<string, RegExp> | null;

/** The carve-out's rule for `host`. */
export function jmapStreamMatch(host: string): string {
  return `Host(\`${host}\`) && (${JMAP_STREAM_PREFIXES.map((p) => `PathPrefix(\`${p}\`)`).join(' || ')})`;
}

/**
 * True for the carve-out's rule, at any path set it has had (it once covered
 * upload alone). Also read by the latency SLO, which leaves the carve-out out:
 * its requests last as long as the transfer or the stream (monitoring/
 * transfer-routes.ts).
 */
export function isJmapStreamMatch(match: string): boolean {
  return match.includes(`PathPrefix(\`${JMAP_STREAM_PREFIXES[0]}\`)`);
}

/** The calendar route's rule for `host`. */
export function davCalendarMatch(host: string): string {
  return `Host(\`${host}\`) && PathPrefix(\`${DAV_CALENDAR_PREFIX}\`) && (${DAV_CALENDAR_METHODS.map((m) => `Method(\`${m}\`)`).join(' || ')})`;
}

const isDavCalendarRoute = (r: Route): boolean => (r.match ?? '').includes(`PathPrefix(\`${DAV_CALENDAR_PREFIX}\`)`);
const isUploadRoute = (r: Route): boolean => isJmapStreamMatch(r.match ?? '');
const isJmapRoute = (r: Route): boolean => !isUploadRoute(r) && (r.match ?? '').includes('PathPrefix(`/jmap`)');

function covered(live: LiveExclusions, id: string, route: Route): boolean | null {
  if (!live) return null;
  const host = extractHostFromMatch(route.match ?? '');
  const pattern = live.get(id);
  return Boolean(host && pattern?.test(host));
}

/**
 * Pure: the IngressRoute's routes with the guards in place. For the Stalwart
 * route, the JMAP upload carve-out is derived from the JMAP route — same Host,
 * backend and CORS headers — when it is not there yet.
 */
export function withMailEdgeGuards(
  name: string,
  routes: ReadonlyArray<Route>,
  live: LiveExclusions,
  opts: { readonly adminGate?: boolean } = {},
): { readonly routes: Route[]; readonly changed: boolean } {
  let list: Route[] = [...routes];
  let changed = false;

  // Webmail: Bulwark's admin sign-in and setup sit behind the admin-UI gate, on
  // a route derived from the webmail route — same Host, backend and guards.
  // Only once the gate Middleware is known to exist (`adminGate`): Traefik
  // drops a router whose Middleware is missing, and these paths would then
  // fall through to the public route.
  if (name === WEBMAIL_ROUTE && opts.adminGate) {
    const main = list.find((r) => !isWebmailAdminMatch(r.match ?? ''));
    const host = main ? extractHostFromMatch(main.match ?? '') : null;
    if (main && host) {
      const at = list.findIndex((r) => isWebmailAdminMatch(r.match ?? ''));
      const want = { match: webmailAdminMatch(host), priority: WEBMAIL_ADMIN_PRIORITY, services: main.services };
      if (at < 0) {
        // The gate Middleware itself is put in place by the guard pass below.
        list = [...list, { ...main, ...want }];
        changed = true;
      } else if (list[at].match !== want.match || list[at].priority !== want.priority
        || JSON.stringify(list[at].services) !== JSON.stringify(want.services)) {
        list = list.map((r, i) => (i === at ? { ...r, ...want } : r));
        changed = true;
      }
    }
  }

  // The carve-out first: the JMAP route may take the WAF only beside it. An
  // existing one is brought up to the current path set (it once covered
  // upload alone).
  if (name === STALWART_ROUTE) {
    const at = list.findIndex(isUploadRoute);
    const host = at >= 0 ? extractHostFromMatch(list[at].match ?? '') : null;
    if (at >= 0 && host && (list[at].match !== jmapStreamMatch(host) || list[at].priority !== JMAP_UPLOAD_PRIORITY)) {
      list = list.map((r, i) => (i === at ? { ...r, match: jmapStreamMatch(host), priority: JMAP_UPLOAD_PRIORITY } : r));
      changed = true;
    } else if (at < 0) {
      const jmapAt = list.findIndex(isJmapRoute);
      const jmapHost = jmapAt >= 0 ? extractHostFromMatch(list[jmapAt].match ?? '') : null;
      if (jmapHost) {
        const jmap = list[jmapAt];
        const carveOut: Route = {
          ...jmap,
          match: jmapStreamMatch(jmapHost),
          priority: JMAP_UPLOAD_PRIORITY,
          middlewares: withEdgeGuards(jmap.middlewares ?? [], { waf: false }).middlewares,
        };
        list = [...list.slice(0, jmapAt), carveOut, ...list.slice(jmapAt)];
        changed = true;
      }
    }
  }

  // The calendar route, derived from the JMAP route — same Host and backend,
  // no CORS: only Bulwark's server calls it.
  if (name === STALWART_ROUTE) {
    const jmap = list.find(isJmapRoute);
    const host = jmap ? extractHostFromMatch(jmap.match ?? '') : null;
    if (jmap && host) {
      const at = list.findIndex(isDavCalendarRoute);
      const want: Route = {
        ...jmap,
        match: davCalendarMatch(host),
        priority: DAV_CALENDAR_PRIORITY,
        middlewares: [{ ...CROWDSEC_MIDDLEWARE }, { ...INFLIGHT_MIDDLEWARE }, { ...COMPRESS_MIDDLEWARE }],
      };
      if (at < 0) {
        list = [...list, want];
        changed = true;
      } else if (list[at].match !== want.match || list[at].priority !== want.priority
        || JSON.stringify(list[at].services) !== JSON.stringify(want.services)) {
        list = list.map((r, i) => (i === at ? { ...r, match: want.match, priority: want.priority, services: want.services } : r));
        changed = true;
      }
    }
  }
  const uploadExists = list.some(isUploadRoute);

  const wafFor = (r: Route): boolean => {
    if (isUploadRoute(r) || (name === STALWART_ROUTE && isDavCalendarRoute(r))) return false;
    if (name === WEBMAIL_ROUTE) return covered(live, WEBMAIL_EXCLUSION_ID, r) ?? hasWaf(r.middlewares);
    if (isJmapRoute(r)) {
      if (!uploadExists) return false;
      return covered(live, JMAP_EXCLUSION_ID, r) ?? hasWaf(r.middlewares);
    }
    return true;
  };

  const guarded = list.map((r) => {
    const g = isWebmailAdminMatch(r.match ?? '') && name === WEBMAIL_ROUTE
      ? withGateFirst(r.middlewares ?? [], wafFor(r))
      : withEdgeGuards(r.middlewares ?? [], { waf: wafFor(r) });
    if (!g.changed) return r;
    changed = true;
    return { ...r, middlewares: g.middlewares };
  });
  return { routes: guarded, changed };
}

/**
 * Pure: exclusion id → host pattern, for the host-scoped rules in the static
 * exclusion file (`SecRule REQUEST_HEADERS:X-Forwarded-Host "@rx …"` followed
 * by its `"id:…`). A pattern that is not a valid JavaScript RegExp is left out.
 */
export function exclusionHostPatterns(conf: string): Map<string, RegExp> {
  const out = new Map<string, RegExp>();
  const rule = /SecRule REQUEST_HEADERS:X-Forwarded-Host "@rx ([^"]+)" \\\s*\n\s*"id:(\d+)/g;
  for (const m of conf.matchAll(rule)) {
    try {
      out.set(m[2], new RegExp(m[1]));
    } catch {
      // Not expressible here: that host simply does not count as covered.
    }
  }
  return out;
}

interface ConfigMapLike {
  readonly metadata?: { readonly annotations?: Record<string, string> };
  readonly data?: Record<string, string>;
}
interface DeploymentLike {
  readonly metadata?: { readonly generation?: number };
  readonly spec?: { readonly replicas?: number; readonly template?: { readonly metadata?: { readonly annotations?: Record<string, string> } } };
  readonly status?: {
    readonly observedGeneration?: number;
    readonly replicas?: number;
    readonly updatedReplicas?: number;
    readonly availableReplicas?: number;
  };
}

/**
 * The exclusions the sidecar RUNS: the static file's host patterns, provided
 * the modsec-crs pods were rolled onto it (their stamp is the one the WAF
 * exclusion reconciler computes from it, and no pod of an older template is
 * left). The file is Flux-applied and read only at pod start, so its content
 * alone says nothing about what the sidecar enforces.
 */
export async function liveMailExclusions(
  core: k8s.CoreV1Api,
  apps: k8s.AppsV1Api,
): Promise<LiveExclusions> {
  try {
    const read = (name: string) => core.readNamespacedConfigMap({
      name,
      namespace: WAF_EXCLUSION_CM_NAMESPACE,
    } as unknown as Parameters<typeof core.readNamespacedConfigMap>[0]) as Promise<ConfigMapLike>;
    const [staticCm, dynamicCm] = await Promise.all([read(WAF_STATIC_EXCLUSION_CM_NAME), read(WAF_EXCLUSION_CM_NAME)]);
    const staticContent = staticCm.data?.[WAF_STATIC_EXCLUSION_CM_KEY] ?? '';
    const renderedHash = dynamicCm.metadata?.annotations?.[WAF_EXCLUSION_HASH_ANNOTATION];
    if (!staticContent || !renderedHash) return null;
    const dep = (await apps.readNamespacedDeployment({
      name: MODSEC_DEPLOY_NAME,
      namespace: WAF_EXCLUSION_CM_NAMESPACE,
    } as unknown as Parameters<typeof apps.readNamespacedDeployment>[0])) as DeploymentLike;
    const stamped = dep.spec?.template?.metadata?.annotations?.[WAF_EXCLUSION_HASH_ANNOTATION]
      === modsecDeployHash(renderedHash, staticContent);
    const want = dep.spec?.replicas ?? 1;
    const st = dep.status ?? {};
    const rolledOut = (st.observedGeneration ?? 0) >= (dep.metadata?.generation ?? 0)
      && (st.updatedReplicas ?? 0) >= want
      && (st.replicas ?? 0) === (st.updatedReplicas ?? 0)
      && (st.availableReplicas ?? 0) >= 1;
    return stamped && rolledOut ? exclusionHostPatterns(staticContent) : null;
  } catch {
    return null;
  }
}

interface IngressRouteObject {
  readonly metadata?: { readonly resourceVersion?: string };
  readonly spec?: { readonly routes?: Route[] };
}

export interface MailEdgeGuardClients {
  readonly custom: k8s.CustomObjectsApi;
  readonly core: k8s.CoreV1Api;
  readonly apps: k8s.AppsV1Api;
}

/**
 * Converge the mail routes. Best-effort and idempotent: a missing route or a
 * failed patch is logged and skipped; the next tick tries again. Nothing is
 * patched until all three Middlewares exist — Traefik drops a router that
 * references a missing one, so a boot racing the release apply would take
 * webmail and the Stalwart host down. The patch carries the resourceVersion
 * it was computed from, so a concurrent writer (a webmail engine switch) wins
 * with a 409 instead of being overwritten — MERGE_PATCH replaces the whole
 * routes array.
 */
export async function reconcileMailEdgeGuards(
  clients: MailEdgeGuardClients,
  log: Pick<Logger, 'info' | 'warn'>,
): Promise<{ readonly patched: string[] }> {
  const { custom } = clients;
  const patched: string[] = [];
  for (const mw of [CROWDSEC_MIDDLEWARE, WAF_BODY_LIMIT_MIDDLEWARE, WAF_MIDDLEWARE]) {
    try {
      await custom.getNamespacedCustomObject({
        group: 'traefik.io',
        version: 'v1alpha1',
        namespace: mw.namespace,
        plural: 'middlewares',
        name: mw.name,
      } as unknown as Parameters<typeof custom.getNamespacedCustomObject>[0]);
    } catch (err) {
      log.warn(
        { err, middleware: `${mw.namespace}/${mw.name}` },
        'traefik: edge-guard Middleware could not be read — mail routes left as they are until the next tick',
      );
      return { patched };
    }
  }
  // The admin gate is read separately: without it the webmail route still
  // gets its guards; only the gated admin route waits for it.
  let adminGate = false;
  try {
    await custom.getNamespacedCustomObject({
      group: 'traefik.io',
      version: 'v1alpha1',
      namespace: ADMIN_GATE_MIDDLEWARE.namespace,
      plural: 'middlewares',
      name: ADMIN_GATE_MIDDLEWARE.name,
    } as unknown as Parameters<typeof custom.getNamespacedCustomObject>[0]);
    adminGate = true;
  } catch (err) {
    log.warn(
      { err, middleware: `${ADMIN_GATE_MIDDLEWARE.namespace}/${ADMIN_GATE_MIDDLEWARE.name}` },
      'traefik: admin-UI gate Middleware could not be read — webmail admin route not converged this tick',
    );
  }
  const live = await liveMailExclusions(clients.core, clients.apps);
  for (const ref of MAIL_WAF_ROUTES) {
    const id = `${ref.namespace}/${ref.name}`;
    try {
      const current = (await custom.getNamespacedCustomObject({
        group: 'traefik.io',
        version: 'v1alpha1',
        namespace: ref.namespace,
        plural: 'ingressroutes',
        name: ref.name,
      } as unknown as Parameters<typeof custom.getNamespacedCustomObject>[0])) as IngressRouteObject;
      const next = withMailEdgeGuards(ref.name, current.spec?.routes ?? [], live, { adminGate });
      if (!next.changed) continue;
      await custom.patchNamespacedCustomObject(
        {
          group: 'traefik.io',
          version: 'v1alpha1',
          namespace: ref.namespace,
          plural: 'ingressroutes',
          name: ref.name,
          body: {
            ...(current.metadata?.resourceVersion
              ? { metadata: { resourceVersion: current.metadata.resourceVersion } }
              : {}),
            spec: { routes: next.routes },
          },
        } as unknown as Parameters<typeof custom.patchNamespacedCustomObject>[0],
        MERGE_PATCH,
      );
      patched.push(id);
      log.info(
        { ingressRoute: id, waf: next.routes.map((r) => hasWaf(r.middlewares)) },
        'traefik: CrowdSec + WAF converged on a mail route',
      );
    } catch (err) {
      log.warn({ err, ingressRoute: id }, 'traefik: could not converge the edge guards on this route — retried next tick');
    }
  }
  return { patched };
}
