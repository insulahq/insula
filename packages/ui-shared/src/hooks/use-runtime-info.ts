import type { RuntimeInfoResponse } from '@insula/api-contracts';
import { useEffect, useState } from 'react';
import { apiFetch } from '@insula/panel-api';

let cachedRuntimeInfo: RuntimeInfoResponse | null = null;

/** Cached at module scope: none of these values change while a session is open. */
export function useRuntimeInfo(): RuntimeInfoResponse | null {
  const [info, setInfo] = useState<RuntimeInfoResponse | null>(cachedRuntimeInfo);

  useEffect(() => {
    if (cachedRuntimeInfo) return;
    let cancelled = false;
    apiFetch<{ data: RuntimeInfoResponse }>('/api/v1/auth/runtime-info')
      .then((res) => {
        if (cancelled) return;
        cachedRuntimeInfo = res.data;
        setInfo(res.data);
      })
      .catch(() => {
        // Silent — the sidebar block just stays hidden if the fetch
        // fails (e.g., logged-out flash, transient blip).
      });
    return () => { cancelled = true; };
  }, []);

  return info;
}
