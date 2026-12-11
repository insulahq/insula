import { describe, it, expect } from 'vitest';
import { webLinkOrNull } from './web-link.js';

describe('webLinkOrNull', () => {
  it('keeps absolute http and https links', () => {
    expect(webLinkOrNull('https://example.test/docs')).toBe('https://example.test/docs');
    expect(webLinkOrNull('http://example.test/')).toBe('http://example.test/');
    expect(webLinkOrNull('  https://example.test/a b ')).toBe('https://example.test/a%20b');
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    '//example.test/x',
    '/relative/path',
    'not a url',
    '',
    '   ',
  ])('drops %j', (value) => {
    expect(webLinkOrNull(value)).toBeNull();
  });

  it('drops values that are not strings', () => {
    expect(webLinkOrNull(null)).toBeNull();
    expect(webLinkOrNull(undefined)).toBeNull();
    expect(webLinkOrNull(42)).toBeNull();
  });
});
