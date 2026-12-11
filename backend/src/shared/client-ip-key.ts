import net from 'node:net';

/**
 * The rate-limit key for an unauthenticated client. An IPv4 address is one
 * client; an IPv6 client usually holds a whole /64 and can use a fresh
 * address for every request, so per-address counting never caught up with
 * it. IPv6 is keyed by its /64, an IPv4-mapped IPv6 address by its IPv4.
 */
export function rateLimitClientKey(ip: string): string {
  if (!net.isIPv6(ip)) return ip;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1]!;
  const groups = expandIpv6(ip);
  return groups ? `${groups.slice(0, 4).join(':')}::/64` : ip;
}

/** The eight hextets of an IPv6 address, or null if it is not one we can expand. */
function expandIpv6(ip: string): string[] | null {
  const address = ip.split('%')[0]!; // drop a zone id
  if (address.includes('.')) return null; // embedded IPv4 (other than ::ffff:) — rare; key as-is
  const [head, tail, ...rest] = address.split('::');
  if (rest.length > 0) return null;
  const headParts = head ? head.split(':') : [];
  const tailParts = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  if (tail === undefined ? missing !== 0 : missing < 1) return null;
  const parts = [...headParts, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...tailParts];
  return parts.map((p) => p.toLowerCase().replace(/^0+(?=.)/, ''));
}
