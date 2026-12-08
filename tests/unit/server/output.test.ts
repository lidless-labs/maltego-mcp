import { expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { resolveConfig } from "../../../src/config.js";
import { crtshLookup, type CrtshData } from "../../../src/lookups/crtsh.js";
import { createMcpServer } from "../../../src/server/stdio.js";

vi.mock("../../../src/lookups/crtsh.js", { spy: true });

it("bounds the serialized CRTSH result including UTF-8 and JSON escapes", async () => {
  const certs: CrtshData["certs"] = Array.from({ length: 200 }, (_, id) => ({
    id, commonName: "example.com", issuer: 'é🧪"\\'.repeat(70), sans: ["example.com"],
    notBefore: "", notAfter: "", serialNumber: "", entryTimestamp: "",
  }));
  const data = { domain: "example.com", certs, total: certs.length, truncated: false };
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(resolveConfig({}), "stdio");
  const client = new Client({ name: "bounded-output-fixture", version: "1.0.0" });

  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    vi.mocked(crtshLookup).mockResolvedValueOnce({ ok: true, data: { ...data, certs: certs.slice(0, 1) } });
    vi.mocked(crtshLookup).mockResolvedValueOnce({ ok: true, data });
    const call = { name: "maltego_crtsh", arguments: { domain: "example.com" } };
    const small = await client.callTool(call);
    const smallText = (small.content as Array<{ text: string }>)[0].text;
    expect(smallText).toMatch(/^<external_data source="crt-sh" trust="untrusted" usage="data-only">\n/);
    expect(smallText).toContain('"truncated": false');
    expect(small.structuredContent).toBeUndefined();

    // The tool's own byte cap keeps this under the 90,000-byte MCP cap, so the wrapper stays whole.
    const large = await client.callTool(call);
    const largeText = (large.content as Array<{ text: string }>)[0].text;
    expect(Buffer.byteLength(largeText, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(largeText.endsWith("</external_data>")).toBe(true);
    expect(largeText).toContain('"truncated": true');
    expect(large.structuredContent).toBeUndefined();
    expect(large.isError).not.toBe(true);

    // The SDK generates this result before the tool's execute callback.
    const invalid = await client.callTool({ name: "unknown".repeat(15_000) });
    expect(invalid.isError).toBe(true);
    expect(invalid.structuredContent).toMatchObject({ truncated: true });
    expect(Buffer.byteLength(JSON.stringify(invalid), "utf8")).toBeLessThanOrEqual(90_000);
  } finally {
    await client.close();
    await server.close();
  }
});
