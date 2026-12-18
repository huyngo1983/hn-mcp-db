import { BlockList, isIP } from 'node:net';

/**
 * Normalizes an IP string by trimming whitespace, stripping brackets/zone IDs,
 * and unwrapping IPv4-mapped IPv6 addresses (e.g. `::ffff:127.0.0.1` -> `127.0.0.1`).
 */
export function normalizeIp(rawIp: string): string {
  let ip = rawIp.trim();
  if (!ip) {
    return '';
  }

  // Strip surrounding brackets if present (e.g. "[::1]")
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1).trim();
  }

  // Strip IPv6 zone index (e.g. "fe80::1%eth0")
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  // Unwrap IPv4-mapped IPv6 (e.g. "::ffff:192.0.2.1")
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const candidateV4 = ip.slice(7);
    if (isIP(candidateV4) === 4) {
      return candidateV4;
    }
  }

  return ip;
}

function parseCidrRule(rule: string): {
  ip: string;
  family: 'ipv4' | 'ipv6';
  prefix?: number;
} | null {
  const trimmed = rule.trim();
  if (!trimmed) {
    return null;
  }

  const slashIdx = trimmed.indexOf('/');
  if (slashIdx === -1) {
    const normalized = normalizeIp(trimmed);
    const version = isIP(normalized);
    if (version === 4) {
      return { ip: normalized, family: 'ipv4' };
    }
    if (version === 6) {
      return { ip: normalized, family: 'ipv6' };
    }
    return null;
  }

  // Reject multiple slashes
  if (trimmed.indexOf('/', slashIdx + 1) !== -1) {
    return null;
  }

  const addrPart = normalizeIp(trimmed.slice(0, slashIdx));
  const prefixRaw = trimmed.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixRaw)) {
    return null;
  }

  const version = isIP(addrPart);
  if (version === 0) {
    return null;
  }

  const prefix = Number.parseInt(prefixRaw, 10);
  const maxPrefix = version === 4 ? 32 : 128;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
    return null;
  }

  return {
    ip: addrPart,
    family: version === 4 ? 'ipv4' : 'ipv6',
    prefix,
  };
}

/**
 * Validates that a string is a valid IPv4/IPv6 address or CIDR subnet.
 */
export function isValidIpOrCidr(rule: string): boolean {
  return parseCidrRule(rule) !== null;
}

/**
 * Checks whether `clientIp` matches any entry in `allowedIps`.
 * An empty `allowedIps` list permits all IPs.
 */
export function isIpAllowed(clientIp: string, allowedIps: readonly string[]): boolean {
  if (allowedIps.length === 0) {
    return true;
  }

  const normalizedClient = normalizeIp(clientIp);
  const clientVersion = isIP(normalizedClient);
  if (clientVersion === 0) {
    return false;
  }

  const blockList = new BlockList();
  for (const rule of allowedIps) {
    const parsed = parseCidrRule(rule);
    if (!parsed) {
      continue;
    }
    if (parsed.prefix !== undefined) {
      blockList.addSubnet(parsed.ip, parsed.prefix, parsed.family);
    } else {
      blockList.addAddress(parsed.ip, parsed.family);
    }
  }

  return blockList.check(normalizedClient, clientVersion === 4 ? 'ipv4' : 'ipv6');
}
