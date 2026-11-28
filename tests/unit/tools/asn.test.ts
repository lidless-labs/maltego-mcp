import { describe, it, expect, vi } from "vitest";
import { GraphRegistry } from "../../../src/server/registry.js";
import { resolveConfig } from "../../../src/config.js";

vi.mock("../../../src/lookups/asn.js", () => ({
  asnLookup: vi.fn().mockResolvedValue({
    ok: true,
    data: { ip: "192.0.2.1", asn: 64496, prefix: "192.0.2.0/24", country: "ZZ", registry: "TEST", allocated: "2020-01-01", organization: "Test" },
  }),
}));

import { createAsnTool } from "../../../src/tools/asn.js";
import { asnLookup } from "../../../src/lookups/asn.js";

describe("asn tool", () => {
  it("delegates to asnLookup", async () => {
    const config = resolveConfig({ pluginConfig: { lookupTimeoutMs: 7777 } });
    const tool = createAsnTool({ registry: new GraphRegistry(), config });
    const res = await tool.execute("t", { ip: "192.0.2.1" });
    expect(vi.mocked(asnLookup)).toHaveBeenCalledWith("192.0.2.1", 7777);
    expect(res.details.ok).toBe(true);
    if (res.details.ok) {
      expect(res.details.data.asn).toBe(64496);
    }
  });
});
