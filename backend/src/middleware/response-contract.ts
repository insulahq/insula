import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { ApiError } from '../shared/errors.js';

/**
 * Response contracts: a route that declares `config: { apiResponse: schema }`
 * has its own answer checked against that schema.
 *
 * The check reads what goes over the wire (after Fastify's serializer), and
 * never changes it. A Fastify `response` schema would strip every key it does
 * not declare, so a careless contract would delete fields the panels need;
 * here a careless contract only gets reported.
 *
 * Tests and local development answer 500 RESPONSE_CONTRACT_MISMATCH. A
 * deployed platform logs a warning and sends the response as it is.
 */

declare module 'fastify' {
  interface FastifyContextConfig {
    /**
     * Zod schema of the whole 2xx JSON body, envelope included
     * (`dataResponseSchema(…)`, `paginatedResponseSchema(…)`).
     *
     * For alternatives use `z.discriminatedUnion` or `.strict()` members: a
     * plain `z.union` takes the first member that fits, and the keys only a
     * later one declares are then reported as undeclared. No `.transform()`:
     * the contract describes what is sent.
     */
    apiResponse?: z.ZodType;
  }
}

/** Zod's own code for a schema mismatch, or one of the two it cannot see. */
export interface ContractProblem {
  /** Where, with list indexes and data-derived keys folded: `data[].planId`. */
  readonly path: string;
  /**
   * `undeclared`: sent, but not in the contract.
   * `missing_default`: absent, and only the contract's `.default()` hides it.
   * A panel does not parse, so it reads `undefined` there.
   */
  readonly code: string;
}

type Path = readonly PropertyKey[];

/**
 * A field name; anything else (an id, an address) is data and is not logged.
 * A record keyed by plain words (a node name) does show its keys.
 */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function formatPath(path: Path): string {
  let out = '';
  for (const segment of path) {
    if (typeof segment === 'number') out += '[]';
    else {
      const name = FIELD_NAME.test(String(segment)) ? String(segment) : '*';
      out += out === '' ? name : `.${name}`;
    }
  }
  return out === '' ? '(root)' : out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keys that parsing dropped (undeclared) or invented (defaults). */
function diffKeys(sent: unknown, parsed: unknown, path: Path): readonly ContractProblem[] {
  if (Array.isArray(sent) && Array.isArray(parsed)) {
    return sent.flatMap((item, i) => diffKeys(item, parsed[i], [...path, i]));
  }
  if (!isRecord(sent) || !isRecord(parsed)) return [];
  const dropped = Object.keys(sent)
    .filter((key) => !Object.hasOwn(parsed, key))
    .map((key) => ({ path: formatPath([...path, key]), code: 'undeclared' }));
  const invented = Object.keys(parsed)
    .filter((key) => !Object.hasOwn(sent, key) && parsed[key] !== undefined)
    .map((key) => ({ path: formatPath([...path, key]), code: 'missing_default' }));
  const nested = Object.keys(sent)
    .filter((key) => Object.hasOwn(parsed, key))
    .flatMap((key) => diffKeys(sent[key], parsed[key], [...path, key]));
  return [...dropped, ...invented, ...nested];
}

/**
 * Compares a response body with its contract. Reports paths and codes only,
 * never values: a response can hold a one-time password.
 */
export function findContractProblems(schema: z.ZodType, body: unknown): readonly ContractProblem[] {
  const result = schema.safeParse(body);
  const problems = result.success
    ? diffKeys(body, result.data, [])
    : result.error.issues.map((issue) => ({ path: formatPath(issue.path), code: issue.code }));
  // A list repeats the same problem once per row.
  return [...new Map(problems.map((p) => [`${p.code} ${p.path}`, p])).values()];
}

export interface ResponseContractOptions {
  /** Answer 500 on a mismatch instead of logging it. */
  readonly enforce: boolean;
  /**
   * When only logging: check a route at most this often. The panels poll, and
   * a second parse of every answer would buy nothing.
   */
  readonly intervalMs?: number;
}

export function registerResponseContractHook(app: FastifyInstance, options: ResponseContractOptions): void {
  const { enforce, intervalMs = 60_000 } = options;
  const lastChecked = new Map<string, number>();
  const reported = new Set<string>();

  app.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    const schema = request.routeOptions.config.apiResponse;
    if (!schema || typeof payload !== 'string' || payload === '') return payload;
    if (reply.statusCode < 200 || reply.statusCode > 299) return payload;
    if (!String(reply.getHeader('content-type') ?? '').includes('application/json')) return payload;

    const route = `${request.method} ${request.routeOptions.url ?? ''}`;
    if (!enforce) {
      const now = Date.now();
      if (now - (lastChecked.get(route) ?? -Infinity) < intervalMs) return payload;
      lastChecked.set(route, now);
    }

    let problems: readonly ContractProblem[];
    try {
      problems = findContractProblems(schema, JSON.parse(payload));
    } catch (err) {
      if (enforce) throw err;
      // Checking must never cost a caller the answer.
      request.log.warn({ route, errorName: (err as Error).name }, 'response contract check failed to run');
      return payload;
    }
    if (problems.length === 0) return payload;

    if (enforce) {
      const list = problems.map((p) => `${p.path} (${p.code})`).join(', ');
      throw new ApiError(
        'RESPONSE_CONTRACT_MISMATCH',
        `${route} does not answer what its contract declares: ${list}`,
        500,
        { problems },
      );
    }
    const fresh = problems.filter((p) => !reported.has(`${route} ${p.code} ${p.path}`));
    if (fresh.length > 0) {
      for (const p of fresh) reported.add(`${route} ${p.code} ${p.path}`);
      request.log.warn({ route, problems: fresh }, 'response does not match its contract');
    }
    return payload;
  });
}
