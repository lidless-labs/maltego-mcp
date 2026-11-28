import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Agent, request, type Dispatcher } from "undici";
import pkg from "../../package.json" with { type: "json" };

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

type Address = { address: string; family: number };
type ResolveAll = (hostname: string, options: { all: true; verbatim: true }) => Promise<Address[]>;
type CreateDispatcher = (address: string, family: number) => Dispatcher;
type AddressCheck = (address: string, family: number) => boolean;

export class RdapTransportError extends Error {
  constructor(message: string, readonly retriable: boolean) {
    super(message);
    this.name = "RdapTransportError";
  }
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

function isInNetwork(address: string, network: string, prefixLength: number, family: 4 | 6): boolean {
  const bits = family === 4 ? 32 : 128;
  if (prefixLength < 0 || prefixLength > bits) return false;
  const toBigInt = family === 4 ? ipv4ToBigInt : ipv6ToBigInt;
  const shift = BigInt(bits - prefixLength);
  return toBigInt(address) >> shift === toBigInt(network) >> shift;
}

export function isPublicAddress(address: string, family: number): boolean {
  if (isIP(address) !== family) return false;
  if (family === 4) {
    const nonPublicRanges: Array<[string, number]> = [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.0.0.0", 24],
      ["192.0.2.0", 24],
      ["192.168.0.0", 16],
      ["198.18.0.0", 15],
      ["198.51.100.0", 24],
      ["203.0.113.0", 24],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ];
    return !nonPublicRanges.some(([network, prefix]) => isInNetwork(address, network, prefix, 4));
  }
  if (family === 6) {
    if (!isInNetwork(address, "2000::", 3, 6)) return false;
    if (isInNetwork(address, "2001::", 23, 6) || isInNetwork(address, "2001:db8::", 32, 6)) return false;
    if (isInNetwork(address, "2002::", 16, 6) || isInNetwork(address, "::ffff:0:0", 96, 6)) return false;
    if (isInNetwork(address, "3fff::", 20, 6)) return false;
    return true;
  }
  return false;
}

export function createPinnedLookup(address: string, family: number) {
  return (
    _hostname: string,
    options: { all?: boolean },
    callback: (error: NodeJS.ErrnoException | null, address: string | Address[], family?: number) => void,
  ): void => {
    if (options.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

function createPinnedDispatcher(address: string, family: number): Dispatcher {
  return new Agent({ connect: { lookup: createPinnedLookup(address, family) as never } });
}

async function defaultResolveAll(hostname: string, options: { all: true; verbatim: true }): Promise<Address[]> {
  return await dnsLookup(hostname, options);
}

function targetHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function isJsonContentType(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") return false;
  const mediaType = value.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/json" || mediaType === "application/rdap+json" || /^application\/[a-z0-9.+-]+\+json$/.test(mediaType);
}

async function resolveTarget(
  url: URL,
  lookup: ResolveAll,
  checkAddress: AddressCheck,
  raceDeadline: <T>(operation: Promise<T>) => Promise<T>,
): Promise<Address> {
  if (url.protocol !== "https:") throw new RdapTransportError("RDAP targets and redirects must use HTTPS", false);
  if (url.username || url.password) throw new RdapTransportError("RDAP target URL must not include credentials", false);
  if (url.port !== "") throw new RdapTransportError("RDAP targets and redirects must use the default HTTPS port", false);
  const hostname = targetHostname(url);
  const family = isIP(hostname);
  let addresses: Address[];
  if (family) {
    addresses = [{ address: hostname, family }];
  } else {
    try {
      addresses = await raceDeadline(lookup(hostname, { all: true, verbatim: true }));
    } catch (err) {
      if (err instanceof RdapTransportError) throw err;
      const message = err instanceof Error ? err.message : String(err);
      throw new RdapTransportError(`RDAP target DNS lookup failed: ${message}`, true);
    }
  }
  if (addresses.length === 0 || addresses.some(({ address, family: resolvedFamily }) => !checkAddress(address, resolvedFamily))) {
    throw new RdapTransportError("RDAP target resolves to a non-public address", false);
  }
  return addresses[0];
}

async function readBoundedBody(body: NodeJS.ReadableStream & AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  let responseBytes = 0;
  for await (const chunk of body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string | Uint8Array);
    responseBytes += buffer.byteLength;
    if (responseBytes > MAX_RESPONSE_BYTES) throw new RdapTransportError("RDAP response exceeded size limit", true);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, responseBytes).toString("utf8");
}

type TransportRequest = typeof request;
type TransportDependencies = {
  lookup: ResolveAll;
  request: TransportRequest;
  createDispatcher: CreateDispatcher;
  isPublicAddress: AddressCheck;
};

export function createRdapJsonRequester(overrides: Partial<TransportDependencies> = {}) {
  const lookup = overrides.lookup ?? defaultResolveAll;
  const requestFn = overrides.request ?? request;
  const dispatcherFactory = overrides.createDispatcher ?? createPinnedDispatcher;
  const addressCheck = overrides.isPublicAddress ?? isPublicAddress;

  return async function requestRdapJson(url: string, timeoutMs: number): Promise<unknown> {
    const startedAt = Date.now();
    const controller = new AbortController();
    let timedOut = false;
    let rejectDeadline!: (error: RdapTransportError) => void;
    const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectDeadline(new RdapTransportError(`RDAP request timed out after ${timeoutMs}ms`, true));
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    const raceDeadline = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, deadline]);
    let current: URL;
    try {
      current = new URL(url);
    } catch {
      clearTimeout(timer);
      throw new RdapTransportError("RDAP returned an invalid URL", false);
    }

    try {
      for (let redirects = 0; ; redirects += 1) {
        const target = await resolveTarget(current, lookup, addressCheck, raceDeadline);
        const dispatcher = dispatcherFactory(target.address, target.family);
        let response;
        try {
          const remainingMs = Math.max(1, timeoutMs - (Date.now() - startedAt));
          response = await raceDeadline(requestFn(current, {
            method: "GET",
            headers: {
              accept: "application/rdap+json, application/json",
              "user-agent": `maltego-mcp/${pkg.version}`,
            },
            headersTimeout: remainingMs,
            bodyTimeout: remainingMs,
            signal: controller.signal,
            dispatcher,
          }));
        } catch (err) {
          await dispatcher.close().catch(() => {});
          if (timedOut) throw new RdapTransportError(`RDAP request timed out after ${timeoutMs}ms`, true);
          const message = err instanceof Error ? err.message : String(err);
          throw new RdapTransportError(`RDAP request failed: ${message}`, true);
        }

        if (response.statusCode >= 300 && response.statusCode < 400) {
          const location = response.headers.location;
          destroyBody(response.body);
          await dispatcher.close().catch(() => {});
          if (redirects >= MAX_REDIRECTS) throw new RdapTransportError("RDAP redirect limit exceeded", false);
          if (typeof location !== "string") throw new RdapTransportError("RDAP redirect had no location", false);
          try {
            current = new URL(location, current);
          } catch {
            throw new RdapTransportError("RDAP redirect had an invalid location", false);
          }
          continue;
        }

        if (response.statusCode < 200 || response.statusCode >= 300) {
          destroyBody(response.body);
          await dispatcher.close().catch(() => {});
          throw new RdapTransportError(`RDAP returned ${response.statusCode}`, response.statusCode === 429 || response.statusCode >= 500);
        }

        if (!isJsonContentType(response.headers["content-type"])) {
          destroyBody(response.body);
          await dispatcher.close().catch(() => {});
          throw new RdapTransportError("RDAP returned an unexpected content type", true);
        }

        const contentLength = Number(response.headers["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
          destroyBody(response.body);
          await dispatcher.close().catch(() => {});
          throw new RdapTransportError("RDAP response exceeded size limit", true);
        }

        let text: string;
        try {
          text = await raceDeadline(readBoundedBody(response.body));
          await dispatcher.close().catch(() => {});
        } catch (err) {
          destroyBody(response.body);
          await dispatcher.close().catch(() => {});
          if (err instanceof RdapTransportError) throw err;
          if (timedOut) throw new RdapTransportError(`RDAP request timed out after ${timeoutMs}ms`, true);
          const message = err instanceof Error ? err.message : String(err);
          throw new RdapTransportError(`RDAP request failed: ${message}`, true);
        }
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new RdapTransportError("RDAP returned invalid JSON", true);
        }
      }
    } catch (err) {
      if (err instanceof RdapTransportError) throw err;
      if (timedOut) throw new RdapTransportError(`RDAP request timed out after ${timeoutMs}ms`, true);
      const message = err instanceof Error ? err.message : String(err);
      throw new RdapTransportError(`RDAP request failed: ${message}`, true);
    } finally {
      clearTimeout(timer);
    }
  };
}

export const requestRdapJson = createRdapJsonRequester();

function destroyBody(body: NodeJS.ReadableStream & { destroy: () => void }): void {
  // Undici emits AbortError when an unread body is destroyed.
  body.once("error", () => {});
  body.destroy();
}
