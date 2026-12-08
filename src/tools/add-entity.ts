import { Type, type Static } from "@sinclair/typebox";
import { z } from "zod";
import type { GraphRegistry } from "../server/registry.js";
import type { MaltegoConfig } from "../config.js";
import { assertInputMatches, jsonToolResult } from "./_shared.js";
import { MAX_ID_LENGTH, MAX_TYPE_LENGTH, MAX_VALUE_LENGTH, typeboxProperties, zodProperties } from "./_limits.js";

const Schema = Type.Object(
  {
    graphId: Type.String({ maxLength: MAX_ID_LENGTH }),
    type: Type.String({
      maxLength: MAX_TYPE_LENGTH,
      description:
        "Entity type, e.g. Domain, IPv4Address, Hash, Phrase. Auto-prefixes with maltego. if needed.",
    }),
    value: Type.String({ maxLength: MAX_VALUE_LENGTH }),
    properties: Type.Optional(typeboxProperties()),
  },
  { additionalProperties: false }
);
type Input = Static<typeof Schema>;

export const mcpInputShape = {
  graphId: z.string().max(MAX_ID_LENGTH),
  type: z
    .string()
    .max(MAX_TYPE_LENGTH)
    .describe(
      "Entity type, e.g. Domain, IPv4Address, Hash, Phrase. Auto-prefixes with maltego. if needed."
    ),
  value: z.string().max(MAX_VALUE_LENGTH),
  properties: zodProperties().optional(),
};

export interface ToolDeps {
  registry: GraphRegistry;
  config: MaltegoConfig;
}

export function createAddEntityTool(deps: ToolDeps) {
  return {
    name: "maltego_add_entity",
    label: "maltego: add entity",
    description:
      "Add an entity (node) to a graph. Returns entityId for use with maltego_add_link.",
    parameters: Schema,
    execute: async (_id: string, raw: Record<string, unknown>) => {
      assertInputMatches(Schema, raw);
      const input = raw as Input;
      const g = deps.registry.getOrThrow(input.graphId);
      const e = g.addEntity({
        type: input.type,
        value: input.value,
        properties: input.properties ?? {},
      });
      return jsonToolResult({
        entityId: e.id,
        type: e.type,
        value: e.value,
      });
    },
  };
}
