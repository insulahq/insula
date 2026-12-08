/**
 * A fake fetch for the release-source tests: routes by exact URL to a real
 * Response, and records every call (URL + headers) so tests can assert which
 * host saw which header. Unknown URLs fail like an unreachable host.
 */

export interface RecordedCall {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly redirect: RequestInit['redirect'];
}

export type Route = Response | (() => Response);

export function fakeFetch(routes: Record<string, Route>): { fetch: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ url, headers, redirect: init?.redirect });
    const route = routes[url];
    if (!route) throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    return typeof route === 'function' ? route() : route.clone();
  };
  return { fetch: impl as typeof fetch, calls };
}

export function redirectTo(location: string, status = 302): () => Response {
  return () => new Response(null, { status, headers: { location } });
}

export function json(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function text(body: string | Uint8Array, status = 200): () => Response {
  return () => new Response(body, { status });
}
