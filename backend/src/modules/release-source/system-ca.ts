/**
 * Let the host binary trust the host's own CA store.
 *
 * The `insula` binary is a Node single-executable application: by default it
 * trusts only Node's bundled roots, so a release mirror behind a private CA —
 * one the operator installed on the host with update-ca-certificates — would
 * fail TLS. Adding the system store to Node's default list (which fetch honours)
 * fixes that without an environment variable on the systemd unit, which stays
 * environment-free on purpose.
 *
 * Trust in a release never rests on TLS: everything downloaded is verified
 * against the pinned cosign key. This only decides which mirrors are reachable.
 */

import tls from 'node:tls';

interface TlsCaApi {
  readonly getCACertificates?: (type: 'default' | 'system' | 'bundled' | 'extra') => string[];
  readonly setDefaultCACertificates?: (certs: string[]) => void;
}

let applied = false;

/** Returns how many system certificates were added (0 when unsupported or already applied). */
export function trustSystemCertificates(api: TlsCaApi = tls as unknown as TlsCaApi): number {
  if (applied || !api.getCACertificates || !api.setDefaultCACertificates) return 0;
  const current = api.getCACertificates('default');
  const system = api.getCACertificates('system');
  const known = new Set(current);
  const added = system.filter((c) => !known.has(c));
  if (added.length > 0) api.setDefaultCACertificates([...current, ...added]);
  applied = true;
  return added.length;
}

/** Test hook. */
export function resetSystemCertificateTrustForTests(): void {
  applied = false;
}
