import { describe, expect, it } from 'vitest';
import { fetchCapped } from './fetch-capped.js';
import { fakeFetch, redirectTo, text } from '../../test-helpers/fake-fetch.js';

const onlyExample = (url: string) => new URL(url).hostname.endsWith('example.test');
const base = { isAllowed: onlyExample, maxBytes: 1024, timeoutMs: 5_000 };

describe('fetchCapped', () => {
  it('returns the body of a 200', async () => {
    const { fetch } = fakeFetch({ 'https://a.example.test/f': text('hello') });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r).toEqual({ ok: true, body: Buffer.from('hello') });
  });

  it('refuses a first URL off the allowlist without fetching', async () => {
    const { fetch, calls } = fakeFetch({});
    const r = await fetchCapped('https://169.254.169.254/latest', { ...base, fetchImpl: fetch });
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('follows an allowed redirect manually', async () => {
    const { fetch, calls } = fakeFetch({
      'https://a.example.test/f': redirectTo('/g'),
      'https://a.example.test/g': text('moved'),
    });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r).toEqual({ ok: true, body: Buffer.from('moved') });
    expect(calls.map((c) => c.redirect)).toEqual(['manual', 'manual']);
  });

  it('refuses a redirect off the allowlist, and never fetches it', async () => {
    const { fetch, calls } = fakeFetch({ 'https://a.example.test/f': redirectTo('https://evil.invalid/x') });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('redirect target https://evil.invalid');
    expect(calls).toHaveLength(1);
  });

  it('sends Authorization on the first hop only', async () => {
    const { fetch, calls } = fakeFetch({
      'https://a.example.test/f': redirectTo('https://cdn.example.test/signed?sig=1'),
      'https://cdn.example.test/signed?sig=1': text('x'),
    });
    await fetchCapped('https://a.example.test/f', { ...base, authorization: 'Bearer t', fetchImpl: fetch });
    expect(calls[0].headers.authorization).toBe('Bearer t');
    expect(calls[1].headers.authorization).toBeUndefined();
  });

  it('refuses a body whose declared length is over the cap', async () => {
    const { fetch } = fakeFetch({
      'https://a.example.test/f': () => new Response('x', { headers: { 'content-length': '999999' } }),
    });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r.ok).toBe(false);
  });

  it('stops reading a body that grows past the cap', async () => {
    const { fetch } = fakeFetch({ 'https://a.example.test/f': text(new Uint8Array(2048)) });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('larger than 1024');
  });

  it('reports the status of a non-2xx answer', async () => {
    const { fetch } = fakeFetch({ 'https://a.example.test/f': text('no', 404) });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r).toMatchObject({ ok: false, status: 404 });
  });

  it('gives up after five redirects', async () => {
    const { fetch } = fakeFetch({ 'https://a.example.test/f': redirectTo('/f') });
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r).toMatchObject({ ok: false, reason: 'more than 5 redirects' });
  });

  it('turns a network error into a reason with its code, not a throw', async () => {
    const { fetch } = fakeFetch({});
    const r = await fetchCapped('https://a.example.test/f', { ...base, fetchImpl: fetch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('ECONNREFUSED');
  });

  it('never puts a query string into a reason', async () => {
    const { fetch } = fakeFetch({ 'https://a.example.test/f?token=secret': text('no', 500) });
    const r = await fetchCapped('https://a.example.test/f?token=secret', { ...base, fetchImpl: fetch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).not.toContain('secret');
  });
});
