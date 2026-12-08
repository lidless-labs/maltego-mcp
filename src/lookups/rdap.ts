import { isIP } from "node:net";
import type { LookupOutcome } from "../types.js";
import { requestRdapJson, RdapTransportError } from "./rdap-transport.js";

const MAX_NAMESERVERS = 20;
const MAX_HOSTNAME_LENGTH = 253;
const MAX_REGISTRAR_LENGTH = 200;
const MAX_EVENT_DATE_LENGTH = 40;
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|([+-])(\d{2}):(\d{2}))$/i;
export const LDH_HOSTNAME = /^(?=.{1,253}\.?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/i;
// XML 1.0 rejects most C0 controls, and U+FFFE/U+FFFF are noncharacters.
const XML_UNSAFE = /[\u0000-\u001f\u007f\ufffe\uffff]/g;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

// Validate each RFC 3339 component, since Date.parse rolls impossible dates such as 02-31 forward.
function eventDate(value: string): string | undefined {
  if (value.length > MAX_EVENT_DATE_LENGTH) return undefined;
  const match = RFC3339.exec(value);
  if (!match) return undefined;
  const [, y, mo, d, h, mi, sec, , offH, offM] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return undefined;
  if (Number(h) > 23 || Number(mi) > 59 || Number(sec) > 59) return undefined;
  if (offH !== undefined && (Number(offH) > 23 || Number(offM) > 59)) return undefined;
  return value;
}

export interface RdapEntity {
  roles: string[];
  name?: string;
}

export interface RdapData {
  handle: string;
  status: string[];
  registrar?: string;
  nameservers: string[];
  events: { registration?: string; lastChanged?: string; expiration?: string };
  entities: RdapEntity[];
  cidr?: string[];
  country?: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const BOOTSTRAP_BASE = "https://data.iana.org/rdap";
type BootstrapKind = "dns" | "ipv4" | "ipv6";
type BootstrapEntry = { key: string; prefixLength?: number; servers: string[]; hasHttpServer?: boolean };
const bootstrapCache = new Map<BootstrapKind, Promise<BootstrapEntry[]>>();

class RdapRequestError extends Error {
  constructor(message: string, readonly retriable: boolean) {
    super(message);
    this.name = "RdapRequestError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readServices(value: unknown, kind: BootstrapKind): BootstrapEntry[] {
  if (!isRecord(value) || !Array.isArray(value.services)) {
    throw new RdapRequestError("RDAP bootstrap returned an invalid response", true);
  }
  const entries: BootstrapEntry[] = [];
  for (const service of value.services) {
    if (!Array.isArray(service) || !Array.isArray(service[0]) || !Array.isArray(service[1])) continue;
    const keys = service[0].filter((key): key is string => typeof key === "string");
    const advertisedServers = service[1].filter((server): server is string => {
      if (typeof server !== "string") return false;
      try {
        const protocol = new URL(server).protocol;
        return protocol === "https:" || protocol === "http:";
      } catch { return false; }
    });
    const servers = advertisedServers.filter((server) => new URL(server).protocol === "https:");
    const hasHttpServer = advertisedServers.some((server) => new URL(server).protocol === "http:");
    for (const key of keys) {
      if (kind === "dns") {
        entries.push({ key: key.toLowerCase().replace(/^\./, ""), servers, hasHttpServer });
      } else {
        const slash = key.lastIndexOf("/");
        const address = slash >= 0 ? key.slice(0, slash) : key;
        const prefixLength = slash >= 0 ? Number(key.slice(slash + 1)) : NaN;
        if (isIP(address) === (kind === "ipv4" ? 4 : 6) && Number.isInteger(prefixLength)) {
          entries.push({ key: address, prefixLength, servers, hasHttpServer });
        }
      }
    }
  }
  return entries;
}

function remainingMs(deadline: number, timeoutMs: number): number {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new RdapTransportError(`RDAP lookup timed out after ${timeoutMs}ms`, true);
  return remaining;
}

async function withinDeadline<T>(operation: Promise<T>, deadline: number, timeoutMs: number): Promise<T> {
  const remaining = remainingMs(deadline, timeoutMs);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RdapTransportError(`RDAP lookup timed out after ${timeoutMs}ms`, true)), remaining);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function bootstrap(kind: BootstrapKind, timeoutMs: number): Promise<BootstrapEntry[]> {
  const existing = bootstrapCache.get(kind);
  if (existing) return existing;
  const endpoint = `${BOOTSTRAP_BASE}/${kind === "dns" ? "dns" : kind}.json`;
  const pending = requestRdapJson(endpoint, timeoutMs).then((value) => readServices(value, kind));
  bootstrapCache.set(kind, pending);
  pending.catch(() => { if (bootstrapCache.get(kind) === pending) bootstrapCache.delete(kind); });
  return pending;
}

function ipv4ToBigInt(address: string): bigint {
  return address.split(".").reduce((value, octet) => (value << 8n) | BigInt(Number(octet)), 0n);
}

function ipv6ToBigInt(address: string): bigint {
  let value = address.toLowerCase();
  if (value.includes(".")) {
    const lastColon = value.lastIndexOf(":");
    const ipv4 = ipv4ToBigInt(value.slice(lastColon + 1));
    value = `${value.slice(0, lastColon)}:${Number((ipv4 >> 16n) & 0xffffn).toString(16)}:${Number(ipv4 & 0xffffn).toString(16)}`;
  }
  const halves = value.split("::");
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length > 1 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length > 1
    ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right]
    : left;
  return groups.reduce((result, group) => (result << 16n) | BigInt(parseInt(group || "0", 16)), 0n);
}

function isInNetwork(address: string, network: string, prefixLength: number, version: 4 | 6): boolean {
  const bits = version === 4 ? 32 : 128;
  if (prefixLength < 0 || prefixLength > bits) return false;
  const convert = version === 4 ? ipv4ToBigInt : ipv6ToBigInt;
  const shift = BigInt(bits - prefixLength);
  return convert(address) >> shift === convert(network) >> shift;
}

function authority(entries: BootstrapEntry[], query: string, kind: BootstrapKind): BootstrapEntry | undefined {
  if (kind === "dns") {
    const labels = query.toLowerCase().split(".");
    const tld = labels.at(-1) ?? "";
    return entries.find((entry) => entry.key === tld);
  }
  const version = kind === "ipv4" ? 4 : 6;
  return entries
    .filter((entry) => entry.prefixLength !== undefined && isInNetwork(query, entry.key, entry.prefixLength, version))
    .sort((a, b) => (b.prefixLength ?? 0) - (a.prefixLength ?? 0))[0];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function vcardName(value: unknown): string | undefined {
  if (!Array.isArray(value) || !Array.isArray(value[1])) return undefined;
  const fn = value[1].find((property: unknown) => Array.isArray(property) && property[0] === "fn");
  return Array.isArray(fn) && typeof fn[3] === "string" ? fn[3] : undefined;
}

function normalizedEntities(value: unknown, depth = 0): RdapEntity[] {
  if (!Array.isArray(value) || depth > 3) return [];
  const entities: RdapEntity[] = [];
  for (const candidate of value) {
    if (!isRecord(candidate)) continue;
    const roles = stringArray(candidate.roles);
    const name = vcardName(candidate.vcardArray) ?? (typeof candidate.name === "string" ? candidate.name : undefined);
    if (roles.length || name) entities.push({ roles, ...(name ? { name } : {}) });
    entities.push(...normalizedEntities(candidate.entities, depth + 1));
  }
  return entities;
}

function normalize(value: unknown, kind: BootstrapKind): RdapData {
  const expectedClass = kind === "dns" ? "domain" : "ip network";
  if (!isRecord(value) || value.errorCode !== undefined || value.objectClassName !== expectedClass) {
    throw new RdapRequestError(`RDAP returned an invalid ${expectedClass} response`, false);
  }
  const entities = normalizedEntities(value.entities);
  const registrarName = entities.find((entity) => entity.roles.includes("registrar"))?.name;
  const registrar = registrarName?.replace(XML_UNSAFE, "").trim().slice(0, MAX_REGISTRAR_LENGTH) || undefined;
  const events: RdapData["events"] = {};
  if (Array.isArray(value.events)) {
    for (const event of value.events) {
      if (!isRecord(event) || typeof event.eventDate !== "string") continue;
      const date = eventDate(event.eventDate);
      if (!date) continue;
      if (event.eventAction === "registration") events.registration = date;
      else if (event.eventAction === "last changed") events.lastChanged = date;
      else if (event.eventAction === "expiration") events.expiration = date;
    }
  }
  const nameservers = Array.isArray(value.nameservers)
    ? value.nameservers.filter(isRecord)
      .flatMap((item) => typeof item.ldhName === "string" && item.ldhName.length <= MAX_HOSTNAME_LENGTH && LDH_HOSTNAME.test(item.ldhName) ? [item.ldhName] : [])
      .slice(0, MAX_NAMESERVERS)
    : [];
  const cidr = Array.isArray(value.cidr0_cidrs) ? value.cidr0_cidrs.flatMap((item) => {
    if (!isRecord(item) || typeof item.length !== "number" || !Number.isInteger(item.length) || item.length < 0 || item.length > 128) return [];
    const prefix = typeof item.v4prefix === "string" ? item.v4prefix : item.v6prefix;
    return typeof prefix === "string" ? [`${prefix}/${item.length}`] : [];
  }) : [];
  return {
    handle: typeof value.handle === "string" ? value.handle : "",
    status: stringArray(value.status),
    ...(registrar ? { registrar } : {}),
    nameservers,
    events,
    entities,
    ...(cidr.length ? { cidr } : {}),
    ...(typeof value.country === "string" ? { country: value.country } : {}),
  };
}

export async function rdapLookup(query: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<LookupOutcome<RdapData>> {
  const normalized = query.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized) return { ok: false, error: "RDAP query must not be empty", retriable: false };
  const version = isIP(normalized);
  const kind: BootstrapKind = version === 4 ? "ipv4" : version === 6 ? "ipv6" : "dns";
  // One deadline covers the bootstrap fetch (or a wait on a shared cached fetch) and the authoritative request.
  const deadline = Date.now() + timeoutMs;
  try {
    const entries = await withinDeadline(bootstrap(kind, remainingMs(deadline, timeoutMs)), deadline, timeoutMs);
    const selected = authority(entries, normalized, kind);
    const server = selected?.servers[0];
    if (!server) {
      const suffix = kind === "dns" ? `.${normalized.split(".").at(-1) ?? ""}` : "for this address";
      if (kind === "dns" && selected?.hasHttpServer) {
        return { ok: false, error: `RDAP bootstrap only advertises HTTP servers for ${suffix}`, retriable: false };
      }
      return { ok: false, error: `RDAP bootstrap has no server ${kind === "dns" ? `for ${suffix}` : suffix}`, retriable: false };
    }
    const endpoint = new URL(`${kind === "dns" ? "domain" : "ip"}/${encodeURIComponent(normalized)}`, server.endsWith("/") ? server : `${server}/`);
    return { ok: true, data: normalize(await requestRdapJson(endpoint.toString(), remainingMs(deadline, timeoutMs)), kind) };
  } catch (err) {
    if (err instanceof RdapTransportError) return { ok: false, error: err.message, retriable: err.retriable };
    if (err instanceof RdapRequestError) return { ok: false, error: err.message, retriable: err.retriable };
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `RDAP lookup failed: ${message}`, retriable: true };
  }
}
