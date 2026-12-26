import { describe, it, expect } from 'vitest';
import { normaliseVersionLockMode } from './service.js';

describe('normaliseVersionLockMode', () => {
  it.each(['strict', 'open', 'advisory'])('keeps %s', (mode) => {
    expect(normaliseVersionLockMode(mode)).toBe(mode);
  });

  it.each([undefined, null, '', 'Strict', 'locked', 3])('treats %s as advisory', (mode) => {
    expect(normaliseVersionLockMode(mode)).toBe('advisory');
  });
});
