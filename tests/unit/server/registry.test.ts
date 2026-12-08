import { describe, it, expect, beforeEach } from "vitest";
import { GraphRegistry, DEFAULT_MAX_GRAPHS } from "../../../src/server/registry.js";
import { Graph } from "../../../src/graph/graph.js";

describe("GraphRegistry", () => {
  let reg: GraphRegistry;
  beforeEach(() => {
    reg = new GraphRegistry();
  });

  it("creates graphs with unique ids", () => {
    const a = reg.create("one");
    const b = reg.create("two");
    expect(a.id).not.toBe(b.id);
  });

  it("fetches graphs by id", () => {
    const g = reg.create("x");
    expect(reg.get(g.id)).toBe(g);
  });

  it("throws when fetching unknown id", () => {
    expect(() => reg.getOrThrow("g-bogus")).toThrow(/unknown graphId/);
  });

  it("registers an externally created graph", () => {
    const g = new Graph("g-imported", "imp");
    reg.register(g);
    expect(reg.get("g-imported")).toBe(g);
  });

  it("evicts the least recently used graph once past the cap", () => {
    const small = new GraphRegistry(3);
    const a = small.create("a");
    const b = small.create("b");
    const c = small.create("c");
    small.get(a.id); // a is now the most recently used
    const d = small.create("d");
    expect(small.allIds()).toHaveLength(3);
    expect(small.get(b.id)).toBeUndefined();
    expect(small.get(a.id)).toBe(a);
    expect(small.get(c.id)).toBe(c);
    expect(small.get(d.id)).toBe(d);
  });

  it("applies the cap to registered graphs and does not grow on re-registration", () => {
    const small = new GraphRegistry(2);
    const one = new Graph("g-1", "1");
    small.register(one);
    small.register(one);
    small.register(new Graph("g-2", "2"));
    expect(small.allIds()).toEqual(["g-1", "g-2"]);
    small.register(new Graph("g-3", "3"));
    expect(small.allIds()).toEqual(["g-2", "g-3"]);
  });

  it("defaults to 64 handles", () => {
    for (let i = 0; i < 200; i++) reg.create(`g${i}`);
    expect(reg.allIds()).toHaveLength(DEFAULT_MAX_GRAPHS);
    expect(DEFAULT_MAX_GRAPHS).toBe(64);
  });

  it("rejects a cap below one", () => {
    expect(() => new GraphRegistry(0)).toThrow(/at least 1/);
  });
});
