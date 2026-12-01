import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GraphRegistry } from "../../../src/server/registry.js";
import { createGetGraphTool } from "../../../src/tools/get-graph.js";
import { createListGraphsTool } from "../../../src/tools/list-graphs.js";
import { createLoadGraphTool } from "../../../src/tools/load-graph.js";
import { createSaveGraphTool } from "../../../src/tools/save-graph.js";

describe("graph read tools", () => {
  const setup = () => {
    const registry = new GraphRegistry();
    const get = createGetGraphTool({ registry });
    const list = createListGraphsTool({ registry });
    return { registry, get, list };
  };

  it("lists open handles with their current graph counts", async () => {
    const { registry, list } = setup();
    expect((await list.execute("test", {})).details).toEqual([]);

    const graph = registry.create("example");
    graph.addEntity({ type: "Phrase", value: "example note" });
    const empty = registry.create("empty");
    expect((await list.execute("test", {})).details).toEqual([
      { graphId: graph.id, name: "example", entityCount: 1, linkCount: 0 },
      { graphId: empty.id, name: "empty", entityCount: 0, linkCount: 0 },
    ]);
  });

  it("reads entities and links from a saved MTGX fixture loaded into a fresh registry", async () => {
    const outputDir = await mkdtemp(join(tmpdir(), "maltego-read-test-"));
    try {
      const config = { outputDir, lookupTimeoutMs: 30_000 };
      const source = new GraphRegistry();
      const graph = source.create("fixture");
      const domain = graph.addEntity({
        type: "Domain", value: "example.com", properties: { note: "007" },
      });
      const ip = graph.addEntity({ type: "IPv4Address", value: "203.0.113.10" });
      graph.addLink({ from: domain.id, to: ip.id, label: "resolves" });
      const path = "fixture.mtgx";
      await createSaveGraphTool({ registry: source, config }).execute("test", { graphId: graph.id, path });

      const { registry, get, list } = setup();
      const { details: { graphId } } = await createLoadGraphTool({ registry, config }).execute("test", { path });
      expect((await list.execute("test", {})).details).toEqual([
        { graphId, name: "imported", entityCount: 2, linkCount: 1 },
      ]);
      expect(JSON.parse((await get.execute("test", { graphId })).content[0].text)).toEqual({
        graphId,
        name: "imported",
        totalEntities: 2,
        totalLinks: 1,
        truncated: false,
        entities: [
          { entityId: "e-1", type: "maltego.Domain", value: "example.com", properties: { note: "007" } },
          { entityId: "e-2", type: "maltego.IPv4Address", value: "203.0.113.10", properties: {} },
        ],
        links: [{ linkId: "l-1", from: "e-1", to: "e-2", label: "resolves" }],
      });
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });

  it("applies default and maximum page lengths independently and preserves insertion order", async () => {
    const { registry, get } = setup();
    const graph = registry.create("paging");
    const root = graph.addEntity({ type: "Phrase", value: "root" });
    for (let i = 1; i <= 501; i++) {
      const entity = graph.addEntity({ type: "Phrase", value: `node ${i}` });
      graph.addLink({ from: root.id, to: entity.id });
    }
    const graphId = graph.id;
    const { details: first } = await get.execute("test", { graphId });
    expect(first).toMatchObject({ totalEntities: 502, totalLinks: 501, truncated: true });
    expect(first.entities).toHaveLength(100);
    expect(first.entities.at(-1)?.entityId).toBe("e-100");
    expect(first.links).toHaveLength(100);
    expect(first.links.at(-1)?.linkId).toBe("l-100");

    const { details: rest } = await get.execute("test", {
      graphId, entityOffset: 100, entityLimit: 402, linkOffset: 100, linkLimit: 401,
    });
    expect(rest.truncated).toBe(false);
    expect([...first.entities, ...rest.entities].map((entity) => entity.entityId))
      .toEqual(Array.from({ length: 502 }, (_, i) => `e-${i + 1}`));
    expect([...first.links, ...rest.links].map((link) => link.linkId))
      .toEqual(Array.from({ length: 501 }, (_, i) => `l-${i + 1}`));

    const { details: capped } = await get.execute("test", {
      graphId, entityOffset: 2, entityLimit: 500, linkOffset: 0, linkLimit: 500,
    });
    expect(capped.entities).toHaveLength(500);
    expect(capped.entities[0].entityId).toBe("e-3");
    expect(capped.links).toHaveLength(500);
    expect(capped.links[0].linkId).toBe("l-1");
    expect(capped.truncated).toBe(true);

    const { details: pastEnd } = await get.execute("test", {
      graphId, entityOffset: 502, linkOffset: 999,
    });
    expect(pastEnd).toMatchObject({ entities: [], links: [], truncated: false });
  });

  it.each(["Domain", "maltego.Domain"])("filters entities by %s before applying offsets", async (type) => {
    const { registry, get } = setup();
    const graph = registry.create("filter");
    const note = graph.addEntity({ type: "Phrase", value: "example note" });
    graph.addEntity({ type: "Domain", value: "example.com" });
    const domain = graph.addEntity({ type: "Domain", value: "example.org" });
    const link = graph.addLink({ from: note.id, to: domain.id, label: "mentions" });
    const { details } = await get.execute("test", {
      graphId: graph.id, type, entityOffset: 1, entityLimit: 1,
    });
    expect(details).toMatchObject({ totalEntities: 2, totalLinks: 1, truncated: false });
    expect(details.entities.map((entity) => entity.entityId)).toEqual([domain.id]);
    expect(details.links).toEqual([{ linkId: link.id, from: note.id, to: domain.id, label: "mentions" }]);
  });

  it.each([
    { entityLimit: 501 }, { linkLimit: 501 }, { entityLimit: 0 },
    { entityOffset: -1 }, { linkOffset: 1.5 },
  ])("rejects an invalid page request (%j)", async (page) => {
    const { registry, get } = setup();
    const graph = registry.create("paging");
    await expect(get.execute("test", { graphId: graph.id, ...page })).rejects.toThrow();
  });

  it("uses the existing unknown-handle error", async () => {
    const { get } = setup();
    await expect(get.execute("test", { graphId: "g-missing" })).rejects.toThrow("unknown graphId: g-missing");
  });
});
