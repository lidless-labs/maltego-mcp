import type { GraphId } from "../types.js";
import { Graph } from "../graph/graph.js";
import { randomUUID } from "node:crypto";

export const DEFAULT_MAX_GRAPHS = 64;

/** Build a graph with a fresh id that no registry tracks. */
export function createDetachedGraph(name: string): Graph {
  return new Graph(`g-${randomUUID().slice(0, 8)}`, name);
}

/**
 * In-memory graph handles. Past `maxGraphs` the least recently used handle is
 * evicted, so a long-lived process cannot grow without bound. Map insertion
 * order doubles as recency: every get or register moves a handle to the end.
 */
export class GraphRegistry {
  private map = new Map<GraphId, Graph>();

  constructor(private readonly maxGraphs: number = DEFAULT_MAX_GRAPHS) {
    if (!Number.isInteger(maxGraphs) || maxGraphs < 1) {
      throw new Error("maxGraphs must be an integer of at least 1");
    }
  }

  create(name: string): Graph {
    const g = createDetachedGraph(name);
    this.register(g);
    return g;
  }

  register(graph: Graph): void {
    this.map.delete(graph.id);
    this.map.set(graph.id, graph);
    while (this.map.size > this.maxGraphs) {
      const oldest = this.map.keys().next().value as GraphId;
      this.map.delete(oldest);
    }
  }

  get(id: GraphId): Graph | undefined {
    const g = this.map.get(id);
    if (g) {
      this.map.delete(id);
      this.map.set(id, g);
    }
    return g;
  }

  getOrThrow(id: GraphId): Graph {
    const g = this.get(id);
    if (!g) {
      throw new Error(`unknown graphId: ${id}`);
    }
    return g;
  }

  allIds(): GraphId[] {
    return [...this.map.keys()];
  }
}
