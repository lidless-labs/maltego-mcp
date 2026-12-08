import { Type, type Static } from "@sinclair/typebox";
import { z } from "zod";
import type { GraphRegistry } from "../server/registry.js";
import type { MaltegoConfig } from "../config.js";
import { ToolValidationError } from "../server/errors.js";
import { assertInputMatches, jsonToolResult } from "./_shared.js";
import { MAX_NAME_LENGTH } from "./_limits.js";

const Schema = Type.Object(
  { name: Type.String({ maxLength: MAX_NAME_LENGTH, description: "Display name for the graph." }) },
  { additionalProperties: false },
);
type Input = Static<typeof Schema>;

export const mcpInputShape = {
  name: z.string().max(MAX_NAME_LENGTH).describe("Display name for the graph."),
};

export interface ToolDeps {
  registry: GraphRegistry;
  config: MaltegoConfig;
}

export function createCreateGraphTool(deps: ToolDeps) {
  return {
    name: "maltego_create_graph",
    label: "maltego: create graph",
    description:
      "Create a new empty Maltego graph in memory. Returns graphId for use with maltego_add_entity / maltego_add_link / maltego_save_graph.",
    parameters: Schema,
    execute: async (_id: string, raw: Record<string, unknown>) => {
      assertInputMatches(Schema, raw);
      const input = raw as Input;
      if (!input.name) throw new ToolValidationError("name is required");
      const g = deps.registry.create(input.name);
      return jsonToolResult({ graphId: g.id, name: g.name });
    },
  };
}
