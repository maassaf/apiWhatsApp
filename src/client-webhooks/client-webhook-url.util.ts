import { isIP } from "node:net";

export class ClientWebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientWebhookUrlError";
  }
}

export function normalizeClientWebhookUrl(input: string): string {
  const candidate = input.trim();
  if (!candidate) {
    throw new ClientWebhookUrlError("Client webhook URL cannot be blank");
  }
  if (candidate.length > 2048) {
    throw new ClientWebhookUrlError("Client webhook URL cannot exceed 2048 characters");
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    throw new ClientWebhookUrlError("Client webhook URL must be an absolute URL");
  }

  const allowHttp = process.env.NODE_ENV === "test";
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new ClientWebhookUrlError("Client webhook URL must use HTTPS");
  }
  if (!url.hostname) {
    throw new ClientWebhookUrlError("Client webhook URL requires a hostname");
  }
  if (url.username || url.password) {
    throw new ClientWebhookUrlError("Client webhook URL cannot contain embedded credentials");
  }
  if (url.hash) {
    throw new ClientWebhookUrlError("Client webhook URL cannot contain a fragment");
  }

  const hostname = stripIpv6Brackets(url.hostname).toLowerCase();
  if (
    hostname === "localhost"
    || hostname.endsWith(".localhost")
    || hostname.endsWith(".local")
  ) {
    throw new ClientWebhookUrlError("Client webhook URL cannot target a local hostname");
  }

  if (!allowHttp && isIP(hostname) !== 0 && !isPublicWebhookAddress(hostname)) {
    throw new ClientWebhookUrlError("Client webhook URL cannot target a non-public IP address");
  }

  return url.toString();
}

export function webhookUrlAuditMetadata(value: string): { host: string; port?: string } {
  const url = new URL(value);
  return {
    host: stripIpv6Brackets(url.hostname).toLowerCase(),
    ...(url.port ? { port: url.port } : {}),
  };
}

export function isPublicWebhookAddress(address: string): boolean {
  const normalized = stripIpv6Brackets(address).toLowerCase();
  const version = isIP(normalized);

  if (version === 4) {
    return isPublicIpv4(normalized);
  }
  if (version === 6) {
    return isPublicIpv6(normalized);
  }
  return false;
}

function isPublicIpv4(address: string): boolean {
  const parts = address.split(".").map(Number);
  if (
    parts.length !== 4
    || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }

  const [a, b, c, d] = parts as [number, number, number, number];

  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  if (a === 255 && b === 255 && c === 255 && d === 255) return false;

  return true;
}

function isPublicIpv6(address: string): boolean {
  const mapped = mappedIpv4FromIpv6(address);
  if (mapped) {
    return isPublicIpv4(mapped);
  }

  if (address === "::" || address === "::1" || address.startsWith("::")) {
    return false;
  }
  if (
    address === "64:ff9b::"
    || address.startsWith("64:ff9b::")
    || address === "64:ff9b:1::"
    || address.startsWith("64:ff9b:1:")
  ) {
    return false;
  }
  if (address === "100::" || address.startsWith("100::")) return false;
  if (
    address === "100:0:0:1::"
    || address.startsWith("100:0:0:1:")
  ) {
    return false;
  }
  if (address.startsWith("fc") || address.startsWith("fd")) return false;
  if (/^fe[89a-f]/u.test(address)) return false;
  if (address.startsWith("ff")) return false;
  if (
    address === "2001::"
    || address.startsWith("2001::")
    || address.startsWith("2001:0:")
  ) {
    return false;
  }
  if (
    address === "2001:2::"
    || address.startsWith("2001:2::")
    || address.startsWith("2001:2:0:")
  ) {
    return false;
  }
  if (address === "2001:db8::" || address.startsWith("2001:db8:")) return false;
  if (address === "2002::" || address.startsWith("2002:")) return false;
  const documentation3fff = /^3fff:([0-9a-f]{0,4})(?::|$)/u.exec(address);
  if (documentation3fff) {
    const secondHextet = documentation3fff[1]
      ? Number.parseInt(documentation3fff[1], 16)
      : 0;
    if (secondHextet <= 0x0fff) {
      return false;
    }
  }
  if (address === "5f00::" || address.startsWith("5f00:")) return false;

  return true;
}

function mappedIpv4FromIpv6(address: string): string | undefined {
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(address)?.[1];
  if (dotted) {
    return dotted;
  }

  const hexadecimal =
    /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(address);
  if (!hexadecimal) {
    return undefined;
  }

  const high = Number.parseInt(hexadecimal[1]!, 16);
  const low = Number.parseInt(hexadecimal[2]!, 16);
  return [
    high >>> 8,
    high & 0xff,
    low >>> 8,
    low & 0xff,
  ].join(".");
}

function stripIpv6Brackets(value: string): string {
  return value.startsWith("[") && value.endsWith("]")
    ? value.slice(1, -1)
    : value;
}
