import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { readMtgxFile } from "../../../src/graph/reader.js";
import { GraphRegistry } from "../../../src/server/registry.js";
import { resolveConfig } from "../../../src/config.js";

vi.mock("../../../src/lookups/asn.js", () => ({
  asnLookup: vi.fn().mockResolvedValue({
    ok: true,
    data: { ip: "203.0.113.1", asn: 64496, prefix: "203.0.113.0/24", country: "ZZ", registry: "TEST", allocated: "2020-01-01", organization: "TEST" },
  }),
}));

import { createExpandIpTool } from "../../../src/tools/expand-ip.js";
import { asnLookup } from "../../../src/lookups/asn.js";

describe("expand-ip tool", () => {
  let tmp: string;
  beforeEach(async () => { tmp = await mkdtemp(join(tmpdir(), "maltego-mcp-test-")); });
  afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

  it("builds and saves a graph from an IP", async () => {
    const registry = new GraphRegistry();
    const tool = createExpandIpTool({
      registry,
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });
    const res = await tool.execute("t", { ip: "203.0.113.1", outputPath: join(tmp, "ip.mtgx") });
    expect(res.details.entityCount).toBeGreaterThanOrEqual(1);
    expect(res.details.path).toBe(join(tmp, "ip.mtgx"));
    expect(registry.allIds()).toEqual([]);
    expect(res.details).not.toHaveProperty("graphId");
    expect(vi.mocked(asnLookup)).toHaveBeenCalledWith("203.0.113.1", 7777);
  });

  it("uses IPv6Address and omits AS when the ASN lookup fails", async () => {
    vi.mocked(asnLookup).mockResolvedValue({ ok: false, error: "no ASN record", retriable: false });
    const path = join(tmp, "ipv6.mtgx");
    const tool = createExpandIpTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });
    await tool.execute("t", { ip: "2001:db8::1", outputPath: path });
    const graph = await readMtgxFile(path, "loaded");
    expect(graph.allEntities().map(({ type, value }) => ({ type, value }))).toEqual([
      { type: "maltego.IPv6Address", value: "2001:db8::1" },
    ]);
  });
});
