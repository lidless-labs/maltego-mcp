import { describe, it, expect, vi } from "vitest";

// The OpenClaw runtime supplies the SDK at plugin load time.
vi.mock("openclaw/plugin-sdk/plugin-entry", () => ({
  definePluginEntry: <T>(x: T) => x,
}));

import pluginEntry from "../../index.js";
import manifest from "../../openclaw.plugin.json" with { type: "json" };
import type { AnyAgentTool, PluginEntryApi } from "openclaw/plugin-sdk/plugin-entry";

function register(registrationMode: PluginEntryApi["registrationMode"] = "full") {
  const tools: AnyAgentTool[] = [];
  pluginEntry.register({
    registrationMode,
    pluginConfig: {},
    registerTool(tool) { tools.push(tool); },
  });
  return tools;
}

describe("OpenClaw plugin entry", () => {
  it("declares the expected id and name", () => {
    expect(pluginEntry.id).toBe("maltego");
    expect(pluginEntry.name).toBe("Maltego");
  });

  it("registers and declares only the 14 established tools", () => {
    const expected = [
      "maltego_add_entity",
      "maltego_add_link",
      "maltego_asn",
      "maltego_build_ioc_graph",
      "maltego_create_graph",
      "maltego_crtsh",
      "maltego_dns",
      "maltego_expand_domain",
      "maltego_expand_hash",
      "maltego_expand_ip",
      "maltego_load_graph",
      "maltego_rdap",
      "maltego_save_graph",
      "maltego_whois",
    ];
    expect(register().map((tool) => tool.name).sort()).toEqual(expected);
    expect([...manifest.contracts.tools].sort()).toEqual(expected);
  });

  it("registers zero tools in discovery mode", () => {
    expect(register("discovery")).toEqual([]);
  });

  it("shares graph handles between existing authoring tools", async () => {
    const tools = new Map(register().map((tool) => [tool.name, tool]));
    const created = await tools.get("maltego_create_graph")!.execute("create", { name: "Example graph" });
    const { graphId } = created.details as { graphId: string };
    const entity = await tools.get("maltego_add_entity")!.execute("add", {
      graphId, type: "Phrase", value: "example note",
    });
    expect(entity.details).toMatchObject({ entityId: "e-1", type: "maltego.Phrase", value: "example note" });
  });
});
