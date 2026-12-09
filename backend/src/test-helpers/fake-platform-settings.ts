import type { Database } from '../db/index.js';

/**
 * platform_settings as a Map behind the drizzle calls store.ts makes. The key
 * of `eq(platformSettings.key, key)` is the one string-valued Param chunk.
 */
export function fakePlatformSettingsDb(initial: Record<string, string> = {}) {
  const rows = new Map(Object.entries(initial));
  const keyOf = (cond: { queryChunks?: Array<{ value?: unknown }> }): string =>
    (cond.queryChunks ?? []).map((c) => c?.value).find((v): v is string => typeof v === 'string') ?? '';
  const db = {
    select: () => ({
      from: () => ({
        where: async (cond: { queryChunks?: Array<{ value?: unknown }> }) => {
          const key = keyOf(cond);
          const value = rows.get(key);
          return value === undefined ? [] : [{ key, value }];
        },
      }),
    }),
    insert: () => ({
      values: (row: { key: string; value: string }) => ({
        onConflictDoUpdate: async () => { rows.set(row.key, row.value); },
      }),
    }),
  };
  return { db: db as unknown as Database, rows };
}
