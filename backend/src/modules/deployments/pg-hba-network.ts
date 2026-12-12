/**
 * A PostgreSQL instance left with the reset step's trust-only pg_hba.conf.
 *
 * The reset init container used to replace pg_hba.conf with a file that
 * trusts only the socket and the loopback while it ran, and to put the real
 * one back from a copy on its way out. A run cut off in between — a node shut
 * down while the pod was starting — left the trust-only file in place, and the
 * next run copied that over the real rules. The server then refused every
 * address but its own loopback: the tenant's applications could not connect,
 * and the platform, which checks the tenant administrator over the pod's own
 * address, took each refusal for a changed password and set it again on every
 * check. The script no longer does this (password-reset.ts); this puts back
 * what an instance lost to it.
 *
 * Only that leftover is repaired: a file whose every rule is one of the three
 * trust-only lines the old step wrote. Any other rule — a tenant's own, or the
 * replication lines initdb writes — means the file was not left by the step,
 * and it is left alone. What is added is the image's own default, which every
 * instance starts with: any address, by password. The superuser has no
 * password (password-reset.ts), so it still cannot log in that way.
 */

import { fromHex, pgSuperuser, sh, tryRun, type Exec } from './db-exec.js';

/** The line the official image writes at initdb (POSTGRES_HOST_AUTH_METHOD's default). */
export const IMAGE_NETWORK_RULE = 'host all all all scram-sha-256';
export const PLATFORM_RULE_MARKER = '# platform: put back — the reset step had left only its trust-only rules (the image\'s default)';

const hex = (expr: string): string => `pg_catalog.encode(pg_catalog.convert_to(${expr}, 'UTF8'), 'hex')`;

/** The old step's trust-only lines: `local all all trust` and the loopback by trust. */
const TRUST_ONLY_RULE = "database = ARRAY['all'] AND user_name = ARRAY['all'] AND auth_method = 'trust'"
  + " AND (type = 'local' OR (type = 'host' AND coalesce(address, '') IN ('127.0.0.1', '::1')"
  + " AND coalesce(netmask, '') IN ('255.255.255.255', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff')))";

/** `<rules>,<rules that are not the old step's trust-only lines>` (a line in error counts as other). */
export const LEFTOVER_SQL = `SELECT COUNT(*) || ',' || COUNT(*) FILTER (WHERE (${TRUST_ONLY_RULE}) IS NOT TRUE) FROM pg_catalog.pg_hba_file_rules`;

async function hbaFile(x: Exec): Promise<string | null> {
  const [dataDir, file] = (await sh(x, pgSuperuser(x.ctx,
    `SELECT ${hex("current_setting('data_directory')")} || ',' || ${hex("current_setting('hba_file')")}`))).trim().split(',').map((h) => fromHex(h));
  // Only the server's own file: never a path somewhere else in the pod.
  if (!dataDir?.startsWith('/') || !file?.startsWith(`${dataDir}/`) || file.includes('/../')) return null;
  return file;
}

/**
 * Add the image's network rule to a pg_hba.conf the old reset step left
 * trust-only, and reload. Returns what changed (empty: nothing to do, or a
 * file outside the data directory, which is never edited). Throws DbExecError
 * when the server cannot be asked or the file cannot be written.
 */
export async function reopenNetworkAccess(x: Exec): Promise<string[]> {
  const [rules, other] = (await sh(x, pgSuperuser(x.ctx, LEFTOVER_SQL))).trim().split(',');
  if (rules === '0' || other !== '0') return [];
  const file = await hbaFile(x);
  if (!file) return [];
  await sh(x, ['sh', '-c', 'printf "%s\\n%s\\n" "$1" "$2" >> "$3"', 'sh', PLATFORM_RULE_MARKER, IMAGE_NETWORK_RULE, file]);
  await sh(x, pgSuperuser(x.ctx, 'SELECT pg_catalog.pg_reload_conf()'));
  return [`pg_hba.conf held only the reset step's trust-only rules, so no other pod could connect: added the image's default rule (${IMAGE_NETWORK_RULE})`];
}

/**
 * Reload the server's rules when pg_hba.conf carries the rule this module
 * added: the reload that followed it may have failed, or not have taken
 * effect yet when the login was tried. True when a reload was sent. Never
 * throws.
 */
export async function reloadIfReopened(x: Exec): Promise<boolean> {
  try {
    const file = await hbaFile(x);
    if (!file) return false;
    if (!(await tryRun(x, ['grep', '-qxF', PLATFORM_RULE_MARKER, file])).ok) return false;
    await sh(x, pgSuperuser(x.ctx, 'SELECT pg_catalog.pg_reload_conf()'));
    return true;
  } catch {
    return false;
  }
}
