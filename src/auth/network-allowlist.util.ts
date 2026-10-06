import { BlockList, isIP } from "node:net";

export type IpFamily = "ipv4" | "ipv6";

interface ParsedCidr {
  address: string;
  family: IpFamily;
  prefix: number;
  normalized: string;
}

export class NetworkAllowlistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkAllowlistError";
  }
}

export function normalizeAllowedCidrs(values: string[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }

  const normalized = values.map((value, index) => parseCidr(value, `allowedCidrs[${index}]`).normalized);
  return [...new Set(normalized)].sort();
}

export function isAddressAllowed(clientAddress: string | undefined, allowedCidrs: string[]): boolean {
  if (allowedCidrs.length === 0) {
    return true;
  }

  const address = normalizeClientAddress(clientAddress);
  if (!address) {
    return false;
  }

  const familyNumber = isIP(address);
  if (familyNumber === 0) {
    return false;
  }
  const family: IpFamily = familyNumber === 4 ? "ipv4" : "ipv6";

  for (let index = 0; index < allowedCidrs.length; index += 1) {
    let candidate: ParsedCidr;
    try {
      candidate = parseCidr(allowedCidrs[index]!, `allowedCidrs[${index}]`);
    } catch {
      // Persisted invalid policy must fail closed rather than accidentally admit traffic.
      return false;
    }

    if (candidate.family !== family) {
      continue;
    }

    const blockList = new BlockList();
    blockList.addSubnet(candidate.address, candidate.prefix, candidate.family);
    if (blockList.check(address, family)) {
      return true;
    }
  }

  return false;
}

export function equalNetworkBoundary(left: string[], right: string[]): boolean {
  const normalizedLeft = normalizeAllowedCidrs(left);
  const normalizedRight = normalizeAllowedCidrs(right);
  return normalizedLeft.length === normalizedRight.length
    && normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

export function normalizeClientAddress(value: string | undefined): string | undefined {
  if (!value) {
    return undefined;
  }

  let candidate = value.trim();
  if (!candidate) {
    return undefined;
  }

  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }

  const zoneIndex = candidate.indexOf("%");
  if (zoneIndex >= 0) {
    candidate = candidate.slice(0, zoneIndex);
  }

  const mappedPrefix = "::ffff:";
  if (candidate.toLowerCase().startsWith(mappedPrefix)) {
    const mapped = candidate.slice(mappedPrefix.length);
    if (isIP(mapped) === 4) {
      return mapped;
    }
  }

  return isIP(candidate) === 0 ? undefined : candidate;
}

function parseCidr(value: string, label: string): ParsedCidr {
  if (typeof value !== "string") {
    throw new NetworkAllowlistError(`${label} must be a string`);
  }

  const trimmed = value.trim();
  if (!trimmed) {
    throw new NetworkAllowlistError(`${label} cannot be blank`);
  }
  if (trimmed.length > 128) {
    throw new NetworkAllowlistError(`${label} cannot exceed 128 characters`);
  }

  const parts = trimmed.split("/");
  if (parts.length > 2) {
    throw new NetworkAllowlistError(`${label} must be an IP address or CIDR`);
  }

  const address = normalizeClientAddress(parts[0]);
  if (!address) {
    throw new NetworkAllowlistError(`${label} must contain a valid IPv4 or IPv6 address`);
  }

  const familyNumber = isIP(address);
  const family: IpFamily = familyNumber === 4 ? "ipv4" : "ipv6";
  const maxPrefix = familyNumber === 4 ? 32 : 128;

  let prefix = maxPrefix;
  if (parts.length === 2) {
    const rawPrefix = parts[1];
    if (!rawPrefix || !/^\d+$/.test(rawPrefix)) {
      throw new NetworkAllowlistError(`${label} has an invalid CIDR prefix`);
    }
    prefix = Number(rawPrefix);
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
      throw new NetworkAllowlistError(`${label} CIDR prefix must be between 0 and ${maxPrefix}`);
    }
  }

  // Let Node's network implementation reject any family/subnet edge case consistently.
  try {
    const blockList = new BlockList();
    blockList.addSubnet(address, prefix, family);
  } catch {
    throw new NetworkAllowlistError(`${label} must be a valid ${family.toUpperCase()} network`);
  }

  return {
    address,
    family,
    prefix,
    normalized: `${address}/${prefix}`,
  };
}
