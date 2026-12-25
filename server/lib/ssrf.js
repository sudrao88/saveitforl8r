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

/** Pull an embedded IPv4 address out of an IPv4-mapped or NAT64 IPv6 address. */
const embeddedIpv4 = (ip) => {
  const prefix = ['::ffff:', '64:ff9b::'].find((p) => ip.startsWith(p));
  if (!prefix) return null;
  const rest = ip.slice(prefix.length);
  if (net.isIPv4(rest)) return rest;
  // Hex form, e.g. ::ffff:7f00:1 for 127.0.0.1
  const groups = rest.split(':');
  if (groups.length !== 2 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  const [hi, lo] = groups.map((g) => parseInt(g, 16));
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
};

const isPrivateIpv6 = (rawIp) => {
  const ip = rawIp.toLowerCase().split('%')[0]; // drop any zone id
  if (ip === '::' || ip === '::1') return true;
  const v4 = embeddedIpv4(ip);
  if (v4) return isPrivateIpv4(v4);
  // An embedded-IPv4 prefix we couldn't decode: don't guess.
  if (ip.startsWith('::ffff:') || ip.startsWith('64:ff9b:')) return true;
  if (/^f[cd]/.test(ip)) return true; // unique local fc00::/7
  if (/^fe[89ab]/.test(ip)) return true; // link-local fe80::/10
  if (ip.startsWith('ff')) return true; // multicast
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
