import type { Graph } from "../graph/graph.js";
import { writeMtgxFile, GraphPublicationError } from "../graph/writer.js";
import { ToolFileSystemError } from "../server/errors.js";

export async function saveGraphFile(graph: Graph, path: string, overwrite: boolean): Promise<void> {
  try { await writeMtgxFile(graph, path, { overwrite }); }
  catch (err) {
    const cause = err as NodeJS.ErrnoException;
    throw new ToolFileSystemError(
      `failed to write .mtgx: ${cause.code === "EEXIST" ? "file already exists, refusing to overwrite (pass overwrite=true)" : cause.message}`,
      path,
      cause,
      err instanceof GraphPublicationError ? err.publication_state : undefined,
    );
  }
}

export function jsonToolResult<T>(details: T): {
  content: Array<{ type: "text"; text: string }>;
  details: T;
} {
  return {
    content: [{ type: "text", text: JSON.stringify(details, null, 2) }],
    details,
  };
}

/** Render public registration responses as bounded, untrusted data, including keys. */
export function externalDataToolResult(
  details: object,
  source = "public WHOIS",
  limits: { chars?: number; nodes?: number; items?: number } = {},
) {
  const budget = { chars: limits.chars ?? 4096, nodes: limits.nodes ?? 128 };
  const maxItems = limits.items ?? 64;
  let truncated = false;
  function text(value: string, maximum = 4096): string {
    const length = Math.min(value.length, maximum, budget.chars);
    if (length < value.length) truncated = true;
    budget.chars -= length;
    return value.slice(0, length);
  }
  function bound(value: unknown, depth = 0): unknown {
    if (--budget.nodes < 0 || depth > 8) { truncated = true; return "[truncated]"; }
    if (typeof value === "string") return text(value);
    if (Array.isArray(value)) {
      const result: unknown[] = [];
      for (const item of value) {
        if (result.length >= maxItems || budget.nodes <= 0 || budget.chars <= 0) { truncated = true; break; }
        result.push(bound(item, depth + 1));
      }
      return result;
    }
    if (value && typeof value === "object") {
      const entries: [string, unknown][] = [];
      for (const [key, item] of Object.entries(value)) {
        if (entries.length >= 32 || budget.nodes <= 0 || budget.chars <= 0) { truncated = true; break; }
        entries.push([text(key, 128), bound(item, depth + 1)]);
      }
      return Object.fromEntries(entries);
    }
    return value;
  }
  const provenance = { source, trust: "untrusted", usage: "data-only" } as const;
  const bounded = { ...bound(details) as Record<string, unknown>, truncated, provenance };
  // Escape the serialized JSON, rather than values alone, so keys cannot close
  // the marker. JSON escapes preserve the text for clients that parse the JSON.
  const json = JSON.stringify(bounded, null, 2).replace(/[<>&]/g, character =>
    `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return {
    content: [{ type: "text" as const, text: `<external_data source="${source.toLowerCase().replace(/[^a-z0-9-]/g, "-")}" trust="untrusted" usage="data-only">\n${json}\n</external_data>` }],
    details: bounded,
  };
}
