import { lookup as dnsLookup } from "node:dns/promises";
import { connect as netConnect, isIP } from "node:net";
import type { Duplex } from "node:stream";
import { domainToASCII } from "node:url";
import { SERVERS } from "whois";
import type { LookupOutcome } from "../types.js";
import { LDH_HOSTNAME } from "./rdap.js";
import { isPublicAddress } from "./rdap-transport.js";
import { LookupTimeoutError } from "./timeout.js";

export interface WhoisData {
  domain: string;
  raw: string;
  registrar?: string;
  nameservers: string[];
  creationDate?: string;
  updatedDate?: string;
  registryExpiryDate?: string;
}

export const WHOIS_PORT = 43;
export const MAX_WHOIS_REPLY_BYTES = 256 * 1024;
const DEFAULT_QUERY = "$addr\r\n";
const IP_LITERAL = /^[0-9a-f:.]+$/i;
// Same referral labels the `whois` package recognizes. Only the first match is considered.
const REFERRAL_LINE =
  /(?:ReferralServer|Registrar Whois|Whois Server|WHOIS Server|Registrar WHOIS Server|refer):[^\S\n]*(?:(?:r?whois|https?):\/\/)?([0-9A-Za-z.\-_]*(?::\d+)?)/;

type Address = { address: string; family: number };
type ServerSpec = { host: string; query: string };

export type WhoisClientDependencies = {
  servers: Record<string, unknown>;
  resolve: (hostname: string) => Promise<Address[]>;
  connect: (address: string, family: number, port: number) => Duplex;
  isPublicAddress: (address: string, family: number) => boolean;
};

class WhoisTargetError extends Error {}

function extract(line: RegExp, text: string): string | undefined {
  const m = text.match(line);
  return m ? m[1].trim() : undefined;
}

function extractAll(line: RegExp, text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(line)) {
    out.push(match[1].trim());
  }
  return out;
}

function parseServerEntry(entry: unknown): ServerSpec | undefined {
  if (typeof entry === "string") {
    const [host, port] = entry.split(":");
    if (!host || (port !== undefined && Number(port) !== WHOIS_PORT)) return undefined;
    return { host, query: DEFAULT_QUERY };
  }
  if (entry && typeof entry === "object") {
    const { host, port, query } = entry as { host?: unknown; port?: unknown; query?: unknown };
    if (typeof host !== "string" || !host) return undefined;
    if (port !== undefined && port !== WHOIS_PORT) return undefined;
    return { host, query: typeof query === "string" ? query : DEFAULT_QUERY };
  }
  return undefined;
}

function normalizeQuery(input: string): string | undefined {
  if (typeof input !== "string") return undefined;
  const trimmed = input.trim();
  if (!trimmed) return undefined;
  if (isIP(trimmed) !== 0) return IP_LITERAL.test(trimmed) ? trimmed.toLowerCase() : undefined;
  if (/[\s@/\\:%]/.test(trimmed)) return undefined;
  const ascii = domainToASCII(trimmed);
  return ascii && LDH_HOSTNAME.test(ascii) ? ascii.replace(/\.$/, "").toLowerCase() : undefined;
}

function pickInitialServer(query: string, servers: Record<string, unknown>): ServerSpec | undefined {
  if (isIP(query) !== 0) {
    const rir = (servers["_"] as { ip?: unknown } | undefined)?.ip;
    return parseServerEntry(rir);
  }
  let suffix = query;
  while (suffix) {
    const spec = Object.hasOwn(servers, suffix) ? parseServerEntry(servers[suffix]) : undefined;
    if (spec) return spec;
    suffix = suffix.replace(/^.+?(\.|$)/, "");
  }
  return undefined;
}

function parseReferral(reply: string, current: ServerSpec): ServerSpec | undefined {
  const match = reply.replace(/\r/g, "").match(REFERRAL_LINE);
  if (!match || !match[1]) return undefined;
  const value = match[1];
  const colon = value.lastIndexOf(":");
  const host = (colon === -1 ? value : value.slice(0, colon)).replace(/\.$/, "").toLowerCase();
  const port = colon === -1 ? undefined : Number(value.slice(colon + 1));
  if (port !== undefined && port !== WHOIS_PORT) return undefined;
  if (!host || host === current.host.toLowerCase()) return undefined;
  if (isIP(host) === 0 && !LDH_HOSTNAME.test(host)) return undefined;
  return { host, query: DEFAULT_QUERY };
}

// Invalid bytes decode to 3-byte replacement characters, so re-check the decoded size.
function trimToBytes(text: string, maxBytes: number): string {
  let end = text.length;
  let bytes = Buffer.byteLength(text);
  while (bytes > maxBytes) {
    end = Math.max(0, Math.min(end - 1, Math.floor((end * maxBytes) / bytes)));
    bytes = Buffer.byteLength(text.slice(0, end));
  }
  return end === text.length ? text : text.slice(0, end);
}

function readReply(socket: Duplex, payload: string): Promise<string> {
  return new Promise<string>((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolvePromise(trimToBytes(Buffer.concat(chunks, total).toString("utf8"), MAX_WHOIS_REPLY_BYTES));
    };
    socket.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const room = MAX_WHOIS_REPLY_BYTES - total;
      if (buffer.byteLength > room) {
        chunks.push(buffer.subarray(0, room));
        total += room;
        finish();
        socket.destroy();
        return;
      }
      chunks.push(buffer);
      total += buffer.byteLength;
    });
    socket.on("error", (err: Error) => finish(err));
    socket.on("end", () => finish());
    socket.on("close", () => finish());
    socket.write(payload);
  });
}

export function createWhoisClient(overrides: Partial<WhoisClientDependencies> = {}) {
  const servers = overrides.servers ?? (SERVERS as Record<string, unknown>);
  const resolveHost =
    overrides.resolve ?? ((hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  const connectFn =
    overrides.connect ??
    ((address: string, family: number, port: number) => netConnect({ host: address, port, family }));
  const addressCheck = overrides.isPublicAddress ?? isPublicAddress;

  return async function whoisLookup(
    domain: string,
    timeoutMs: number = 30_000,
  ): Promise<LookupOutcome<WhoisData>> {
    const query = normalizeQuery(domain);
    if (!query) {
      return { ok: false, error: "whois lookup requires a domain name or IP address", retriable: false };
    }
    const initial = pickInitialServer(query, servers);
    if (!initial) {
      return { ok: false, error: "whois lookup failed: no whois server is known for this name", retriable: false };
    }

    const open = new Set<Duplex>();
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        expired = true;
        for (const socket of open) socket.destroy();
        reject(new LookupTimeoutError("whois lookup", timeoutMs));
      }, Math.max(1, timeoutMs));
      timer.unref?.();
    });
    deadline.catch(() => {});

    const queryServer = async (server: ServerSpec): Promise<string> => {
      const literal = isIP(server.host);
      const addresses: Address[] = literal ? [{ address: server.host, family: literal }] : await resolveHost(server.host);
      if (expired) throw new LookupTimeoutError("whois lookup", timeoutMs);
      if (addresses.length === 0 || addresses.some((a) => !addressCheck(a.address, a.family))) {
        throw new WhoisTargetError("whois server resolves to a non-public address");
      }
      let lastError: unknown;
      for (const { address, family } of addresses) {
        if (expired) throw new LookupTimeoutError("whois lookup", timeoutMs);
        const socket = connectFn(address, family, WHOIS_PORT);
        open.add(socket);
        try {
          return await readReply(socket, server.query.replace("$addr", query));
        } catch (err) {
          // Try the next address that already passed the public-address check.
          lastError = err;
        } finally {
          socket.destroy();
          open.delete(socket);
        }
      }
      throw lastError;
    };

    const run = async (): Promise<string> => {
      const first = await queryServer(initial);
      // At most one referral hop is followed.
      const referral = parseReferral(first, initial);
      if (!referral) return first;
      try {
        return await queryServer(referral);
      } catch (err) {
        if (expired) throw err;
        // The registry reply is still useful when the referral hop is refused or fails.
        return first;
      }
    };

    try {
      const text = await Promise.race([run(), deadline]);
      return {
        ok: true,
        data: {
          domain,
          raw: text,
          registrar: extract(/^\s*Registrar:\s*(.+)$/im, text),
          nameservers: extractAll(/^\s*Name Server:\s*(.+)$/gim, text).map((s) => s.toUpperCase()),
          creationDate: extract(/^\s*Creation Date:\s*(.+)$/im, text),
          updatedDate: extract(/^\s*Updated Date:\s*(.+)$/im, text),
          registryExpiryDate: extract(/^\s*Registry Expiry Date:\s*(.+)$/im, text),
        },
      };
    } catch (err) {
      if (err instanceof LookupTimeoutError) {
        return { ok: false, error: err.message, retriable: true, retryAfterMs: timeoutMs };
      }
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `whois lookup failed: ${message}`, retriable: !(err instanceof WhoisTargetError) };
    } finally {
      if (timer) clearTimeout(timer);
      for (const socket of open) socket.destroy();
    }
  };
}

export const whoisLookup = createWhoisClient();
