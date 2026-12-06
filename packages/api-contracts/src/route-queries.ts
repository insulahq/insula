import { z } from 'zod';
import { MAX_PAGE_LIMIT } from './shared.js';

/**
 * Query strings of routes that read `request.query` inside the handler.
 *
 * Each is attached to its route as `config.apiQuery`, which only DESCRIBES
 * the query to API agents (the MCP catalog turns it into the tool's input
 * schema); the route keeps parsing its query exactly as before. Without it an
 * agent sees an empty `query` object and has to guess the parameter names.
 * Query values travel as strings, so booleans and numbers here are what an
 * agent sends, not what the route validates.
 */

/** The page parameters `parsePaginationParams` reads on every cursor-paginated list. */
export const listPageQuerySchema = z.object({
  limit: z.number().int().min(1).max(MAX_PAGE_LIMIT).optional()
    .describe(`Page size (default 20, at most ${MAX_PAGE_LIMIT}).`),
  cursor: z.string().optional()
    .describe('pagination.cursor of the previous page, for the next one.'),
  sort: z.string().optional()
    .describe('"field:asc" or "field:desc" (default: newest first). The fields vary per list; '
      + 'an unknown one is refused with the list of allowed fields.'),
});

export const listDirectoryQuerySchema = z.object({
  path: z.string().optional().describe('Directory, relative to the files root (default "/").'),
});

export const readFileQuerySchema = z.object({
  path: z.string().min(1).describe('File, relative to the files root.'),
});

export const deleteTenantQuerySchema = z.object({
  suppressTenantNotification: z.boolean().optional()
    .describe('true: do not email the tenant that its account is being deleted.'),
});

export const deploymentListQuerySchema = listPageQuerySchema.extend({
  sort: z.string().optional()
    .describe('"created_at:asc" or "created_at:desc" (default). This list orders by creation time only.'),
  include_deleted: z.boolean().optional().describe('Include deleted deployments.'),
});

export const deploymentLogsQuerySchema = z.object({
  lines: z.number().int().min(1).max(1000).optional()
    .describe('Lines from the end of the log (default 200, at most 1000).'),
});

export const domainListQuerySchema = listPageQuerySchema.extend({
  search: z.string().optional().describe('Part of the domain name.'),
});

export const emailAliasListQuerySchema = z.object({
  email_domain_id: z.string().optional().describe('Only the aliases of this email domain.'),
});

export const auditLogListQuerySchema = listPageQuerySchema.extend({
  tenant_id: z.string().optional().describe('Only entries of this tenant.'),
  actor_id: z.string().optional().describe('Only entries by this actor (its id).'),
  action_type: z.string().optional().describe('Only this action type.'),
  resource_type: z.string().optional().describe('Only this resource type.'),
  http_method: z.string().optional().describe('Only requests with this HTTP method.'),
  search: z.string().optional().describe('Part of the request path.'),
  from: z.string().optional().describe('Earliest time, ISO 8601.'),
  to: z.string().optional().describe('Latest time, ISO 8601.'),
});
