/**
 * Shared IP classification and SSRF / private-network destination guard for remote MCP transports
 * and MCP OAuth discovery.
 */
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export type McpHostResolver = (hostname: string) => Promise<string[]>;

export interface McpPrivateNetworkPolicy {
  readonly mode: 'allow' | 'deny';
  /**
   * Fixed loopback origin (`http://localhost:<port>`, `http://127.0.0.1:<port>`, `http://[::1]:<port>`)
   * explicitly configured and approved by the user for a local development MCP server.
   * Only requests remaining on this exact origin are permitted; cross-origin redirects to any
   * other loopback port/host or private/metadata IP are still blocked.
   */
  readonly allowedLoopbackOrigin?: string;
  readonly resolveHost?: McpHostResolver;
}

export class McpPrivateNetworkError extends Error {
  override readonly name = 'McpPrivateNetworkError';
  readonly code = 'MCP_PRIVATE_NETWORK_BLOCKED' as const;

  constructor(
    message = 'MCP destination on a private or loopback network is blocked.',
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

const resolveWithDns: McpHostResolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((entry) => entry.address);

/** `[::1]` → `::1`; URL.hostname keeps IPv6 brackets. */
export function stripHostBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

export function isLoopbackHost(hostname: string): boolean {
  const host = stripHostBrackets(hostname).toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  return isIP(host) !== 0 && isPrivateAddress(host) === 'loopback';
}

/**
 * True for `0.0.0.0` / `::` / `::ffff:0.0.0.0` unspecified addresses, which
 * POSIX networking connects to the local host when used as a client target.
 */
export function isUnspecifiedIpAddress(hostname: string): boolean {
  const ip = stripHostBrackets(hostname).toLowerCase();
  const version = isIP(ip);
  if (version === 4) return ip === '0.0.0.0';
  if (version !== 6) return false;
  const expanded = expandIpv6(ip);
  if (expanded.every((hextet) => hextet === 0)) return true;
  return embeddedIpv4(expanded) === '0.0.0.0';
}

/**
 * Classifies an IP literal: 'loopback', 'private' (RFC 1918 / ULA / link-local / CGNAT /
 * cloud metadata 169.254.169.254 / unspecified / multicast) or false for public addresses.
 * IPv6 forms that embed an IPv4 address (mapped `::ffff:0:0/96`, NAT64 `64:ff9b::/96`,
 * compatible `::/96`) are classified by the embedded address, whatever their textual notation.
 */
export function isPrivateAddress(address: string): 'loopback' | 'private' | false {
  const ip = stripHostBrackets(address).toLowerCase();
  const version = isIP(ip);
  if (version === 4) return classifyIpv4(ip);
  return version === 6 ? classifyIpv6(expandIpv6(ip)) : false;
}

/**
 * Checks whether `parsed` resolves to a blocked loopback, private, link-local, or cloud-metadata
 * address. When `allowedLoopbackOrigin` matches `parsed.origin`, loopback is allowed only if the
 * hostname is a loopback host and does not resolve to any non-loopback address.
 */
export async function isBlockedPrivateDestination(
  parsed: URL,
  options?: {
    readonly allowedLoopbackOrigin?: string;
    readonly resolveHost?: McpHostResolver;
  },
): Promise<boolean> {
  const resolveHost = options?.resolveHost ?? resolveWithDns;
  const host = stripHostBrackets(parsed.hostname);
  const loopback = isLoopbackHost(parsed.hostname);

  if (options?.allowedLoopbackOrigin && parsed.origin === options.allowedLoopbackOrigin) {
    if (!loopback) return true;
    if (isIP(host) !== 0) return isPrivateAddress(host) !== 'loopback';
    const addresses = await resolveHost(host);
    return (
      addresses.length === 0 ||
      addresses.some((address) => isPrivateAddress(address) !== 'loopback')
    );
  }

  if (loopback) return true;
  const addresses = isIP(host) !== 0 ? [host] : await resolveHost(host);
  if (addresses.length === 0) return true;
  return addresses.some((address) => isPrivateAddress(address) !== false);
}

/**
 * Enforces HTTP/HTTPS protocol, absence of embedded URL credentials, and `privateNetworkPolicy`
 * before a request or redirect hop is dispatched.
 */
export async function assertMcpTransportUrlAllowed(
  url: string | URL,
  policy?: McpPrivateNetworkPolicy,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw new TypeError('Invalid MCP transport URL.', { cause: error });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new TypeError('MCP transport URL must use HTTP or HTTPS without embedded credentials.');
  }
  if (!policy || policy.mode === 'allow') return;
  const blocked = await isBlockedPrivateDestination(parsed, {
    ...(policy.allowedLoopbackOrigin
      ? { allowedLoopbackOrigin: policy.allowedLoopbackOrigin }
      : {}),
    ...(policy.resolveHost ? { resolveHost: policy.resolveHost } : {}),
  });
  if (blocked) {
    throw new McpPrivateNetworkError();
  }
}

/** [first-hextet value, mask]: fc00::/7 ULA, fe80::/10 link-local, fec0::/10 site-local, ff00::/8 multicast. */
const IPV6_NON_PUBLIC_PREFIXES: ReadonlyArray<readonly [number, number]> = [
  [0xfc00, 0xfe00],
  [0xfe80, 0xffc0],
  [0xfec0, 0xffc0],
  [0xff00, 0xff00],
];

function classifyIpv6(h: readonly number[]): 'loopback' | 'private' | false {
  const last = h[7] ?? 0;
  if (h.slice(0, 7).every((hextet) => hextet === 0) && last <= 1) {
    return last === 1 ? 'loopback' : 'private';
  }
  const embedded = embeddedIpv4(h);
  if (embedded) return classifyIpv4(embedded);
  const first = h[0] ?? 0;
  return IPV6_NON_PUBLIC_PREFIXES.some(([value, mask]) => (first & mask) === value)
    ? 'private'
    : false;
}

/** IPv4 carried by mapped `::ffff:0:0/96`, compatible `::/96` or NAT64 `64:ff9b::/96`. */
function embeddedIpv4(h: readonly number[]): string | undefined {
  const zero = (from: number, to: number) => h.slice(from, to).every((hextet) => hextet === 0);
  const mappedOrCompatible = zero(0, 5) && (h[5] === 0xffff || h[5] === 0);
  const nat64 = h[0] === 0x64 && h[1] === 0xff9b && zero(2, 6);
  if (!mappedOrCompatible && !nat64) return undefined;
  const [high = 0, low = 0] = [h[6], h[7]];
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
}

/** Eight numeric hextets for a valid IPv6 literal (handles `::` and a dotted IPv4 tail). */
function expandIpv6(ip: string): number[] {
  let text = ip.split('%')[0] ?? ip;
  const lastColon = text.lastIndexOf(':');
  if (lastColon !== -1 && text.indexOf('.', lastColon + 1) !== -1) {
    const parts = text.slice(lastColon + 1).split('.');
    if (parts.length === 4 && parts.every((part) => part.length > 0 && part.length <= 3 && /^\d+$/u.test(part))) {
      const [a = 0, b = 0, c = 0, d = 0] = parts.map(Number);
      text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
  }
  const [head = '', tail] = text.split('::');
  const parse = (part: string) =>
    part ? part.split(':').map((hex) => Number.parseInt(hex, 16)) : [];
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** [network, prefix length, classification] for non-public IPv4 ranges. */
const IPV4_RANGES: ReadonlyArray<readonly [string, number, 'loopback' | 'private']> = [
  ['127.0.0.0', 8, 'loopback'],
  ['0.0.0.0', 8, 'private'],
  ['10.0.0.0', 8, 'private'],
  ['100.64.0.0', 10, 'private'],
  ['169.254.0.0', 16, 'private'],
  ['172.16.0.0', 12, 'private'],
  ['192.168.0.0', 16, 'private'],
  ['224.0.0.0', 3, 'private'],
];

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((value, octet) => (value << 8) + Number(octet), 0) >>> 0;
}

function classifyIpv4(ip: string): 'loopback' | 'private' | false {
  const address = ipv4ToInt(ip);
  for (const [network, prefix, kind] of IPV4_RANGES) {
    const mask = (0xffffffff << (32 - prefix)) >>> 0;
    if ((address & mask) >>> 0 === ipv4ToInt(network)) return kind;
  }
  return false;
}
