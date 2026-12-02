import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { ZodRawShape } from "zod";
import {
  annotationsFromTiers, assertNoDrift, boundResult, DEFAULT_MAX_OUTPUT_BYTES, type BoundableResult, type ToolTier,
} from "@lidless-labs/effect-operator-kit";

import { resolveConfig, type MaltegoConfig } from "../config.js";
import { GraphRegistry } from "./registry.js";
import { ALL_TOOL_FACTORIES, MCP_INPUT_SHAPES } from "../tools/index.js";
import { createGetGraphTool } from "../tools/get-graph.js";
import { createListGraphsTool } from "../tools/list-graphs.js";
import { toToolResponse } from "./errors.js";

import pkg from "../../package.json" with { type: "json" };

const TOOL_TIERS = {
  maltego_create_graph: "additive",
  maltego_add_entity: "additive",
  maltego_add_link: "additive",
  maltego_save_graph: "destructive",
  maltego_load_graph: "additive", // Imports a file into a new graph handle.
  maltego_whois: "read",
  maltego_rdap: "read",
  maltego_dns: "read",
  maltego_asn: "read",
  maltego_crtsh: "read",
  // All expand tools and build_ioc_graph can overwrite a file on request.
  maltego_expand_ip: "destructive",
  maltego_expand_domain: "destructive",
  maltego_expand_hash: "destructive",
  maltego_build_ioc_graph: "destructive",
} as const satisfies Record<string, ToolTier>;

const STDIO_TOOL_TIERS = {
  ...TOOL_TIERS,
  maltego_list_graphs: "read",
  maltego_get_graph: "read",
} as const satisfies Record<string, ToolTier>;

const EXTERNAL = { openWorld: true };
const TOOL_OPTIONS = {
  maltego_whois: EXTERNAL,
  maltego_rdap: EXTERNAL,
  maltego_dns: EXTERNAL,
  maltego_asn: EXTERNAL,
  maltego_crtsh: EXTERNAL,
  maltego_expand_ip: EXTERNAL,
  maltego_expand_domain: EXTERNAL,
};

class MaltegoMcpServer extends McpServer {
  override async connect(transport: Transport): Promise<void> {
    const send = transport.send.bind(transport);
    transport.send = (message, options) => {
      if ("result" in message) {
        const { result } = message;
        if (Array.isArray(result.tools)) {
          // Anthropic rejects the SDK's draft-07 $schema in tools/list.
          for (const tool of result.tools as Tool[]) {
            delete tool.inputSchema.$schema;
            if (tool.outputSchema) delete tool.outputSchema.$schema;
          }
        }
        // Maltego tools return text blocks. Bound the response here so SDK-generated
        // tool errors, which bypass execute(), also fit the serialized byte limit.
        if (Array.isArray(result.content) && result.content.every(
          (block) => block?.type === "text" && typeof block.text === "string",
        )) {
          return send({ ...message, result: boundResult(result as typeof result & BoundableResult) }, options);
        }
      }
      return send(message, options);
    };
    await super.connect(transport);
  }
}

/** Create a server and graph registry for one stdio connection or HTTP session. */
export function createMcpServer(config: MaltegoConfig, transport: "stdio" | "http"): McpServer {
  const deps = { registry: new GraphRegistry(), config };
  const server = new MaltegoMcpServer({ name: pkg.name, version: pkg.version });
  const factories = transport === "stdio"
    ? [...ALL_TOOL_FACTORIES, createListGraphsTool, createGetGraphTool]
    : ALL_TOOL_FACTORIES;
  const tools = factories.map((factory) => factory(deps));
  const tiers = transport === "stdio" ? STDIO_TOOL_TIERS : TOOL_TIERS;
  assertNoDrift(tools.map((tool) => tool.name), tiers);
  const annotations = annotationsFromTiers(tiers, TOOL_OPTIONS);

  for (const tool of tools) {
    const shape = MCP_INPUT_SHAPES[tool.name];
    if (!shape) {
      throw new Error(`maltego-mcp: missing MCP input shape for ${tool.name}`);
    }
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: shape as ZodRawShape,
      annotations: annotations[tool.name],
    }, async (args): Promise<CallToolResult> => {
      try {
        const { content, details } = await tool.execute("mcp", args);
        const result = { content };
        // Keep the ID usable for add_link even when the echoed entity exceeds the cap.
        if (
          tool.name === "maltego_add_entity" &&
          details && typeof details === "object" && "entityId" in details &&
          Buffer.byteLength(JSON.stringify(result), "utf8") > DEFAULT_MAX_OUTPUT_BYTES
        ) {
          return {
            content: [{ type: "text", text: JSON.stringify({ entityId: details.entityId, truncated: true }) }],
            structuredContent: { truncated: true, maxBytes: DEFAULT_MAX_OUTPUT_BYTES },
          };
        }
        return result;
      } catch (err) {
        return toToolResponse(err);
      }
    });
  }
  return server;
}

/** Start the selected standalone transport. Importing this module starts neither. */
export async function serve(): Promise<void> {
  const config = resolveConfig({ env: process.env });
  const transport = process.env.MALTEGO_MCP_TRANSPORT ?? "stdio";
  if (transport === "http") {
    const { runStreamableHttpServer } = await import("@lidless-labs/effect-operator-kit/streamable-http");
    await runStreamableHttpServer({
      createServer: () => createMcpServer(config, "http"),
      name: pkg.name,
      host: "127.0.0.1",
      envPrefix: "MALTEGO_MCP_HTTP",
      env: {
        MALTEGO_MCP_HTTP_PORT: process.env.MALTEGO_MCP_HTTP_PORT,
        MALTEGO_MCP_HTTP_TOKEN: process.env.MALTEGO_MCP_HTTP_TOKEN,
      },
      requestProfile: "strict",
    });
    return;
  }
  if (transport !== "stdio") {
    throw new Error("MALTEGO_MCP_TRANSPORT must be stdio or http");
  }
  await createMcpServer(config, "stdio").connect(new StdioServerTransport());
  console.error(`maltego-mcp ${pkg.version} ready (output dir: ${config.outputDir})`);
}
