/**
 * One download primitive for everything a release source serves.
 *
 * Redirects are followed MANUALLY so the host allowlist is checked on every
 * hop (Node's fetch would follow a redirect anywhere), the body is streamed
 * against a hard cap (a declared or forged Content-Length cannot make us
 * buffer more), and an Authorization header goes to the first hop only — a
 * redirect target, such as GitHub's pre-signed asset CDN, never sees it.
 *
 * Pure (no DB, no Kubernetes): the host binary bundles it for self-upgrade.
 */

export interface FetchCappedOptions {
  /** Checked against the first URL and every redirect target. */
  readonly isAllowed: (url: string) => boolean;
  readonly maxBytes: number;
  /** Per hop, including reading the body. */
  readonly timeoutMs: number;
  readonly headers?: Readonly<Record<string, string>>;
  /** Sent on the first hop only. */
  readonly authorization?: string;
  readonly fetchImpl?: typeof fetch;
}

export type FetchCappedResult =
  | { readonly ok: true; readonly body: Buffer }
  | { readonly ok: false; readonly status: number | null; readonly reason: string };

const MAX_REDIRECTS = 5;

/** Release a response we will not read, so its connection is not held open. */
async function discard(resp: Response): Promise<void> {
  await resp.body?.cancel().catch(() => undefined);
}

async function readCapped(resp: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(resp.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discard(resp);
    return null;
  }
  const reader = resp.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks);
}

export async function fetchCapped(url: string, opts: FetchCappedOptions): Promise<FetchCappedResult> {
  const doFetch = opts.fetchImpl ?? fetch;
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!opts.isAllowed(current)) {
      return { ok: false, status: null, reason: `refused host for ${hop === 0 ? 'URL' : 'redirect target'} ${safeOrigin(current)}` };
    }
    let resp: Response;
    try {
      resp = await doFetch(current, {
        signal: AbortSignal.timeout(opts.timeoutMs),
        redirect: 'manual',
        headers: {
          ...(opts.headers ?? {}),
          ...(hop === 0 && opts.authorization ? { Authorization: opts.authorization } : {}),
        },
      });
    } catch (err) {
      return { ok: false, status: null, reason: `request to ${safeOrigin(current)} failed: ${errorText(err)}` };
    }
    if (resp.status >= 300 && resp.status < 400) {
      await discard(resp);
      const location = resp.headers.get('location');
      if (!location) return { ok: false, status: resp.status, reason: 'redirect without a Location header' };
      try {
        current = new URL(location, current).toString();
      } catch {
        return { ok: false, status: resp.status, reason: 'redirect to an invalid URL' };
      }
      continue;
    }
    if (!resp.ok) {
      await discard(resp);
      return { ok: false, status: resp.status, reason: `HTTP ${resp.status} from ${safeOrigin(current)}` };
    }
    try {
      const body = await readCapped(resp, opts.maxBytes);
      if (body === null) return { ok: false, status: resp.status, reason: `response larger than ${opts.maxBytes} bytes` };
      return { ok: true, body };
    } catch (err) {
      return { ok: false, status: resp.status, reason: `reading the response failed: ${errorText(err)}` };
    }
  }
  return { ok: false, status: null, reason: `more than ${MAX_REDIRECTS} redirects` };
}

/** Scheme + host only: a URL may carry a pre-signed query that must not reach a log. */
function safeOrigin(raw: string): string {
  try {
    return new URL(raw).origin;
  } catch {
    return '(invalid URL)';
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: { code?: string } }).cause;
    return cause?.code ? `${err.message} (${cause.code})` : err.message;
  }
  return String(err);
}
