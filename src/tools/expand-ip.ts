import { Type, type Static } from "@sinclair/typebox";
import { isIP } from "node:net";
import { z } from "zod";
import { createDetachedGraph, type GraphRegistry } from "../server/registry.js";
import type { MaltegoConfig } from "../config.js";
import { asnLookup } from "../lookups/asn.js";
import { confineToOutputDir } from "../server/paths.js";
import { jsonToolResult, saveGraphFile } from "./_shared.js";

const Schema = Type.Object(
  {
    ip: Type.String(),
    outputPath: Type.String(),
    overwrite: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
type Input = Static<typeof Schema>;

export const mcpInputShape = {
  ip: z.string(),
  outputPath: z.string(),
  overwrite: z.boolean().optional(),
};

export interface ToolDeps { registry: GraphRegistry; config: MaltegoConfig; }

export function createExpandIpTool(deps: ToolDeps) {
  return {
    name: "maltego_expand_ip",
    label: "maltego: expand IP",
    description: "Build a .mtgx graph around an IP (ASN + netblock).",
    parameters: Schema,
    execute: async (_id: string, raw: Record<string, unknown>) => {
      const input = raw as Input;
      const g = createDetachedGraph(`expand-ip-${input.ip}`);
      const ipType = isIP(input.ip) === 6 ? "IPv6Address" : "IPv4Address";
      const ipE = g.addEntity({ type: ipType, value: input.ip, properties: {} });

      const asn = await asnLookup(input.ip, deps.config.lookupTimeoutMs);
      if (asn.ok) {
        const asE = g.ensureEntity({
          type: "AS",
          value: String(asn.data.asn),
          properties: { organization: asn.data.organization ?? "", country: asn.data.country, registry: asn.data.registry },
        });
        g.addLink({ from: ipE.id, to: asE.id, label: `AS (${asn.data.prefix})`, properties: {} });
        if (asn.data.prefix) {
          const nb = g.ensureEntity({ type: "Netblock", value: asn.data.prefix, properties: {} });
          g.addLink({ from: ipE.id, to: nb.id, label: "within", properties: {} });
        }
      }

      const outPath = confineToOutputDir(input.outputPath, deps.config.outputDir);
      await saveGraphFile(g, outPath, input.overwrite ?? false);
      return jsonToolResult({ path: outPath, entityCount: g.entityCount(), linkCount: g.linkCount() });
    },
  };
}
