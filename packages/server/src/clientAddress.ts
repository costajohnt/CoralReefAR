import type { FastifyRequest } from 'fastify';
import { isIP } from 'node:net';
import { config } from './config.js';
import { isPrivateAddress } from './proxyTrust.js';

/**
 * The visitor's address. Every per-IP limit, the device hash and the WebSocket
 * cap read it from here, so they can't disagree about who a request is from.
 *
 * TRUSTED_CLIENT_IP_HEADER names a header the proxy sets to the address it
 * accepted the connection from (`fly-client-ip` on Fly, whose X-Forwarded-For
 * ends with the app's own address, so counting hops finds the wrong one). It is
 * believed only when the direct peer is a private address, meaning a proxy: a
 * client connecting straight to us could write anything in it. A missing or
 * malformed value falls back to req.ip, which TRUST_PROXY_HOPS controls.
 */
export function clientIp(req: FastifyRequest): string {
  const header = config.trustedClientIpHeader;
  if (header && isPrivateAddress(req.socket.remoteAddress ?? '')) {
    // Node joins repeated headers with ", ", which isIP rejects.
    const value = req.headers[header];
    if (typeof value === 'string' && isIP(value)) return value;
  }
  return req.ip || 'unknown';
}

/** The eight 16-bit groups of a valid IPv6 address. */
function ipv6Groups(ip: string): number[] {
  // The URL parser rewrites any spelling (long form, dotted tail, upper case)
  // to compressed lower-case hex. It rejects a zone id, so drop that first.
  const host = new URL(`http://[${ip.split('%')[0]}]`).hostname.slice(1, -1);
  const [head = '', tail] = host.split('::');
  const before = head ? head.split(':') : [];
  const after = tail ? tail.split(':') : [];
  const zeros = Array<string>(8 - before.length - after.length).fill('0');
  return [...before, ...zeros, ...after].map((g) => parseInt(g, 16));
}

/**
 * What a per-client limit counts by. One IPv6 customer gets a whole /64 and can
 * pick a new address in it for every request, so the /64 is the client. An
 * IPv4-mapped address (`::ffff:203.0.113.9`) is that IPv4 address. Anything
 * that isn't an IP address is returned unchanged.
 */
export function clientKey(ip: string): string {
  if (isIP(ip) !== 6) return ip;
  const g = ipv6Groups(ip);
  if (g[5] === 0xffff && g.slice(0, 5).every((n) => n === 0)) {
    return g.slice(6).flatMap((n) => [n >> 8, n & 0xff]).join('.');
  }
  return `${g.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
}
