import { Type } from "@sinclair/typebox";
import type { GraphRegistry } from "../server/registry.js";
import { jsonToolResult } from "./_shared.js";

export const mcpInputShape = {};

export function createListGraphsTool({ registry }: { registry: GraphRegistry }) {
  return {
    name: "maltego_list_graphs",
    label: "maltego: list graphs",
    description: "List open graph handles with their names, entity counts, and link counts.",
    parameters: Type.Object({}, { additionalProperties: false }),
    execute: async (_id: string, _raw: Record<string, unknown>) => {
      return jsonToolResult(registry.allIds().map((graphId) => {
        const graph = registry.getOrThrow(graphId);
        return { graphId, name: graph.name, entityCount: graph.entityCount(), linkCount: graph.linkCount() };
      }));
    },
  };
}
