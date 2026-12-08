import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { readMtgxFile } from "../../../src/graph/reader.js";
import { GraphRegistry } from "../../../src/server/registry.js";
import { resolveConfig } from "../../../src/config.js";

vi.mock("../../../src/lookups/whois.js", () => ({
  whoisLookup: vi.fn().mockResolvedValue({ ok: true, data: { domain: "example.com", raw: "", registrar: "X", nameservers: ["NS1.Example.COM."] } }),
}));
vi.mock("../../../src/lookups/rdap.js", () => ({
  rdapLookup: vi.fn().mockResolvedValue({ ok: false, error: "RDAP unavailable", retriable: true }),
}));
vi.mock("../../../src/lookups/dns.js", () => ({
  dnsLookup: vi.fn().mockResolvedValue({ ok: true, data: { domain: "example.com", a: ["192.0.2.1"], aaaa: ["2001:db8::1"], mx: [{ exchange: "mail.example.com", priority: 10 }, { exchange: "MAIL.EXAMPLE.COM.", priority: 10 }], ns: ["ns1.example.com", "ns2.example.com"], txt: ["v=spf1 example", "v=spf1 example"] } }),
}));
vi.mock("../../../src/lookups/asn.js", () => ({
  asnLookup: vi.fn().mockResolvedValue({ ok: true, data: { ip: "192.0.2.1", asn: 64496, prefix: "192.0.2.0/24", country: "ZZ", registry: "TEST", allocated: "2020-01-01", organization: "TEST" } }),
}));

import { createExpandDomainTool } from "../../../src/tools/expand-domain.js";
import { whoisLookup } from "../../../src/lookups/whois.js";
import { rdapLookup } from "../../../src/lookups/rdap.js";
import { dnsLookup } from "../../../src/lookups/dns.js";
import { asnLookup } from "../../../src/lookups/asn.js";

describe("expand-domain tool", () => {
  let tmp: string;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "maltego-mcp-test-"));
    vi.mocked(whoisLookup).mockReset().mockResolvedValue({
      ok: true,
      data: { domain: "example.com", raw: "", registrar: "X", nameservers: ["ns1.example.com"] },
    });
    vi.mocked(rdapLookup).mockReset().mockResolvedValue({ ok: false, error: "RDAP unavailable", retriable: true });
    vi.mocked(asnLookup).mockReset().mockResolvedValue({
      ok: true,
      data: {
        ip: "192.0.2.1",
        asn: 64496,
        prefix: "192.0.2.0/24",
        country: "ZZ",
        registry: "TEST",
        allocated: "2020-01-01",
        organization: "TEST",
      },
    });
  });
  afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

  it("builds a graph with whois + DNS + ASN", async () => {
    const registry = new GraphRegistry();
    const tool = createExpandDomainTool({
      registry,
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });
    const path = join(tmp, "d.mtgx");
    const res = await tool.execute("t", { domain: "example.com", outputPath: path });
    expect(res.details.entityCount).toBeGreaterThan(2);
    expect(res.details.linkCount).toBeGreaterThan(0);
    expect(registry.allIds()).toEqual([]);
    expect(res.details).not.toHaveProperty("graphId");
    expect(vi.mocked(whoisLookup)).toHaveBeenCalledWith("example.com", 7777);
    expect(vi.mocked(rdapLookup)).toHaveBeenCalledWith("example.com", 7777);
    expect(vi.mocked(dnsLookup)).toHaveBeenCalledWith("example.com", 7777);
    expect(vi.mocked(asnLookup)).toHaveBeenCalledWith("192.0.2.1", 7777);
    expect(vi.mocked(asnLookup)).toHaveBeenCalledWith("2001:db8::1", 7777);
    const graph = await readMtgxFile(path, "loaded");
    expect(graph.allEntities()).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "maltego.IPv4Address", value: "192.0.2.1" }),
      expect.objectContaining({ type: "maltego.IPv6Address", value: "2001:db8::1" }),
      expect.objectContaining({ type: "maltego.AS", value: "64496" }),
      expect.objectContaining({ type: "maltego.MXRecord", value: "mail.example.com", properties: { "mxrecord.priority": "10" } }),
      expect.objectContaining({ type: "maltego.NSRecord", value: "ns1.example.com" }),
      expect.objectContaining({ type: "maltego.NSRecord", value: "ns2.example.com" }),
      expect.objectContaining({ type: "maltego.Phrase", value: "v=spf1 example" }),
    ]));
    expect(graph.allEntities().filter((entity) => entity.type === "maltego.NSRecord" && entity.value === "ns1.example.com")).toHaveLength(1);
    expect(graph.allLinks().map((link) => link.label)).toEqual(expect.arrayContaining(["MX record", "uses NS", "TXT record", "AAAA record"]));
    expect(graph.allLinks().filter((link) => link.label === "uses NS" && graph.getEntity(link.to)?.value === "ns1.example.com")).toHaveLength(1);
    expect(graph.allLinks().some((link) => link.label === "MX record" && graph.getEntity(link.to)?.type === "maltego.MXRecord" && graph.getEntity(link.to)?.value === "mail.example.com")).toBe(true);
    expect(graph.allLinks().some((link) => link.label === "TXT record" && graph.getEntity(link.to)?.value === "v=spf1 example")).toBe(true);
    expect(graph.allLinks().filter((link) => link.label === "MX record" && graph.getEntity(link.to)?.value === "mail.example.com")).toHaveLength(1);
    expect(graph.allLinks().filter((link) => link.label === "TXT record" && graph.getEntity(link.to)?.value === "v=spf1 example")).toHaveLength(1);
  });

  it("skips a null MX record with an empty exchange", async () => {
    vi.mocked(dnsLookup).mockResolvedValueOnce({
      ok: true,
      data: { domain: "example.com", a: [], aaaa: [], mx: [{ exchange: "", priority: 0 }], ns: [], txt: [] },
    });
    const path = join(tmp, "null-mx.mtgx");
    const tool = createExpandDomainTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });
    await tool.execute("t", { domain: "example.com", outputPath: path });
    const graph = await readMtgxFile(path, "loaded");
    expect(graph.allEntities().some((entity) => entity.type === "maltego.MXRecord" && entity.value === "")).toBe(false);
    expect(graph.allLinks().some((link) => link.label === "MX record")).toBe(false);
  });

  it("caps TXT records at ten and truncates each value to 200 characters", async () => {
    vi.mocked(dnsLookup).mockResolvedValueOnce({
      ok: true,
      data: { domain: "example.com", a: [], aaaa: [], mx: [], ns: [], txt: Array.from({ length: 12 }, (_, i) => `${i}${"x".repeat(220)}`) },
    });
    const path = join(tmp, "txt-cap.mtgx");
    const tool = createExpandDomainTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });
    await tool.execute("t", { domain: "example.com", outputPath: path });
    const graph = await readMtgxFile(path, "loaded");
    const phrases = graph.allEntities().filter((entity) => entity.type === "maltego.Phrase" && /^\d/.test(entity.value));
    expect(phrases).toHaveLength(10);
    expect(phrases.every((entity) => entity.value.length === 200)).toBe(true);
  });

  it("uses RDAP registration dates without calling WHOIS when RDAP succeeds", async () => {
    vi.mocked(rdapLookup).mockResolvedValueOnce({
      ok: true,
      data: {
        handle: "EXAMPLE-COM",
        status: [],
        registrar: "RDAP Registrar",
        nameservers: ["NS1.Example.COM."],
        events: { registration: "2020-01-02", expiration: "2030-01-02" },
        entities: [],
      },
    });
    const path = join(tmp, "rdap.mtgx");
    const tool = createExpandDomainTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });

    await tool.execute("t", { domain: "example.com", outputPath: path });

    expect(whoisLookup).not.toHaveBeenCalled();
    const graph = await readMtgxFile(path, "loaded");
    const registrar = graph.allEntities().find((entity) => entity.value === "[registrar] RDAP Registrar");
    expect(registrar?.properties).toMatchObject({ creationDate: "2020-01-02", expiryDate: "2030-01-02" });
    expect(graph.allEntities().filter((entity) => entity.type === "maltego.NSRecord" && entity.value === "ns1.example.com")).toHaveLength(1);
    expect(graph.allLinks().filter((link) => link.label === "uses NS" && graph.getEntity(link.to)?.value === "ns1.example.com")).toHaveLength(1);
  });

  it("does not add an AS entity when the ASN lookup fails", async () => {
    vi.mocked(asnLookup).mockResolvedValue({ ok: false, error: "no ASN record", retriable: false });
    const path = join(tmp, "failed-asn.mtgx");
    const tool = createExpandDomainTool({
      registry: new GraphRegistry(),
      config: resolveConfig({ pluginConfig: { outputDir: tmp, lookupTimeoutMs: 7777 } }),
    });
    await tool.execute("t", { domain: "example.com", outputPath: path });
    const graph = await readMtgxFile(path, "loaded");
    expect(graph.allEntities().some((entity) => entity.type === "maltego.AS")).toBe(false);
    expect(graph.allEntities().some((entity) => entity.value === "NaN")).toBe(false);
    expect(vi.mocked(asnLookup)).toHaveBeenCalled();
  });
});
