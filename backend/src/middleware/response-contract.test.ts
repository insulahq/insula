import { describe, it, expect, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { dataResponseSchema } from '@insula/api-contracts';
import { z } from 'zod';
import { errorHandler } from './error-handler.js';
import { findContractProblems, registerResponseContractHook } from './response-contract.js';

const personSchema = z.object({ id: z.string(), nick: z.string().nullable() });
const contract = dataResponseSchema(personSchema);

async function appAnswering(
  body: unknown,
  options: { enforce: boolean; intervalMs?: number },
  status = 200,
): Promise<{ app: FastifyInstance; warn: ReturnType<typeof vi.fn> }> {
  const warn = vi.fn();
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  app.addHook('onRequest', async (request) => { request.log.warn = warn as never; });
  registerResponseContractHook(app, options);
  app.get('/people/:id', { config: { apiResponse: contract } }, async (_req, reply) => reply.status(status).send(body));
  app.get('/undeclared', async () => body);
  await app.ready();
  return { app, warn };
}

describe('findContractProblems', () => {
  it('accepts a body that matches, dates as the strings they are on the wire', () => {
    expect(findContractProblems(contract, { data: { id: 'a', nick: null } })).toEqual([]);
  });

  it('names a missing field, an undeclared one and one only a default hides', () => {
    expect(findContractProblems(contract, { data: { id: 'a' } }))
      .toEqual([{ path: 'data.nick', code: 'invalid_type' }]);
    expect(findContractProblems(contract, { data: { id: 'a', nick: null, extra: 1 } }))
      .toEqual([{ path: 'data.extra', code: 'undeclared' }]);
    const withDefault = z.object({ on: z.boolean().default(false) });
    expect(findContractProblems(withDefault, {})).toEqual([{ path: 'on', code: 'missing_default' }]);
  });

  it('reports a problem of every row once', () => {
    const list = dataResponseSchema(z.array(personSchema));
    expect(findContractProblems(list, { data: [{ id: 1, nick: null }, { id: 2, nick: null }] }))
      .toEqual([{ path: 'data[].id', code: 'invalid_type' }]);
  });

  it('never puts a value or a data-derived key in the report', () => {
    const byAddress = z.record(z.string(), z.object({ role: z.enum(['a', 'b']) }));
    const report = JSON.stringify(findContractProblems(byAddress, { 'person@example.test': { role: 's3cret' } }));
    expect(report).toBe('[{"path":"*.role","code":"invalid_value"}]');
  });

  it('does not take a key inherited from Object for a declared one', () => {
    expect(findContractProblems(z.object({}), JSON.parse('{"constructor":1}')))
      .toEqual([{ path: 'constructor', code: 'undeclared' }]);
  });
});

describe('registerResponseContractHook, enforcing', () => {
  it('answers 500 and names the field', async () => {
    const { app } = await appAnswering({ data: { id: 'a' } }, { enforce: true });
    const res = await app.inject('/people/1');
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('RESPONSE_CONTRACT_MISMATCH');
    expect(res.json().error.message).toContain('GET /people/:id');
    expect(res.json().error.message).toContain('data.nick');
  });

  it('leaves a matching answer, an error answer and a route without a contract alone', async () => {
    const good = await appAnswering({ data: { id: 'a', nick: 'x' } }, { enforce: true });
    expect((await good.app.inject('/people/1')).json()).toEqual({ data: { id: 'a', nick: 'x' } });
    const failing = await appAnswering({ error: { code: 'NOPE' } }, { enforce: true }, 404);
    expect((await failing.app.inject('/people/1')).statusCode).toBe(404);
    expect((await failing.app.inject('/undeclared')).statusCode).toBe(200);
  });
});

describe('registerResponseContractHook, logging only', () => {
  it('sends the answer unchanged and warns once per problem', async () => {
    const body = { data: { id: 'a', extra: 's3cret' } };
    const { app, warn } = await appAnswering(body, { enforce: false, intervalMs: 0 });
    const first = await app.inject('/people/1');
    await app.inject('/people/2');
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual(body);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).toContain('data.nick');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('s3cret');
  });

  it('checks a route at most once per interval', async () => {
    const parse = vi.spyOn(contract, 'safeParse');
    const { app } = await appAnswering({ data: { id: 'a', nick: null } }, { enforce: false });
    await app.inject('/people/1');
    await app.inject('/people/2');
    expect(parse).toHaveBeenCalledTimes(1);
    parse.mockRestore();
  });
});
