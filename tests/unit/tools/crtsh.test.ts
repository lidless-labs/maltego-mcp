import { describe, it, expect, vi } from "vitest";
import { GraphRegistry } from "../../../src/server/registry.js";
import { resolveConfig } from "../../../src/config.js";

vi.mock("../../../src/lookups/crtsh.js", () => ({
  DEFAULT_LIMIT: 200,
  MAX_LIMIT: 1000,
  crtshLookup: vi.fn().mockResolvedValue({
    ok: true,
    data: { domain: "example.com", certs: [{ id: 1, commonName: "example.com", issuer: "X", sans: [], notBefore: "", notAfter: "", serialNumber: "", entryTimestamp: "" }], total: 1, truncated: false },
  }),
}));

import { createCrtshTool, mcpInputShape } from "../../../src/tools/crtsh.js";
import { DEFAULT_LIMIT } from "../../../src/lookups/crtsh.js";
import { crtshLookup } from "../../../src/lookups/crtsh.js";

describe("crtsh tool", () => {
  it("delegates and forwards configured timeout", async () => {
    const tool = createCrtshTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { lookupTimeoutMs: 7777 } }),
    });
    await tool.execute("t", { domain: "example.com" });
    expect(crtshLookup).toHaveBeenCalledWith("example.com", 7777, DEFAULT_LIMIT);
  });

  it("forwards a requested limit", async () => {
    const tool = createCrtshTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { lookupTimeoutMs: 7777 } }),
    });
    await tool.execute("t", { domain: "example.com", limit: 25 });
    expect(crtshLookup).toHaveBeenCalledWith("example.com", 7777, 25);
  });

  it("exposes the optional bounded limit in its schema", () => {
    expect(mcpInputShape.limit.safeParse(1000).success).toBe(true);
    expect(mcpInputShape.limit.safeParse(1001).success).toBe(false);
    expect(mcpInputShape.limit.safeParse(0).success).toBe(false);
    expect(mcpInputShape.limit.parse(undefined)).toBe(DEFAULT_LIMIT);
    const tool = createCrtshTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { lookupTimeoutMs: 7777 } }),
    });
    expect(tool.parameters.properties.limit.default).toBe(DEFAULT_LIMIT);
  });
});
