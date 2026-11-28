import { resolveTxt } from "node:dns/promises";
import { isIP } from "node:net";
import type { LookupOutcome } from "../types.js";
import { LookupTimeoutError, withLookupTimeout } from "./timeout.js";

export interface AsnData {
  ip: string;
  asn: number;
  prefix: string;
  country: string;
  registry: string;
  allocated: string;
  organization?: string;
}

function reverseIPv4(ip: string): string {
  return ip.split(".").reverse().join(".");
}

function reverseIPv6(ip: string): string {
  const normalized = ip.toLowerCase();
  const withoutZone = normalized.split("%")[0]!;
  const parts = withoutZone.split(":");
  const ipv4Tail = parts.at(-1)?.includes(".") ? parts.pop() : undefined;
  if (ipv4Tail) {
    const octets = ipv4Tail.split(".").map(Number);
    parts.push(((octets[0]! << 8) | octets[1]!).toString(16));
    parts.push(((octets[2]! << 8) | octets[3]!).toString(16));
  }

  const gap = parts.indexOf("");
  const groups = gap === -1
    ? parts
    : [...parts.slice(0, gap), ...Array<string>(9 - parts.length).fill("0"), ...parts.slice(gap + 1)];
  return groups
    .map((group) => Number.parseInt(group || "0", 16).toString(16).padStart(4, "0"))
    .join("")
    .split("")
    .reverse()
    .join(".");
}

async function performAsnLookup(ip: string): Promise<AsnData> {
  const ipVersion = isIP(ip);
  if (ipVersion === 0) {
    throw new InvalidAsnInputError();
  }
  const originHost = ipVersion === 4
    ? `${reverseIPv4(ip)}.origin.asn.cymru.com`
    : `${reverseIPv6(ip)}.origin6.asn.cymru.com`;
  const originRecords = await resolveTxt(originHost);
  const originText = originRecords[0]?.join("") ?? "";
  const [asnStr, prefix, country, registry, allocated] = originText
    .split("|")
    .map((s) => s.trim());
  const primaryAsn = asnStr?.split(/\s+/)[0] ?? "";
  if (!/^\d+$/.test(primaryAsn)) {
    throw new NoAsnRecordError();
  }
  const asn = Number(primaryAsn);
  if (!Number.isSafeInteger(asn) || asn <= 0 || !prefix || !country) {
    throw new NoAsnRecordError();
  }
  let organization: string | undefined;
  try {
    const asHost = `AS${asn}.asn.cymru.com`;
    const asRecords = await resolveTxt(asHost);
    const asText = asRecords[0]?.join("") ?? "";
    const parts = asText.split("|").map((s) => s.trim());
    organization = parts[4];
  } catch {
    organization = undefined;
  }
  return { ip, asn, prefix, country, registry, allocated, organization };
}

class InvalidAsnInputError extends Error {
  constructor() { super("invalid IP address"); }
}

class NoAsnRecordError extends Error {
  constructor() { super("no ASN record"); }
}

export async function asnLookup(
  ip: string,
  timeoutMs: number = 30_000,
): Promise<LookupOutcome<AsnData>> {
  try {
    const data = await withLookupTimeout(performAsnLookup(ip), timeoutMs, "asn lookup");
    return { ok: true, data };
  } catch (err) {
    if (err instanceof InvalidAsnInputError) {
      return { ok: false, error: err.message, retriable: false };
    }
    if (err instanceof NoAsnRecordError) {
      return { ok: false, error: err.message, retriable: false };
    }
    if (err instanceof LookupTimeoutError) {
      return { ok: false, error: err.message, retriable: true, retryAfterMs: timeoutMs };
    }
    const dnsCode = (err as NodeJS.ErrnoException).code;
    if (dnsCode === "ENOTFOUND" || dnsCode === "ENODATA") {
      return { ok: false, error: "no ASN record", retriable: false };
    }
    return {
      ok: false,
      error: `asn lookup failed: ${(err as Error).message}`,
      retriable: true
    };
  }
}
