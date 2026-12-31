/**
 * SSRF guards for server-side fetches of user-supplied URLs.
 *
 * Two layers:
 *  - isPublicUrl: synchronous check of the URL as written (scheme, hostname,
 *    literal IPs). Cheap enough to filter URLs anywhere.
 *  - isPublicDestination: also resolves the hostname and rejects it if any
 *    address is private. Use this immediately before the server itself fetches.
 *
 * Known gap: the fetch does its own DNS lookup after ours, so a hostile DNS
 * server could answer differently the second time (DNS rebinding). Closing
 * that needs the connection pinned to the address we checked.
 */
import net from 'node:net';
import { lookup } from 'node:dns/promises';

const isPrivateIpv4 = (ip) => {
  const [a, b, c] = ip.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // carrier-grade NAT
  if (a === 169 && b === 254) return true; // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
};

/**
 * Expand an IPv6 address to its eight 16-bit groups. Handles `::` and a
 * dotted IPv4 tail (`::ffff:1.2.3.4`). Returns null if it can't be parsed.
 */
const expandIpv6 = (ip) => {
  let text = ip;
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    const [a, b, c, d] = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':'));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
};

const ipv4FromGroups = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;

const isPrivateIpv6 = (rawIp) => {
  const ip = rawIp.toLowerCase().split('%')[0]; // drop any zone id
  const g = expandIpv6(ip);
  if (!g) return true; // can't read it: don't guess

  // Forms that carry an IPv4 address: judge them by that address, since a
  // gateway or dual-stack host may deliver the connection to it.
  const firstFiveZero = g.slice(0, 5).every((x) => x === 0);
  // ::a.b.c.d (IPv4-compatible; also covers :: and ::1) and ::ffff:a.b.c.d (IPv4-mapped)
  if (firstFiveZero && (g[5] === 0 || g[5] === 0xffff)) return isPrivateIpv4(ipv4FromGroups(g[6], g[7]));
  // ::ffff:0:a.b.c.d (IPv4-translated)
  if (g.slice(0, 4).every((x) => x === 0) && g[4] === 0xffff && g[5] === 0) return isPrivateIpv4(ipv4FromGroups(g[6], g[7]));
  // 64:ff9b::/96 (NAT64)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return isPrivateIpv4(ipv4FromGroups(g[6], g[7]));
  // 2002::/16 (6to4): the IPv4 address is the next 32 bits
  if (g[0] === 0x2002) return isPrivateIpv4(ipv4FromGroups(g[1], g[2]));

  if (g[0] === 0x64 && g[1] === 0xff9b) return true; // 64:ff9b:1::/48 local-use NAT64, and anything else under the prefix
  if (g[0] === 0x2001 && g[1] === 0) return true; // 2001::/32 Teredo tunnels
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true; // documentation
  if (g[0] === 0x100 && g.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 discard
  if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((g[0] & 0xffc0) === 0xfec0) return true; // site-local fec0::/10 (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true; // multicast
  return false;
};

/** True when `ip` is a literal address that is safe to connect to. */
export const isPublicIp = (ip) => {
  if (net.isIPv4(ip)) return !isPrivateIpv4(ip);
  if (net.isIPv6(ip)) return !isPrivateIpv6(ip);
  return false;
};

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'metadata']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal'];

/** Hostname as the URL parser gives it, without the brackets around IPv6. */
const bareHostname = (parsed) => parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');

export const isPublicUrl = (urlString) => {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

    const hostname = bareHostname(parsed);
    if (!hostname) return false;
    if (BLOCKED_HOSTNAMES.has(hostname)) return false;
    if (BLOCKED_SUFFIXES.some((s) => hostname.endsWith(s))) return false;
    if (net.isIP(hostname)) return isPublicIp(hostname);

    return true;
  } catch {
    return false;
  }
};

/**
 * isPublicUrl, plus: the hostname must resolve, and every address it resolves
 * to must be public. Catches public names that point at private addresses.
 */
export const isPublicDestination = async (urlString, resolve = lookup) => {
  if (!isPublicUrl(urlString)) return false;
  const hostname = bareHostname(new URL(urlString));
  if (net.isIP(hostname)) return true; // literal, already checked
  try {
    const addresses = await resolve(hostname, { all: true });
    return addresses.length > 0 && addresses.every((a) => isPublicIp(a.address));
  } catch {
    return false;
  }
};
