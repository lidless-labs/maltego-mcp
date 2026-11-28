import { request } from "undici";
import type { LookupOutcome } from "../types.js";

export interface CrtshCert {
  id: number;
  commonName: string;
  issuer: string;
  sans: string[];
  notBefore: string;
  notAfter: string;
  serialNumber: string;
  entryTimestamp: string;
}

export interface CrtshData {
  domain: string;
  certs: CrtshCert[];
  total: number;
  truncated: boolean;
}

export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 1000;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

export async function crtshLookup(
  domain: string,
  timeoutMs: number = 30_000,
  requestedLimit?: number,
): Promise<LookupOutcome<CrtshData>> {
  const url = `https://crt.sh/?q=${encodeURIComponent(domain)}&output=json`;
  let res;
  try {
    res = await request(url, { method: "GET", headersTimeout: timeoutMs, bodyTimeout: timeoutMs });
  } catch (err) {
    return {
      ok: false,
      error: `crt.sh request failed: ${(err as Error).message}`,
      retriable: true
    };
  }

  const destroyBody = (): void => {
    // Undici emits AbortError when an unread body is destroyed.
    res.body.once("error", () => {});
    res.body.destroy();
  };

  if (res.statusCode === 429) {
    destroyBody();
    const ra = res.headers["retry-after"];
    const seconds = typeof ra === "string" ? parseInt(ra, 10) : NaN;
    return {
      ok: false,
      error: "crt.sh rate limited",
      retriable: true,
      retryAfterMs: Number.isFinite(seconds) ? seconds * 1000 : timeoutMs
    };
  }
  if (res.statusCode < 200 || res.statusCode >= 300) {
    destroyBody();
    return {
      ok: false,
      error: `crt.sh returned ${res.statusCode}`,
      retriable: res.statusCode >= 500
    };
  }

  const contentLength = Number(res.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_BYTES) {
    destroyBody();
    return { ok: false, error: "crt.sh response exceeded size limit", retriable: true };
  }

  const chunks: Buffer[] = [];
  let responseBytes = 0;
  let responseText: string;
  try {
    for await (const chunk of res.body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      responseBytes += buffer.byteLength;
      if (responseBytes > MAX_RESPONSE_BYTES) {
        destroyBody();
        return { ok: false, error: "crt.sh response exceeded size limit", retriable: true };
      }
      chunks.push(buffer);
    }
    responseText = Buffer.concat(chunks, responseBytes).toString("utf8");
  } catch (err) {
    destroyBody();
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `crt.sh request failed: ${message}`, retriable: true };
  }

  let rows: unknown;
  try {
    rows = JSON.parse(responseText) as unknown;
  } catch {
    return { ok: false, error: "crt.sh returned invalid JSON", retriable: true };
  }
  if (!Array.isArray(rows)) {
    return { ok: false, error: "crt.sh returned an invalid response", retriable: true };
  }

  const certRows = (rows as unknown[]).filter((row): row is {
    id: number;
    common_name?: string | null;
    issuer_name?: string | null;
    name_value: string;
    not_before?: string | null;
    not_after?: string | null;
    serial_number?: string | null;
    entry_timestamp: string;
  } => {
    if (row === null || typeof row !== "object") return false;
    const cert = row as Record<string, unknown>;
    return typeof cert.id === "number" && Number.isFinite(cert.id) &&
      typeof cert.entry_timestamp === "string" && Number.isFinite(Date.parse(cert.entry_timestamp)) &&
      typeof cert.name_value === "string";
  });

  const sortedRows = [...certRows].sort((a, b) => Date.parse(b.entry_timestamp) - Date.parse(a.entry_timestamp));
  const seenIds = new Set<number>();
  const uniqueRows = sortedRows.filter((row) => {
    if (seenIds.has(row.id)) return false;
    seenIds.add(row.id);
    return true;
  });
  const total = uniqueRows.length;
  const requested = typeof requestedLimit !== "number" || Number.isNaN(requestedLimit)
    ? DEFAULT_LIMIT
    : Math.floor(requestedLimit);
  const limit = Math.max(1, Math.min(MAX_LIMIT, requested));
  const selectedRows = uniqueRows.slice(0, limit);

  return {
    ok: true,
    data: {
      domain,
      certs: selectedRows.map((r) => ({
        id: r.id,
        commonName: typeof r.common_name === "string" ? r.common_name : "",
        issuer: typeof r.issuer_name === "string" ? r.issuer_name : "",
        sans: r.name_value.split("\n").filter((s) => s.length > 0),
        notBefore: typeof r.not_before === "string" ? r.not_before : "",
        notAfter: typeof r.not_after === "string" ? r.not_after : "",
        serialNumber: typeof r.serial_number === "string" ? r.serial_number : "",
        entryTimestamp: r.entry_timestamp
      })),
      total,
      truncated: total > selectedRows.length,
    }
  };
}
