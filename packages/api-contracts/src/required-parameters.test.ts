import { describe, it, expect } from 'vitest';
import { checkRequiredParameters } from './required-parameters.js';

const p = (key: string, over: Record<string, unknown> = {}) => ({ key, label: key, type: 'string', required: true, ...over });

describe('checkRequiredParameters', () => {
  it('finds what was not given: absent, null, blank text, an empty list', () => {
    const { missing } = checkRequiredParameters([p('a'), p('b'), p('c'), p('d'), p('e')], { b: null, c: '  ', d: [], e: 'x' });
    expect(missing.map((m) => m.key)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('does not take an object or a list for a single value', () => {
    const { missing } = checkRequiredParameters([p('a'), p('b'), p('c', { type: 'string[]' })], { a: {}, b: ['x'], c: ['x'] });
    expect(missing.map((m) => m.key)).toEqual(['a', 'b']);
  });

  it('counts false and 0 as given', () => {
    expect(checkRequiredParameters([p('a'), p('b')], { a: false, b: 0 })).toEqual({ missing: [], defaults: {} });
  });

  it('takes the default, and only where no value was given', () => {
    const params = [p('user', { default: 'admin' }), p('port', { default: 587 }), p('blank', { default: '' })];
    const { missing, defaults } = checkRequiredParameters(params, { port: 25 });
    expect(defaults).toEqual({ user: 'admin' });
    expect(missing.map((m) => m.key)).toEqual(['blank']);
  });

  it('leaves optional parameters alone, and an entry without parameters', () => {
    expect(checkRequiredParameters([p('a', { required: false, default: 'x' })], {})).toEqual({ missing: [], defaults: {} });
    expect(checkRequiredParameters(null, {})).toEqual({ missing: [], defaults: {} });
  });
});
