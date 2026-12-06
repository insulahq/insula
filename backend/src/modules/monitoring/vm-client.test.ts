import { describe, it, expect } from 'vitest';
import { queryRange, queryInstant, VmUnavailableError } from './vm-client.js';

const answer = (status: number, body: unknown) =>
  (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

describe('vm-client errors', () => {
  it('a store that cannot be reached is VmUnavailableError', async () => {
    const fetchFn = (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch;
    await expect(queryRange('up', 0, 60, 15, { fetchFn })).rejects.toBeInstanceOf(VmUnavailableError);
  });

  it('a 5xx is VmUnavailableError', async () => {
    await expect(queryInstant('up', { fetchFn: answer(503, {}) })).rejects.toBeInstanceOf(VmUnavailableError);
  });

  it('a body cut off or unreadable is VmUnavailableError', async () => {
    const fetchFn = (async () => new Response('{"status":"succ', { status: 200 })) as unknown as typeof fetch;
    await expect(queryRange('up', 0, 60, 15, { fetchFn })).rejects.toBeInstanceOf(VmUnavailableError);
  });

  it('a query the store refuses (4xx) is a plain error: the query is wrong, not the store', async () => {
    const err = await queryRange('up{', 0, 60, 15, { fetchFn: answer(422, { status: 'error' }) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(VmUnavailableError);
  });

  it('an answer still parses', async () => {
    const rows = await queryInstant('up', {
      fetchFn: answer(200, { status: 'success', data: { result: [{ metric: { job: 'a' }, value: [1, '2'] }] } }),
    });
    expect(rows).toEqual([{ labels: { job: 'a' }, value: 2, timestamp: 1 }]);
  });
});
