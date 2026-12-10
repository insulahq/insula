import { describe, it, expect } from 'vitest';
import { rateLimitClientKey } from './client-ip-key.js';

describe('rateLimitClientKey', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::1', '2001:db8:1:2::/64'],
    ['2001:DB8:0001:0002:0:0:0:ffff', '2001:db8:1:2::/64'],
    ['2001:db8::1', '2001:db8:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
  ])('%s → %s', (ip, key) => {
    expect(rateLimitClientKey(ip)).toBe(key);
  });

  it('puts every address of one /64 under one key', () => {
    const a = rateLimitClientKey('2001:db8:1:2:1111:2222:3333:4444');
    const b = rateLimitClientKey('2001:db8:1:2:5555:6666:7777:8888');
    const c = rateLimitClientKey('2001:db8:1:3::1');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
