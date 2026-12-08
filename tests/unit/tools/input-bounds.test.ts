import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { z } from "zod";
import { GraphRegistry } from "../../../src/server/registry.js";
import { resolveConfig } from "../../../src/config.js";
import { createAddEntityTool, mcpInputShape as entityShape } from "../../../src/tools/add-entity.js";
import { createAddLinkTool, mcpInputShape as linkShape } from "../../../src/tools/add-link.js";
import { createBuildIocGraphTool, mcpInputShape as iocShape } from "../../../src/tools/build-ioc-graph.js";
import { createCreateGraphTool, mcpInputShape as graphShape } from "../../../src/tools/create-graph.js";

const deps = { registry: new GraphRegistry(), config: resolveConfig({}) };
const ok = { graphId: "g-1", type: "Domain", value: "example.com", properties: { source: "report" } };

describe("graph tool runtime checks for hosts that skip schema validation", () => {
  it("refuses oversized input inside execute", async () => {
    await expect(createAddEntityTool(deps).execute("t", { ...ok, value: "x".repeat(4097) })).rejects.toThrow(/invalid input/);
    await expect(createAddLinkTool(deps).execute("t", { graphId: "g", from: "e-1", to: "e-2", label: "l".repeat(1025) })).rejects.toThrow(/invalid input/);
    await expect(createCreateGraphTool(deps).execute("t", { name: "n".repeat(257) })).rejects.toThrow(/invalid input/);
  });
});

describe("build_ioc_graph IOC bounds", () => {
  it("rejects an oversized IOC value in both schemas", () => {
    const bad = { ioc: { type: "Domain", value: "x".repeat(4097) }, outputPath: "o.mtgx" };
    expect(z.object(iocShape).safeParse(bad).success).toBe(false);
    expect(Value.Check(createBuildIocGraphTool(deps).parameters, bad)).toBe(false);
    expect(Value.Check(createBuildIocGraphTool(deps).parameters, { ...bad, ioc: { type: "Domain", value: "ok.example" } })).toBe(true);
  });
});

describe("graph tool input bounds", () => {
  it("rejects oversized entity fields in the MCP and plugin schemas", () => {
    const zodSchema = z.object(entityShape);
    const typebox = createAddEntityTool(deps).parameters;
    expect(zodSchema.safeParse(ok).success).toBe(true);
    expect(Value.Check(typebox, ok)).toBe(true);
    for (const bad of [
      { ...ok, value: "x".repeat(4097) },
      { ...ok, type: "T".repeat(129) },
      { ...ok, graphId: "g".repeat(65) },
      { ...ok, properties: { k: "v".repeat(4097) } },
      { ...ok, properties: { ["k".repeat(129)]: "v" } },
      { ...ok, properties: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, "v"])) },
    ]) {
      expect(zodSchema.safeParse(bad).success).toBe(false);
      expect(Value.Check(typebox, bad)).toBe(false);
    }
  });

  it("rejects oversized link fields in the MCP and plugin schemas", () => {
    const zodSchema = z.object(linkShape);
    const typebox = createAddLinkTool(deps).parameters;
    const link = { graphId: "g-1", from: "e-1", to: "e-2", label: "uses" };
    expect(zodSchema.safeParse(link).success).toBe(true);
    expect(Value.Check(typebox, link)).toBe(true);
    for (const bad of [
      { ...link, label: "l".repeat(1025) },
      { ...link, from: "e".repeat(65) },
      { ...link, properties: { k: "v".repeat(4097) } },
      { ...link, properties: Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, "v"])) },
    ]) {
      expect(zodSchema.safeParse(bad).success).toBe(false);
      expect(Value.Check(typebox, bad)).toBe(false);
    }
  });

  it("rejects an oversized graph name", () => {
    const typebox = createCreateGraphTool(deps).parameters;
    expect(z.object(graphShape).safeParse({ name: "n".repeat(257) }).success).toBe(false);
    expect(Value.Check(typebox, { name: "n".repeat(257) })).toBe(false);
    expect(Value.Check(typebox, { name: "ok" })).toBe(true);
  });
});
