import { Type, type Static } from "@sinclair/typebox";
import { z } from "zod";
import type { GraphRegistry } from "../server/registry.js";
import type { MaltegoConfig } from "../config.js";
import { assertInputMatches, jsonToolResult } from "./_shared.js";
import { MAX_ID_LENGTH, MAX_LABEL_LENGTH, typeboxProperties, zodProperties } from "./_limits.js";

const Schema = Type.Object(
  {
    graphId: Type.String({ maxLength: MAX_ID_LENGTH }),
    from: Type.String({ maxLength: MAX_ID_LENGTH, description: "Source entityId." }),
    to: Type.String({ maxLength: MAX_ID_LENGTH, description: "Target entityId." }),
    label: Type.Optional(Type.String({ maxLength: MAX_LABEL_LENGTH })),
    properties: Type.Optional(typeboxProperties()),
  },
  { additionalProperties: false },
);
type Input = Static<typeof Schema>;

export const mcpInputShape = {
  graphId: z.string().max(MAX_ID_LENGTH),
  from: z.string().max(MAX_ID_LENGTH).describe("Source entityId."),
  to: z.string().max(MAX_ID_LENGTH).describe("Target entityId."),
  label: z.string().max(MAX_LABEL_LENGTH).optional(),
  properties: zodProperties().optional(),
};

export interface ToolDeps {
  registry: GraphRegistry;
  config: MaltegoConfig;
}

export function createAddLinkTool(deps: ToolDeps) {
  return {
    name: "maltego_add_link",
    label: "maltego: add link",
    description: "Add a directed link between two entities. Returns linkId.",
    parameters: Schema,
    execute: async (_id: string, raw: Record<string, unknown>) => {
      assertInputMatches(Schema, raw);
      const input = raw as Input;
      const g = deps.registry.getOrThrow(input.graphId);
      const link = g.addLink({
        from: input.from,
        to: input.to,
        label: input.label,
        properties: input.properties ?? {},
      });
      return jsonToolResult({ linkId: link.id, from: link.from, to: link.to });
    },
  };
}
