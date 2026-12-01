import { describe, it, expect, vi } from "vitest";

// The OpenClaw runtime supplies the SDK at plugin load time.
vi.mock("openclaw/plugin-sdk/plugin-entry", () => ({
  definePluginEntry: <T>(x: T) => x,
}));

import pluginEntry from "../../index.js";
import manifest from "../../openclaw.plugin.json" with { type: "json" };
import type { OpenClawPluginToolContext, PluginEntryApi } from "openclaw/plugin-sdk/plugin-entry";

function register(registrationMode: PluginEntryApi["registrationMode"] = "full") {
  const registrations: Parameters<PluginEntryApi["registerTool"]>[] = [];
  pluginEntry.register({
    registrationMode,
    pluginConfig: {},
    registerTool: (...args) => { registrations.push(args); },
  });
  return {
    names: registrations.flatMap(([tool, options]) =>
      typeof tool === "function" ? options?.names ?? [] : [tool.name]),
    resolve(context: OpenClawPluginToolContext) {
      const tools = registrations.flatMap(([tool]) =>
        (typeof tool === "function" ? tool(context) : tool) ?? []);
      return new Map(tools.map((tool) => [tool.name, tool]));
    },
  };
}

describe("OpenClaw plugin entry", () => {
  it("declares the expected id and name", () => {
    expect(pluginEntry.id).toBe("maltego");
    expect(pluginEntry.name).toBe("Maltego");
  });

  it("declares and resolves the 16 tools in the manifest", () => {
    const registration = register();
    const expected = [...manifest.contracts.tools].sort();
    expect(expected).toHaveLength(16);
    expect(registration.names.sort()).toEqual(expected);
    expect([...registration.resolve({ sessionId: "session-a" }).keys()].sort()).toEqual(expected);
  });

  it("registers zero tools in discovery mode", () => {
    expect(register("discovery").names).toEqual([]);
  });

  it("keeps only lookup tools available without a session identity", () => {
    const registration = register();
    const lookups = ["maltego_asn", "maltego_crtsh", "maltego_dns", "maltego_rdap", "maltego_whois"];

    expect([...registration.resolve({ sessionKey: "shared-route" }).keys()].sort()).toEqual(lookups);
    expect([...registration.resolve({ sessionId: " ", sessionKey: "shared-route" }).keys()].sort())
      .toEqual(lookups);
  });

  it("keeps a graph fixture scoped to its host session across tool resolutions", async () => {
    const registration = register();
    const route = { sessionKey: "shared-route" };
    expect(registration.resolve(route).has("maltego_create_graph")).toBe(false);

    const sessionA = { ...route, sessionId: "session-a" };
    const fixture = await registration.resolve(sessionA).get("maltego_create_graph")!
      .execute("create", { name: "Example graph" });
    const { graphId } = fixture.details as { graphId: string };
    expect(graphId).toEqual(expect.any(String));

    const toolsA = registration.resolve({ ...sessionA });
    const graph = await toolsA.get("maltego_get_graph")!.execute("read", { graphId });
    expect(graph.details).toMatchObject({ graphId, name: "Example graph" });
    const graphsA = await toolsA.get("maltego_list_graphs")!.execute("list", {});
    expect(graphsA.details).toEqual([{ graphId, name: "Example graph", entityCount: 0, linkCount: 0 }]);

    const toolsB = registration.resolve({ ...route, sessionId: "session-b" });
    const graphsB = await toolsB.get("maltego_list_graphs")!.execute("list", {});
    expect(graphsB.details).toEqual([]);
    await expect(toolsB.get("maltego_get_graph")!.execute("read", { graphId }))
      .rejects.toThrow("unknown graphId");
  });
});
