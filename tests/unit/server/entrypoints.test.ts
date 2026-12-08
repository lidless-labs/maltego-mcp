import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import JSZip from "jszip";
import { XMLParser } from "fast-xml-parser";
import pkg from "../../../package.json" with { type: "json" };

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../../../", import.meta.url));

const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const localRead = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const localOverwrite = { ...additive, destructiveHint: true };
const externalRead = { ...localRead, openWorldHint: true };
const externalOverwrite = { ...localOverwrite, openWorldHint: true };
const sharedAnnotations = {
  maltego_add_entity: additive,
  maltego_add_link: additive,
  maltego_asn: externalRead,
  maltego_build_ioc_graph: localOverwrite,
  maltego_create_graph: additive,
  maltego_crtsh: externalRead,
  maltego_dns: externalRead,
  maltego_expand_domain: externalOverwrite,
  maltego_expand_hash: localOverwrite,
  maltego_expand_ip: externalOverwrite,
  maltego_load_graph: additive,
  maltego_rdap: externalRead,
  maltego_save_graph: localOverwrite,
  maltego_whois: externalRead,
};

// Record the wire responses too: the SDK otherwise ignores duplicate replies
// after resolving a request, hiding the bundled double-server regression.
class RecordingTransport extends StdioClientTransport {
  messages: JSONRPCMessage[] = [];

  override async start(): Promise<void> {
    const receive = this.onmessage;
    this.onmessage = (message) => {
      this.messages.push(message);
      receive?.(message);
    };
    await super.start();
  }
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 5_000 });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const content = result.content as Array<{ type: string; text: string }>;
  expect(content[0].type).toBe("text");
  return JSON.parse(content[0].text);
}

async function assertNativeGraph(path: string, values: Record<string, string>) {
  const zip = await JSZip.loadAsync(await readFile(path));
  const xml = await zip.file("Graphs/Graph1.graphml")!.async("string");
  const parsed = new XMLParser({ ignoreAttributes: false }).parse(xml).graphml;
  expect(parsed.key).toEqual(expect.arrayContaining([
    expect.objectContaining({ "@_id": "d4", "@_attr.name": "MaltegoEntity" }),
    expect.objectContaining({ "@_id": "d6", "@_attr.name": "MaltegoLink" }),
  ]));
  expect(xml).not.toContain("y:ShapeNode");

  const nodes = Array.isArray(parsed.graph.node) ? parsed.graph.node : [parsed.graph.node];
  const actual: Record<string, string> = {};
  for (const node of nodes) {
    const data = node.data as Record<string, any>[];
    const entity = data.find((entry) => entry["@_key"] === "d4")!["mtg:MaltegoEntity"];
    const position = data.find((entry) => entry["@_key"] === "d5")!["mtg:EntityRenderer"]["mtg:Position"];
    expect(Number.isFinite(Number(position["@_x"]))).toBe(true);
    expect(Number.isFinite(Number(position["@_y"]))).toBe(true);
    const properties = entity["mtg:Properties"]["mtg:Property"];
    const propertiesArray = Array.isArray(properties) ? properties : [properties];
    for (const property of propertiesArray) actual[property["@_name"]] = String(property["mtg:Value"]);
  }
  expect(actual).toMatchObject(values);
}

describe("built MCP entrypoints", () => {
  let buildDir: string;

  beforeAll(async () => {
    // Build with the production tsup configuration, not Vitest's source
    // transform. Keep bundles under node_modules so external deps resolve.
    buildDir = await mkdtemp(join(root, "node_modules/.maltego-entrypoints-"));
    await exec(process.execPath, [
      join(root, "node_modules/tsup/dist/cli-default.js"), "--out-dir", buildDir,
    ], { cwd: root, timeout: 30_000 });
    await writeFile(join(buildDir, "package.json"), '{"type":"module"}\n');
    if (process.platform !== "win32") {
      await symlink(join(buildDir, "mcp-bin.js"), join(buildDir, "maltego-mcp"));
    }
  }, 30_000);

  afterAll(async () => {
    if (buildDir) await rm(buildDir, { recursive: true, force: true });
  });

  const entrypoints = [
    ["mcp-bin.js", []],
    ["mcp-server.js", []],
    ["cli.js", ["mcp"]],
    ...(process.platform === "win32" ? [] : [["maltego-mcp", []]]),
  ] as [string, string[]][];

  it.each(entrypoints)("%s starts one server and preserves graph state", async (entry, args) => {
    const outputDir = await mkdtemp(join(buildDir, "graphs-"));
    const transport = new RecordingTransport({
      command: process.execPath,
      args: [join(buildDir, entry), ...args],
      env: { MALTEGO_MCP_OUTPUT_DIR: outputDir },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr!.on("data", (chunk) => { stderr += chunk.toString(); });
    const client = new Client({ name: "entrypoint-regression", version: "1.0.0" });

    try {
      await client.connect(transport, { timeout: 5_000 });
      const { tools } = await client.listTools();
      expect(Object.fromEntries(tools.map(({ name, annotations }) => [name, annotations]))).toEqual({
        ...sharedAnnotations,
        maltego_get_graph: localRead,
        maltego_list_graphs: localRead,
      });
      expect(tools.every(({ inputSchema }) => !("$schema" in inputSchema))).toBe(true);
      const { graphId } = await call(client, "maltego_create_graph", { name: "entrypoint regression" });
      const domain = await call(client, "maltego_add_entity", { graphId, type: "Domain", value: "example.com" });
      const ip = await call(client, "maltego_add_entity", { graphId, type: "IPv4Address", value: "203.0.113.10" });
      await call(client, "maltego_add_entity", { graphId, type: "Phrase", value: "example note" });
      await call(client, "maltego_add_link", { graphId, from: domain.entityId, to: ip.entityId, label: "resolves" });
      const saved = await call(client, "maltego_save_graph", { graphId, path: "graph.mtgx" });
      expect(saved).toMatchObject({ entityCount: 3, linkCount: 1 });
      const loaded = await call(client, "maltego_load_graph", { path: "graph.mtgx" });
      expect(loaded).toMatchObject({ entityCount: 3, linkCount: 1 });
      expect(await call(client, "maltego_list_graphs", {})).toContainEqual(expect.objectContaining({
        graphId: loaded.graphId, entityCount: 3, linkCount: 1,
      }));
      expect(await call(client, "maltego_get_graph", { graphId: loaded.graphId, entityLimit: 1 })).toMatchObject({
        totalEntities: 3,
        totalLinks: 1,
        truncated: true,
        entities: [{ entityId: "e-1", type: "maltego.Domain", value: "example.com" }],
        links: [{ linkId: "l-1", from: "e-1", to: "e-2", label: "resolves" }],
      });
      const unknownHandle = { graphId: "g-missing" };
      const getError = await client.callTool({ name: "maltego_get_graph", arguments: unknownHandle });
      const addError = await client.callTool({
        name: "maltego_add_entity",
        arguments: { ...unknownHandle, type: "Phrase", value: "example note" },
      });
      expect(getError.isError).toBe(true);
      expect(getError).toEqual(addError);
      await call(client, "maltego_save_graph", { graphId: loaded.graphId, path: "reloaded.mtgx" });
      await assertNativeGraph(join(outputDir, "graph.mtgx"), {
        fqdn: "example.com", "ipv4-address": "203.0.113.10", text: "example note",
      });

      await call(client, "maltego_build_ioc_graph", {
        ioc: { type: "Domain", value: "example.com" },
        outputPath: "ioc.mtgx", notes: ["example IOC note"],
      });
      await assertNativeGraph(join(outputDir, "ioc.mtgx"), {
        fqdn: "example.com", text: "[Note] example IOC note",
      });
      expect(client.getServerVersion()).toEqual({ name: pkg.name, version: pkg.version });
    } finally {
      await client.close();
    }

    expect(stderr.split("\n").filter((line) => line.includes(" ready (output dir:")))
      .toEqual([`maltego-mcp ${pkg.version} ready (output dir: ${outputDir})`]);
    const responses = transport.messages.filter((message) => "id" in message && !("method" in message));
    expect(responses).toHaveLength(15); // initialize + tools/list + thirteen tool calls
    const ids = responses.map((message) => "id" in message ? message.id : undefined);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("starts a new stdio connection with no graph handles from the closed connection", async () => {
    const outputDir = await mkdtemp(join(buildDir, "reconnect-"));
    async function connect() {
      const client = new Client({ name: "stdio-reconnect-fixture", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [join(buildDir, "mcp-bin.js")],
        env: { MALTEGO_MCP_OUTPUT_DIR: outputDir },
        stderr: "ignore",
      });
      await client.connect(transport, { timeout: 5_000 });
      return client;
    }

    const path = "fixture.mtgx";
    const first = await connect();
    let originalId: string;
    let loadedId: string;
    try {
      const original = await call(first, "maltego_create_graph", { name: "Fixture" });
      originalId = original.graphId;
      await call(first, "maltego_add_entity", { graphId: originalId, type: "Phrase", value: "fixture note" });
      await call(first, "maltego_save_graph", { graphId: originalId, path });
      const loaded = await call(first, "maltego_load_graph", { path });
      loadedId = loaded.graphId;
      expect(await call(first, "maltego_get_graph", { graphId: loadedId })).toMatchObject({
        graphId: loadedId,
        entities: [{ entityId: "e-1", type: "maltego.Phrase", value: "fixture note" }],
      });
    } finally {
      await first.close();
    }

    const second = await connect();
    try {
      expect(await call(second, "maltego_list_graphs", {})).toEqual([]);
      for (const graphId of [originalId, loadedId]) {
        const result = await second.callTool({
          name: "maltego_get_graph", arguments: { graphId },
        }, undefined, { timeout: 5_000 });
        expect(result.isError).toBe(true);
        expect(result.content).toEqual([{
          type: "text",
          text: expect.stringContaining(`unknown graphId: ${graphId}`),
        }]);
      }
      const reopened = await call(second, "maltego_load_graph", { path });
      expect(await call(second, "maltego_list_graphs", {})).toEqual([
        { graphId: reopened.graphId, name: "imported", entityCount: 1, linkCount: 0 },
      ]);
    } finally {
      await second.close();
    }
  }, 15_000);

  it("importing the server bundle does not start a transport", async () => {
    const script = `const server = await import(${JSON.stringify(pathToFileURL(join(buildDir, "mcp-server.js")).href)}); console.log(typeof server.serve);`;
    const result = await exec(process.execPath, ["--input-type=module", "--eval", script], { timeout: 5_000 });
    expect(result.stdout).toBe("function\n");
    expect(result.stderr).toBe("");
  });

  it.each([undefined, "short"])("rejects HTTP startup without a valid bearer token (%s)", async (token) => {
    const env = { ...process.env, MALTEGO_MCP_TRANSPORT: "http", MALTEGO_MCP_HTTP_PORT: "0" };
    await expect(exec(process.execPath, [join(buildDir, "mcp-bin.js")], {
      env: { ...env, MALTEGO_MCP_HTTP_TOKEN: token ?? "" }, timeout: 5_000,
    })).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("MALTEGO_MCP_HTTP_TOKEN") });
  });

  it.each(entrypoints)("%s starts authenticated HTTP on explicit opt-in", async (entry, args) => {
    const token = randomBytes(32).toString("hex");
    const child = spawn(process.execPath, [join(buildDir, entry), ...args], {
      env: { ...process.env, MALTEGO_MCP_TRANSPORT: "http", MALTEGO_MCP_HTTP_PORT: "0", MALTEGO_MCP_HTTP_TOKEN: token },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit");
    const clients: Client[] = [];

    try {
      let stderr = "";
      const url = await Promise.race([
        (async () => {
          for await (const chunk of child.stderr.iterator({ destroyOnReturn: false })) {
            stderr += chunk.toString();
            const match = stderr.match(/HTTP listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)\n/);
            if (match) return new URL(match[1]);
          }
          throw new Error(`HTTP listener did not start: ${stderr}`);
        })(),
        exited.then(() => { throw new Error(`HTTP process exited: ${stderr}`); }),
      ]);

      const unauthorized: HeadersInit[] = [{}, { Authorization: `Bearer ${randomBytes(32).toString("hex")}` }];
      for (const headers of unauthorized) {
        const response = await fetch(url, { method: "POST", headers, signal: AbortSignal.timeout(3_000) });
        expect(response.status).toBe(401);
        await response.text();
      }

      async function connect() {
        const client = new Client({ name: "http-fixture", version: "1.0.0" });
        clients.push(client);
        await client.connect(new StreamableHTTPClientTransport(url, {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }), { timeout: 3_000 });
        return client;
      }

      const first = await connect();
      const { tools } = await first.listTools();
      expect(Object.fromEntries(tools.map(({ name, annotations }) => [name, annotations]))).toEqual(sharedAnnotations);
      expect(tools.every(({ inputSchema }) => !("$schema" in inputSchema))).toBe(true);
      const { graphId } = await call(first, "maltego_create_graph", { name: "HTTP session fixture" });
      const entity = { graphId, type: "Phrase", value: "fixture note" };
      expect(await call(first, "maltego_add_entity", entity)).toMatchObject({ entityId: "e-1" });
      // Oversized caller input is refused by the schema before it reaches the graph.
      const oversized = await first.callTool({
        name: "maltego_add_entity", arguments: { ...entity, value: "x".repeat(4_097) },
      });
      expect(oversized.isError).toBe(true);
      // The SDK echoes an unknown tool name in its error, so this result is large and is bounded.
      const large = await first.callTool({ name: "unknown".repeat(15_000) });
      expect(large.structuredContent).toMatchObject({ truncated: true, maxBytes: 90_000 });
      expect(Buffer.byteLength(JSON.stringify(large), "utf8")).toBeLessThanOrEqual(90_000);
      expect(large.isError).toBe(true);
      const added = await call(first, "maltego_add_entity", { ...entity, value: 'é🧪"\\'.repeat(1_000) });
      expect(added).toMatchObject({ entityId: "e-2" });
      expect(await call(first, "maltego_add_link", {
        graphId, from: "e-1", to: added.entityId,
      })).toMatchObject({ linkId: "l-1" });

      const second = await connect();
      const result = await second.callTool({ name: "maltego_add_entity", arguments: entity });
      expect(result).toMatchObject({
        isError: true, content: [{ type: "text", text: expect.stringContaining(`unknown graphId: ${graphId}`) }],
      });
      expect(stderr).not.toContain(token);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      child.kill("SIGTERM");
      await exited;
    }
  }, 12_000);

  it.each(["--help", "--version"])("CLI %s does not start a server", async (flag) => {
    const result = await exec(process.execPath, [join(buildDir, "cli.js"), flag], { timeout: 5_000 });
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(flag === "--version" ? pkg.version : "Usage:");
  });
});
