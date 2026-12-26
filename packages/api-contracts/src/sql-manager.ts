import { z } from 'zod';

export const sqlQueryResultSchema = z.object({
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string())),
  rowCount: z.number(),
  /**
   * Rows the statement wrote, when it returned no result set. MariaDB/MySQL
   * count only rows whose value changed; PostgreSQL and SQLite count every
   * row matched. Absent when the engine reported none.
   */
  affectedRows: z.number().optional(),
  executionTimeMs: z.number(),
  error: z.string().optional(),
});
export type SqlQueryResult = z.infer<typeof sqlQueryResultSchema>;

export const sqlColumnInfoSchema = z.object({
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  defaultValue: z.string().nullable(),
  key: z.string(),
});
export type SqlColumnInfo = z.infer<typeof sqlColumnInfoSchema>;

export const sqlExportResultSchema = z.object({
  pvcPath: z.string(),
  sizeBytes: z.number(),
  fileName: z.string(),
  message: z.string(),
});
export type SqlExportResult = z.infer<typeof sqlExportResultSchema>;
