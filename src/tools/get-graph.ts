import { Type } from "@sinclair/typebox";
import { z } from "zod";
import { normalizeEntityType } from "../graph/entities.js";
import type { GraphRegistry } from "../server/registry.js";
import { jsonToolResult } from "./_shared.js";

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const TYPE_DESCRIPTION = "Filter entities by type, e.g. Domain or maltego.Domain. Links are still paged independently.";

const offset = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER, default: 0 }));
const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, default: DEFAULT_LIMIT }));
const Schema = Type.Object(
  {
    graphId: Type.String(),
    entityOffset: offset,
    entityLimit: limit,
    linkOffset: offset,
    linkLimit: limit,
    type: Type.Optional(Type.String({ description: TYPE_DESCRIPTION })),
  },
  { additionalProperties: false },
);

const mcpOffset = z.number().int().nonnegative().optional().default(0);
const mcpLimit = z.number().int().min(1).max(MAX_LIMIT).optional().default(DEFAULT_LIMIT);
export const mcpInputShape = {
  graphId: z.string(),
  entityOffset: mcpOffset,
  entityLimit: mcpLimit,
  linkOffset: mcpOffset,
  linkLimit: mcpLimit,
  type: z.string().describe(TYPE_DESCRIPTION).optional(),
};
const InputSchema = z.object(mcpInputShape);

export function createGetGraphTool({ registry }: { registry: GraphRegistry }) {
  return {
    name: "maltego_get_graph",
    label: "maltego: get graph",
    description: "Read entities and links from an open graph handle using independent pages with zero-based offsets.",
    parameters: Schema,
    execute: async (_id: string, raw: Record<string, unknown>) => {
      const { graphId, entityOffset, entityLimit, linkOffset, linkLimit, type } = InputSchema.parse(raw);
      const graph = registry.getOrThrow(graphId);
      const entityType = type === undefined ? undefined : normalizeEntityType(type);
      const allEntities = graph.allEntities();
      const matchingEntities = entityType === undefined
        ? allEntities
        : allEntities.filter((entity) => entity.type === entityType);
      const allLinks = graph.allLinks();
      const totalEntities = matchingEntities.length;
      const totalLinks = allLinks.length;
      const entityEnd = entityOffset + entityLimit;
      const linkEnd = linkOffset + linkLimit;
      const entities = matchingEntities.slice(entityOffset, entityEnd).map(({ id, type, value, properties }) => ({
        entityId: id, type, value, properties: { ...properties },
      }));
      const links = allLinks.slice(linkOffset, linkEnd).map(({ id, from, to, label }) => ({
        linkId: id, from, to, label,
      }));

      return jsonToolResult({
        graphId, name: graph.name, entities, links, totalEntities, totalLinks,
        truncated: entityEnd < totalEntities || linkEnd < totalLinks,
      });
    },
  };
}
