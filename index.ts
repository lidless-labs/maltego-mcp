import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { resolveConfig } from "./src/config.js";
import { GraphRegistry } from "./src/server/registry.js";
import { ALL_TOOL_FACTORIES, LOOKUP_TOOL_FACTORIES, MCP_INPUT_SHAPES } from "./src/tools/index.js";

export default definePluginEntry({
  id: "maltego",
  name: "Maltego",
  description:
    "Author Maltego .mtgx graph files and run primitive OSINT lookups (RDAP / WHOIS / DNS / ASN / crt.sh) from inside OpenClaw. Phase A only; Phase B in-Maltego transforms ship as a separate .mtz import.",
  register(api) {
    if (api.registrationMode !== "full") return;
    const config = resolveConfig({ pluginConfig: api.pluginConfig });
    const registries = new Map<string, GraphRegistry>();
    api.registerTool(({ sessionId }) => {
      if (typeof sessionId !== "string" || !sessionId.trim()) {
        const deps = { config, registry: new GraphRegistry() };
        return LOOKUP_TOOL_FACTORIES.map((factory) => factory(deps));
      }

      // OpenClaw supplies the same session ID across resolutions and replaces it on reset.
      let registry = registries.get(sessionId);
      if (!registry) {
        registry = new GraphRegistry();
        registries.set(sessionId, registry);
      }
      const deps = { config, registry };
      return ALL_TOOL_FACTORIES.map((factory) => factory(deps));
    }, { names: Object.keys(MCP_INPUT_SHAPES), workspaceAccess: "execute" });
  },
});
