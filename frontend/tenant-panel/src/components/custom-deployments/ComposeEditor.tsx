// Compose editor — split view with YAML on the left, Issues / Rendered
// preview tabs on the right.
//
// Uses the self-hosted Monaco for YAML editing; validation is the server's
// (Validate → Issues tab, and markers on the offending lines). Falls back to a plain <textarea> via ErrorBoundary if Monaco fails
// to load (e.g. in low-end environments or during tests).

import { useRef, useState, Suspense, lazy, Component, type ReactNode } from 'react';
import { AlertCircle, AlertTriangle, CheckCircle, CornerDownRight, FileText, Loader2, X } from 'lucide-react';
import clsx from 'clsx';
import { Tooltip } from '@/components/ui/Tooltip';
import {
  PrivateRegistryFields,
  EMPTY_PULL_CREDENTIAL,
  pullCredentialComplete,
  pullCredentialPartial,
  toPullCredentialInput,
  type PullCredentialDraft,
} from './PrivateRegistryFields';
import { useCreateCustomDeployment, useValidateCustomDeployment, useReplaceComposeDeployment } from '@/hooks/use-custom-deployments';
import { apiFetch } from '@/lib/api-client';
import type { CreateCustomDeploymentComposeInput, CustomDeploymentIssue, CustomDeploymentSpec } from '@insula/api-contracts';
import type { CustomDeploymentRow } from '@/hooks/use-custom-deployments';

// Lazy-load Monaco (~0.75 MB gzipped). The dynamic import
// is wrapped in a thin component so the ErrorBoundary can catch any
// Monaco init failure and fall back to the textarea.
const MonacoYamlEditor = lazy(() =>
  import('./MonacoYamlEditor').catch(() => ({ default: null as unknown as typeof import('./MonacoYamlEditor').default })),
);

interface EditorFallbackProps {
  value: string;
  onChange: (v: string) => void;
}

function TextareaFallback({ value, onChange }: EditorFallbackProps) {
  return (
    <textarea
      value={value}
      onChange={(e) => onChange(e.target.value)}
      className="flex-1 resize-none border-0 bg-gray-50 px-4 py-3 font-mono text-xs text-gray-900 outline-none dark:bg-gray-950 dark:text-gray-100"
      spellCheck={false}
      data-testid="custom-compose-textarea"
    />
  );
}

interface ErrorBoundaryState { hasError: boolean }
class EditorErrorBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };
  static getDerivedStateFromError(): ErrorBoundaryState { return { hasError: true }; }
  render() { return this.state.hasError ? this.props.fallback : this.props.children; }
}

interface Props {
  readonly tenantId: string;
  readonly existingNames: readonly string[];
  readonly onClose: () => void;
  readonly onCreated: () => void;
  /** When set, the editor enters edit mode — pre-populated from this row. */
  readonly existingDeployment?: CustomDeploymentRow;
}

const DEFAULT_COMPOSE = `# Deployable as-is. Full guide:
# https://insulahq.github.io/tenant/deployments-and-applications/
#
# Private image? Tick "This image is in a private registry" ABOVE this editor
# and enter the host, username and token. One credential covers the whole
# stack, and it is applied before the first pull. Public images in the same
# stack are unaffected — they still pull anonymously.
#
# All declared ports become cluster-internal ClusterIP Services.
# To expose a port externally, add an Ingress Route in the Routes tab after deploying.
#
# Real visitor IP: traffic reaches you through the platform reverse proxy, so your
# app sees the proxy (10.42.0.0/16), not the client — unless you trust it. Make your
# app trust proxy ranges 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 (+ your external
# LB IP if enabled) and read X-Forwarded-For. See the guide above for snippets.
#
# Services in the same stack reach each other by service name:
#   http://api:3000  •  redis://cache:6379
#
# CPU and memory: use deploy.resources on each service, as below. Without it a
# service gets 100m CPU / 128Mi memory — enough for a hello-world, not for a
# real app. reservations = guaranteed (the k8s request), limits = hard cap
# (exceeding the memory limit OOM-kills the container). cpus is decimal cores;
# memory takes Docker's binary units (512M, 1G). Give only limits and the
# reservation matches them. Your plan's quota is the ceiling for the stack.
services:
  web:
    # Pin a real tag. A moving tag (:latest, :7, :24.04) can be re-published
    # under you, so the platform flags it with an advisory on validate.
    image: traefik/whoami:v1.10.2
    ports:
      - "80"                 # exposed externally via an Ingress Route
    environment:
      WHOAMI_PORT_NUMBER: "80"
    deploy:
      resources:
        reservations:        # guaranteed to this service
          cpus: "0.1"
          memory: 128M
        limits:              # hard ceiling
          cpus: "0.5"
          memory: 512M
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://localhost/health"]
      interval: 10s
      timeout: 3s
      retries: 3
    depends_on:
      cache:
        condition: service_healthy

  cache:
    image: redis:7.4.1-alpine
    # no ports: — not exposed; reachable cluster-internally as redis://cache:6379
    volumes:
      - cache-data:/data
    deploy:
      resources:
        limits:              # limits only — the reservation matches them
          cpus: "0.25"
          memory: 256M
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 3s
      retries: 3

volumes:
  # A named volume is a folder on your tenant storage. By default it is
  # custom-deployment/<this deployment's name>/<volume name> — this one ends up
  # at custom-deployment/<name>/cache-data (browse it in File Manager).
  cache-data: {}

  # To mount a folder you ALREADY have instead — a site folder, or one shared
  # with another app — name it as \`device\`, relative to your storage root
  # (exactly the path File Manager shows, no leading "/"). It is created if it
  # does not exist, and deleting this stack never deletes it. Then mount it in a
  # service like any volume:   volumes: [ "site-files:/usr/share/nginx/html" ]
  # site-files:
  #   driver_opts:
  #     type: none
  #     o: bind
  #     device: sites/example.com

# Also supported per service: command, entrypoint, env_file, user, working_dir,
# read_only, tmpfs, restart, stop_grace_period, labels, configs, secrets.
# Rejected (with a hint telling you what to use instead): build, privileged,
# network_mode, devices, pid/ipc, links, and bind mounts like ./dir:/path
# (use a named volume with driver_opts.device, above).
`;

type RightTab = 'issues' | 'spec';

export function ComposeEditor({ tenantId, existingNames, onClose, onCreated, existingDeployment }: Props) {
  const isEdit = Boolean(existingDeployment);
  const [name, setName] = useState(existingDeployment?.name ?? '');
  // For edit mode we don't have the raw YAML (only the parsed spec is stored).
  // Pre-populate with the spec as JSON-in-YAML comment so the operator can
  // reconstruct the stack, then replace it with a fresh compose file.
  const initYaml = existingDeployment
    ? `# Editing "${existingDeployment.name}" — paste your updated compose.yaml here.\n# Current spec (JSON): ${JSON.stringify(existingDeployment.customSpec, null, 0)}\n\n${DEFAULT_COMPOSE}`
    : DEFAULT_COMPOSE;
  const [yaml, setYaml] = useState(initYaml);
  const [rightTab, setRightTab] = useState<RightTab>('issues');
  const [issues, setIssues] = useState<readonly CustomDeploymentIssue[]>([]);
  const [spec, setSpec] = useState<CustomDeploymentSpec | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // One credential covers the whole stack. Multi-registry stacks still need
  // the per-deployment rotate modal afterwards — the store is keyed by
  // deployment, not by registry.
  const [usePrivateRegistry, setUsePrivateRegistry] = useState(false);
  const [pullCredential, setPullCredential] = useState<PullCredentialDraft>(EMPTY_PULL_CREDENTIAL);
  // Bumping this scrolls the editor to a line and focuses it. Stored as an
  // object so clicking the SAME issue twice still re-reveals — a bare number
  // would compare equal and the effect would not re-run.
  const [reveal, setReveal] = useState<{ line: number; nonce: number } | null>(null);
  const [jsonSchema, setJsonSchema] = useState<unknown>(null);
  const [validateState, setValidateState] = useState<'idle' | 'success' | 'warning' | 'error'>('idle');

  // Fetch the compose JSON Schema from the backend once on mount so
  // Monaco can show per-field validation, autocomplete, and hover docs.
  const loadSchema = async () => {
    try {
      const r = await apiFetch<{ data: unknown }>('/custom-deployments/compose-schema');
      setJsonSchema((r as { data: unknown }).data);
    } catch { /* non-fatal — editor still works without schema */ }
  };
  if (!jsonSchema) { void loadSchema(); }

  const validateMutation = useValidateCustomDeployment(tenantId, existingDeployment?.id);
  const createMutation = useCreateCustomDeployment(tenantId);
  const replaceMutation = useReplaceComposeDeployment(tenantId);
  // One Deploy at a time: Validate (with its image probes) can take seconds
  // before any mutation is pending, and a second click used to run it all twice.
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);

  const nameError = (() => {
    if (!name) return null;
    if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) return 'lowercase, DNS-compatible';
    if (!isEdit && existingNames.includes(name)) return 'name already in use';
    return null;
  })();

  const buildInput = (): CreateCustomDeploymentComposeInput => ({
    mode: 'compose',
    name,
    compose_yaml: yaml,
    ...(usePrivateRegistry && pullCredentialComplete(pullCredential)
      ? { pull_credential: toPullCredentialInput(pullCredential) }
      : {}),
  });

  /** Validate on the server; true when the stack has no error. Deploy runs it first. */
  const runValidate = async (): Promise<boolean> => {
    setSubmitError(null);
    try {
      // OMIT `name` when it is blank rather than sending ''. The schema marks
      // it optional, but optional accepts `undefined` — an empty string still
      // hits the DNS-name regex, so clicking Validate on an untouched editor
      // returned "Invalid string: must match pattern /^[a-z0-9]…/" against a
      // field the tenant had not filled in yet and had no reason to. The
      // comment here used to claim we validated without a name; now we do.
      // The credential IS sent: without it a private image can only answer
      // "access denied" (see SimpleContainerWizard).
      const { name: typedName, ...rest } = buildInput();
      const body = {
        ...rest,
        ...(typedName ? { name: typedName } : {}),
      } as CreateCustomDeploymentComposeInput;
      const r = await validateMutation.mutateAsync(body);
      setIssues(r.data.issues);
      setSpec(r.data.spec);
      setRightTab(r.data.ok ? 'spec' : 'issues');
      const errs = r.data.issues.filter(i => i.severity === 'error').length;
      const warns = r.data.issues.filter(i => i.severity === 'warning').length;
      setValidateState(errs > 0 ? 'error' : warns > 0 ? 'warning' : 'success');
      return r.data.ok;
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'validation failed');
      setValidateState('error');
      return false;
    }
  };

  const submit = async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    try {
      // Validate first, so Deploy never needs a Validate click and a refusal
      // shows in the Issues tab with its lines.
      if (!(await runValidate())) return;
      if (isEdit && existingDeployment) {
        // In place: the stack keeps its id, routes, credential and settings,
        // and a refused edit changes nothing. (It used to be delete + create.)
        await replaceMutation.mutateAsync({ id: existingDeployment.id, compose_yaml: yaml });
      } else {
        await createMutation.mutateAsync(buildInput());
      }
      onCreated();
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'operation failed');
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // Issues describe the YAML they were found in: an edit clears them, so a
  // fixed stack can be deployed without pressing Validate again.
  const onYamlChange = (next: string) => {
    setYaml(next);
    if (issues.length > 0 || validateState !== 'idle') {
      setIssues([]);
      setValidateState('idle');
    }
  };

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  // Half-filled must block rather than be dropped — see the wizard.
  const credentialError = usePrivateRegistry && pullCredentialPartial(pullCredential)
    ? 'Fill in registry host, username and token — or clear all three.'
    : null;
  const canSubmit = Boolean(
    name && yaml.trim() && !nameError && errorCount === 0 && !credentialError
    && (!usePrivateRegistry || pullCredentialComplete(pullCredential))
    && !submitting && !createMutation.isPending && !replaceMutation.isPending,
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
      <div className="flex h-[90vh] w-full max-w-[1200px] flex-col overflow-hidden rounded-lg bg-white shadow-xl dark:bg-gray-900">
        <header className="flex items-center justify-between border-b border-gray-200 px-6 py-3 dark:border-gray-700">
          <div className="flex items-center gap-3">
            <FileText size={18} className="text-gray-500" />
            <div>
              <h2 className="text-base font-semibold text-gray-900 dark:text-gray-100">
                {isEdit ? `Edit stack — ${existingDeployment?.name}` : 'Compose editor'}
              </h2>
              <p className="text-xs text-gray-500 dark:text-gray-400">
                Strict subset of compose 3.7–3.9. Bind mounts are rejected — use named volumes.
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="rounded p-1 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700">
            <X size={18} />
          </button>
        </header>

        <div className="flex items-center gap-3 border-b border-gray-200 px-6 py-2 dark:border-gray-700">
          <div className="flex items-center gap-1">
            <label className="text-xs font-medium text-gray-700 dark:text-gray-300">Stack name</label>
            <Tooltip text="A unique DNS-compatible name for this compose stack. Lowercase letters, digits, and hyphens only; must start and end with an alphanumeric character. Locked once deployed — to rename, delete the stack and redeploy." />
          </div>
          <input
            type="text"
            value={name}
            onChange={(e) => { if (!isEdit) setName(e.target.value); }}
            readOnly={isEdit}
            className={clsx(
              'w-64 rounded-md border px-2 py-1 font-mono text-sm dark:bg-gray-800 dark:text-gray-100',
              nameError ? 'border-red-300 dark:border-red-700' : 'border-gray-300 dark:border-gray-600',
            )}
            placeholder="my-stack"
            data-testid="custom-compose-name"
          />
          {nameError && <span className="text-xs text-red-600 dark:text-red-400">{nameError}</span>}
        </div>

        {/* An edit keeps the stack's stored registry credential (change it from
            the stack's own menu); the fields only apply to a new stack. */}
        {!isEdit && (
          <div className="border-b border-gray-200 px-6 py-2 dark:border-gray-700">
            <PrivateRegistryFields
              enabled={usePrivateRegistry}
              onEnabledChange={setUsePrivateRegistry}
              value={pullCredential}
              onChange={setPullCredential}
              error={credentialError}
            />
          </div>
        )}

        <div className="flex flex-1 overflow-hidden">
          {/* Editor */}
          <div className="flex w-2/3 flex-col border-r border-gray-200 dark:border-gray-700">
            <div className="flex items-center gap-1 border-b border-gray-200 px-4 py-1.5 text-xs font-medium text-gray-700 dark:border-gray-700 dark:text-gray-300">
              compose.yaml
              <Tooltip text="Paste a Compose 3.7–3.9 file here. Supported: services, image, ports, environment, depends_on, healthcheck, named volumes, and deploy.resources for CPU/memory. Bind mounts and most advanced Compose features are rejected for security reasons. To see the real visitor IP, make your app trust proxy ranges 10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16 (+ your external LB IP if enabled) and read X-Forwarded-For." />
            </div>
            <EditorErrorBoundary fallback={<TextareaFallback value={yaml} onChange={onYamlChange} />}>
              <Suspense fallback={<TextareaFallback value={yaml} onChange={onYamlChange} />}>
                {MonacoYamlEditor ? (
                  <MonacoYamlEditor
                    value={yaml}
                    onChange={onYamlChange}
                    jsonSchema={jsonSchema}
                    markers={issues
                      .filter((i): i is typeof i & { line: number } => typeof i.line === 'number')
                      .map((i) => ({ line: i.line, severity: i.severity, code: i.code, message: i.message }))}
                    revealLine={reveal}
                  />
                ) : (
                  <TextareaFallback value={yaml} onChange={onYamlChange} />
                )}
              </Suspense>
            </EditorErrorBoundary>
          </div>

          {/* Right pane */}
          <div className="flex w-1/3 flex-col">
            <div className="flex items-center gap-4 border-b border-gray-200 px-4 dark:border-gray-700">
              {(['issues', 'spec'] as const).map((tab) => (
                <div key={tab} className="flex items-center gap-1">
                  <button
                    onClick={() => setRightTab(tab)}
                    className={clsx(
                      'border-b-2 px-1 py-2 text-xs font-medium transition-colors',
                      rightTab === tab
                        ? 'border-blue-600 text-blue-600 dark:text-blue-400'
                        : 'border-transparent text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-300',
                    )}
                    data-testid={`compose-right-${tab}`}
                  >
                    {tab === 'issues' ? `Issues (${errorCount}/${warningCount})` : 'Rendered spec'}
                  </button>
                  <Tooltip text={
                    tab === 'issues'
                      ? 'Validation results after clicking Validate. Errors (red) must be fixed before deploying. Warnings (orange) are advisory. Format: error count / warning count.'
                      : 'The normalised deployment spec that will be applied to the cluster — shows exactly which services, ports, volumes, and environment variables were parsed from your compose.yaml.'
                  } />
                </div>
              ))}
            </div>
            <div className="flex-1 overflow-auto px-4 py-3 text-xs">
              {rightTab === 'issues' && (
                <>
                  {issues.length === 0 && (
                    <p className="italic text-gray-500 dark:text-gray-400">
                      Click <em>Validate</em> to preview parse + validation issues.
                    </p>
                  )}
                  <ul className="space-y-2">
                    {issues.map((iss, i) => {
                      const line = typeof iss.line === 'number' ? iss.line : null;
                      return (
                        <li key={i} className={clsx(
                          'rounded-md border-l-4 px-3 py-2',
                          iss.severity === 'error' ? 'border-red-500 bg-red-50 dark:bg-red-900/20'
                            : iss.severity === 'warning' ? 'border-amber-500 bg-amber-50 dark:bg-amber-900/20'
                              : 'border-gray-300 bg-gray-50 dark:bg-gray-800',
                        )}>
                          <div className="flex items-start gap-2">
                            <AlertTriangle size={12} className="mt-0.5 shrink-0" />
                            <div className="flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                {/* Line first — it is the only part that tells
                                    the tenant WHERE to look. Clicking scrolls
                                    the editor there and focuses it. */}
                                {line !== null && (
                                  <button
                                    type="button"
                                    onClick={() => setReveal({ line, nonce: Date.now() })}
                                    title={`Jump to line ${line}`}
                                    className="inline-flex items-center gap-0.5 rounded bg-gray-200 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-gray-700 hover:bg-gray-300 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600"
                                    data-testid={`compose-issue-line-${line}`}
                                  >
                                    <CornerDownRight size={9} />line {line}
                                  </button>
                                )}
                                <span className="font-mono font-semibold">{iss.code}</span>
                              </div>
                              <div className="mt-0.5 text-gray-600 dark:text-gray-300">{iss.message}</div>
                              {iss.path && (
                                <div className="mt-0.5 font-mono text-[10px] text-gray-500 dark:text-gray-400">
                                  {iss.path}
                                </div>
                              )}
                              {iss.hint && <div className="mt-0.5 text-gray-500 dark:text-gray-400">↪ {iss.hint}</div>}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
              {rightTab === 'spec' && (
                <pre className="whitespace-pre-wrap font-mono text-[11px] text-gray-700 dark:text-gray-300">
                  {spec ? JSON.stringify(spec, null, 2) : 'Click Validate to preview the normalized spec.'}
                </pre>
              )}
            </div>
          </div>
        </div>

        {submitError && (
          <div className="border-t border-red-200 bg-red-50 px-6 py-2 text-sm text-red-700 dark:border-red-800 dark:bg-red-900/20 dark:text-red-300">
            {submitError}
          </div>
        )}

        <footer className="flex items-center justify-end gap-2 border-t border-gray-200 px-6 py-3 dark:border-gray-700">
          <button type="button" onClick={onClose} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700">
            Cancel
          </button>
          <button
            type="button"
            onClick={runValidate}
            disabled={validateMutation.isPending}
            className={clsx(
              'inline-flex items-center gap-1.5 rounded-md border px-3 py-1.5 text-sm font-medium disabled:opacity-50',
              validateState === 'success' && 'border-green-500 bg-green-50 text-green-700 hover:bg-green-100 dark:border-green-500 dark:bg-green-900/40 dark:text-green-200 dark:hover:bg-green-900/60',
              validateState === 'warning' && 'border-amber-500 bg-amber-50 text-amber-700 hover:bg-amber-100 dark:border-amber-500 dark:bg-amber-900/40 dark:text-amber-200 dark:hover:bg-amber-900/60',
              validateState === 'error' && 'border-red-500 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-500 dark:bg-red-900/40 dark:text-red-200 dark:hover:bg-red-900/60',
              validateState === 'idle' && 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700',
            )}
          >
            {validateMutation.isPending ? (
              <><Loader2 size={14} className="animate-spin" />Validating…</>
            ) : validateState === 'success' ? (
              <><CheckCircle size={14} />Validated</>
            ) : validateState === 'warning' ? (
              <><AlertTriangle size={14} />Warnings</>
            ) : validateState === 'error' ? (
              <><AlertCircle size={14} />Failed</>
            ) : (
              'Validate'
            )}
          </button>
          <button type="button" onClick={submit} disabled={!canSubmit} className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 disabled:opacity-50" data-testid="custom-compose-submit">
            {submitting
              ? (validateMutation.isPending ? 'Checking…' : isEdit ? 'Updating…' : 'Creating…')
              : isEdit ? 'Update stack' : 'Deploy stack'}
          </button>
        </footer>
      </div>
    </div>
  );
}
