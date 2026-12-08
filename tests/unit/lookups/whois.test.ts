import { afterEach, describe, it, expect, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Duplex } from "node:stream";
import { createWhoisClient, MAX_WHOIS_REPLY_BYTES } from "../../../src/lookups/whois.js";

const FIXTURE = resolve(__dirname, "../../../fixtures/responses/whois-example.com.txt");

const SERVERS = {
  com: { host: "whois.registry.example", query: "DOMAIN $addr\r\n" },
  org: "whois.org-registry.example",
  _: { ip: { host: "whois.rir.example", query: "n + $addr\r\n" } },
} as never;

const PUBLIC: Record<string, string> = {
  "whois.registry.example": "192.0.2.10",
  "whois.org-registry.example": "192.0.2.11",
  "whois.rir.example": "192.0.2.12",
  "whois.registrar.example": "192.0.2.20",
  "second.registrar.example": "192.0.2.21",
};

type Script = (written: string, address: string) => { reply?: string | Buffer; hang?: boolean; error?: Error };

function harness(script: Script, hosts: Record<string, string> = PUBLIC) {
  const sockets: Array<{ address: string; port: number; written: string[]; socket: Duplex }> = [];
  const resolveHost = vi.fn(async (host: string) => {
    const address = hosts[host];
    return address ? [{ address, family: address.includes(":") ? 6 : 4 }] : [];
  });
  const connect = vi.fn((address: string, _family: number, port: number) => {
    const written: string[] = [];
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        written.push(chunk.toString());
        cb();
        const step = script(written.join(""), address);
        setImmediate(() => {
          if (step.error) socket.destroy(step.error);
          else if (!step.hang) {
            socket.push(step.reply ?? "");
            socket.push(null);
          }
        });
      },
    });
    sockets.push({ address, port, written, socket });
    return socket;
  });
  // The documentation ranges used by these fixtures are non-public to the real check, so stub a
  // narrower one here and cover the real check in its own test below.
  const isPublicAddress = (address: string) => !/^(0\.|10\.|127\.|169\.254\.|192\.168\.)/.test(address);
  const client = createWhoisClient({ servers: SERVERS, resolve: resolveHost, connect, isPublicAddress });
  return { client, resolveHost, connect, sockets };
}

afterEach(() => vi.useRealTimers());

describe("whoisLookup", () => {
  it("parses registrar, nameservers, creation, expiry from the registry reply", async () => {
    const fixture = await readFile(FIXTURE, "utf8");
    const { client, sockets } = harness(() => ({ reply: fixture }));

    const result = await client("example.com");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.registrar).toMatch(/IANA/);
      expect(result.data.nameservers).toContain("A.IANA-SERVERS.NET");
      expect(result.data.nameservers).toContain("B.IANA-SERVERS.NET");
      expect(result.data.creationDate).toBeDefined();
      expect(result.data.registryExpiryDate).toBeDefined();
    }
    expect(sockets).toHaveLength(1);
    expect(sockets[0]).toMatchObject({ address: "192.0.2.10", port: 43 });
    expect(sockets[0].written.join("")).toBe("DOMAIN example.com\r\n");
  });

  it("uses the registry table for the TLD and the RIR entry for IP queries", async () => {
    const { client, sockets } = harness(() => ({ reply: "ok" }));

    await client("example.org");
    await client("198.51.100.7");

    expect(sockets[0]).toMatchObject({ address: "192.0.2.11", port: 43 });
    expect(sockets[0].written.join("")).toBe("example.org\r\n");
    expect(sockets[1]).toMatchObject({ address: "192.0.2.12", port: 43 });
    expect(sockets[1].written.join("")).toBe("n + 198.51.100.7\r\n");
  });

  it("follows one referral to a public host on port 43", async () => {
    const { client, sockets } = harness((_written, address) =>
      address === "192.0.2.10"
        ? { reply: "Domain Name: EXAMPLE.COM\r\nRegistrar WHOIS Server: whois.registrar.example\r\n" }
        : { reply: "Registrar: Real Registrar LLC\nName Server: ns1.example.com\nReferral Server: second.registrar.example\n" },
    );

    const result = await client("example.com");

    expect(result.ok && result.data.registrar).toBe("Real Registrar LLC");
    expect(sockets.map((s) => [s.address, s.port])).toEqual([["192.0.2.10", 43], ["192.0.2.20", 43]]);
    expect(sockets[1].written.join("")).toBe("example.com\r\n");
  });

  it("never follows a second referral", async () => {
    const { client, sockets } = harness((_written, address) =>
      address === "192.0.2.10"
        ? { reply: "Registrar WHOIS Server: whois.registrar.example\n" }
        : { reply: "Registrar WHOIS Server: second.registrar.example\n" },
    );

    await client("example.com");

    expect(sockets).toHaveLength(2);
  });

  it.each([
    ["a loopback literal", "127.0.0.1"],
    ["a private literal", "10.1.2.3"],
    ["a link-local literal", "169.254.169.254"],
  ])("does not connect to %s named by a referral", async (_name, target) => {
    const { client, connect, resolveHost } = harness(() => ({
      reply: `Registrar: Registry Reply\nReferralServer: whois://${target}\n`,
    }));

    const result = await client("example.com");

    expect(connect).toHaveBeenCalledTimes(1);
    expect(resolveHost).not.toHaveBeenCalledWith(target);
    expect(result.ok && result.data.registrar).toBe("Registry Reply");
  });

  it("does not connect when a referral hostname resolves to a non-public address", async () => {
    const { client, connect } = harness(
      () => ({ reply: "Registrar: Registry Reply\nWhois Server: internal.example\n" }),
      { ...PUBLIC, "internal.example": "10.0.0.5" },
    );

    const result = await client("example.com");

    expect(connect).toHaveBeenCalledTimes(1);
    expect(result.ok && result.data.registrar).toBe("Registry Reply");
  });

  it("does not connect when any resolved address of a referral is non-public", async () => {
    const { client, connect, resolveHost } = harness(() => ({
      reply: "Registrar: Registry Reply\nWhois Server: mixed.example\n",
    }));
    resolveHost.mockImplementation(async (host: string) =>
      host === "mixed.example"
        ? [{ address: "192.0.2.50", family: 4 }, { address: "127.0.0.1", family: 4 }]
        : [{ address: PUBLIC[host], family: 4 }],
    );

    await client("example.com");

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a service port", "ReferralServer: whois://whois.registrar.example:6379"],
    ["an rwhois port", "ReferralServer: rwhois://whois.registrar.example:4321"],
    ["an alternate whois port", "Registrar WHOIS Server: whois.registrar.example:4343"],
  ])("does not follow a referral with %s", async (_name, line) => {
    const { client, sockets } = harness(() => ({ reply: `Registrar: Registry Reply\n${line}\n` }));

    const result = await client("example.com");

    expect(sockets).toHaveLength(1);
    expect(sockets.every((s) => s.port === 43)).toBe(true);
    expect(result.ok && result.data.registrar).toBe("Registry Reply");
  });

  it("accepts an explicit :43 referral", async () => {
    const { client, sockets } = harness((_w, address) =>
      address === "192.0.2.10"
        ? { reply: "Registrar WHOIS Server: whois.registrar.example:43\n" }
        : { reply: "Registrar: Followed\n" },
    );

    const result = await client("example.com");

    expect(sockets).toHaveLength(2);
    expect(result.ok && result.data.registrar).toBe("Followed");
  });

  it("falls back to the registry reply when the referral hop fails", async () => {
    const { client } = harness((_w, address) =>
      address === "192.0.2.10"
        ? { reply: "Registrar: Registry Reply\nRegistrar WHOIS Server: whois.registrar.example\n" }
        : { error: new Error("ECONNREFUSED") },
    );

    const result = await client("example.com");

    expect(result.ok && result.data.registrar).toBe("Registry Reply");
  });

  it("refuses a registry server that resolves to a non-public address", async () => {
    const { client, connect } = harness(() => ({ reply: "x" }), { "whois.registry.example": "127.0.0.1" });

    const result = await client("example.com");

    expect(connect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, retriable: false });
  });

  it.each([
    ["an address with a port", "127.0.0.1:6379"],
    ["an email address", "user@example.com"],
    ["whitespace", "exa mple.com"],
    ["a CRLF injection", "example.com\r\nextra"],
    ["an IPv6 zone", "fe80::1%eth0"],
    ["a URL", "http://example.com/"],
    ["an empty string", ""],
    ["a long name", `${"a".repeat(300)}.com`],
  ])("rejects %s before any connection", async (_name, input) => {
    const { client, connect, resolveHost } = harness(() => ({ reply: "x" }));

    const result = await client(input);

    expect(result).toMatchObject({ ok: false, retriable: false });
    expect(connect).not.toHaveBeenCalled();
    expect(resolveHost).not.toHaveBeenCalled();
  });

  it("uses the shared non-public address check by default", async () => {
    const connect = vi.fn();
    const client = createWhoisClient({
      servers: SERVERS,
      resolve: async () => [{ address: "172.16.0.9", family: 4 }],
      connect,
    });

    const result = await client("example.com");

    expect(connect).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: false, retriable: false });
  });

  it.each([
    ["an IPv6 loopback", "::1"],
    ["an IPv6 link-local address", "fe80::1"],
    ["an IPv4-mapped loopback", "::ffff:127.0.0.1"],
    ["a unique-local address", "fd00::5"],
  ])("does not follow a referral hostname that resolves to %s (real address check)", async (_name, resolved) => {
    const connect = vi.fn((_address: string, _family: number, _port: number) => {
      const socket = new Duplex({ read() {}, write(_c, _e, cb) { cb(); setImmediate(() => { socket.push("Registrar: Registry Reply\nWhois Server: v6.example\n"); socket.push(null); }); } });
      return socket;
    });
    const client = createWhoisClient({
      servers: SERVERS,
      resolve: async (host: string) =>
        host === "v6.example" ? [{ address: resolved, family: 6 }] : [{ address: "8.8.8.8", family: 4 }],
      connect,
    });

    const result = await client("example.com");

    expect(connect).toHaveBeenCalledTimes(1);
    expect(result.ok && result.data.registrar).toBe("Registry Reply");
  });

  it("tries the next checked address when the first one fails to connect", async () => {
    const { client, resolveHost, sockets } = harness((_w, address) =>
      address === "192.0.2.10" ? { error: new Error("ENETUNREACH") } : { reply: "Registrar: Second Address\n" },
    );
    resolveHost.mockImplementation(async () => [
      { address: "192.0.2.10", family: 4 },
      { address: "192.0.2.99", family: 4 },
    ]);

    const result = await client("example.com");

    expect(sockets.map((s) => s.address)).toEqual(["192.0.2.10", "192.0.2.99"]);
    expect(result.ok && result.data.registrar).toBe("Second Address");
  });

  it("keeps the decoded reply within the cap when the peer sends invalid bytes", async () => {
    const { client } = harness(() => ({ reply: Buffer.alloc(MAX_WHOIS_REPLY_BYTES * 2, 0xff) }));

    const result = await client("example.com");

    expect(result.ok).toBe(true);
    if (result.ok) expect(Buffer.byteLength(result.data.raw)).toBeLessThanOrEqual(MAX_WHOIS_REPLY_BYTES);
  });

  it("returns an error for a TLD with no known server", async () => {
    const { client, connect } = harness(() => ({ reply: "x" }));

    const result = await client("example.nope");

    expect(result).toMatchObject({ ok: false, retriable: false });
    expect(connect).not.toHaveBeenCalled();
  });

  it("caps the reply and destroys the socket", async () => {
    const { client, sockets } = harness(() => ({
      reply: Buffer.from(`Registrar: Big\n${"x".repeat(MAX_WHOIS_REPLY_BYTES * 2)}`),
    }));

    const result = await client("example.com");

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Buffer.byteLength(result.data.raw)).toBeLessThanOrEqual(MAX_WHOIS_REPLY_BYTES);
      expect(result.data.registrar).toBe("Big");
    }
    expect(sockets[0].socket.destroyed).toBe(true);
  });

  it("stops reading a peer that never finishes once the cap is hit", async () => {
    const { client, sockets } = harness(() => ({ hang: true }));
    const pending = client("example.com", 2_000);
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    await vi.waitFor(() => expect(sockets[0].written.length).toBeGreaterThan(0));

    sockets[0].socket.push(Buffer.alloc(MAX_WHOIS_REPLY_BYTES + 1024, "a"));
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(sockets[0].socket.destroyed).toBe(true);
  });

  it("returns a retriable timeout and destroys the socket at the deadline", async () => {
    const { client, sockets } = harness(() => ({ hang: true }));

    const result = await client("example.com", 20);

    expect(result).toEqual({
      ok: false,
      error: "whois lookup timed out after 20ms",
      retriable: true,
      retryAfterMs: 20,
    });
    expect(sockets).toHaveLength(1);
    expect(sockets[0].socket.destroyed).toBe(true);
  });

  it("destroys the socket at the deadline when the peer trickles bytes", async () => {
    const { client, sockets } = harness(() => ({ hang: true }));
    const pending = client("example.com", 60);
    await vi.waitFor(() => expect(sockets[0]?.written.length).toBeGreaterThan(0));
    const trickle = setInterval(() => sockets[0].socket.push("x"), 5);

    const result = await pending;
    clearInterval(trickle);

    expect(result).toMatchObject({ ok: false, error: "whois lookup timed out after 60ms" });
    expect(sockets[0].socket.destroyed).toBe(true);
  });

  it("does not open a referral connection after the deadline has passed", async () => {
    const { client, connect, resolveHost } = harness(() => ({
      reply: "Registrar WHOIS Server: whois.registrar.example\n",
    }));
    resolveHost.mockImplementation(async (host: string) => {
      if (host === "whois.registrar.example") await new Promise((r) => setTimeout(r, 60));
      return [{ address: PUBLIC[host], family: 4 }];
    });

    const result = await client("example.com", 30);
    await new Promise((r) => setTimeout(r, 80));

    expect(result).toMatchObject({ ok: false, error: "whois lookup timed out after 30ms" });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("reports socket errors as a retriable failure", async () => {
    const { client } = harness(() => ({ error: new Error("ECONNRESET") }));

    const result = await client("example.com");

    expect(result).toEqual({ ok: false, error: "whois lookup failed: ECONNRESET", retriable: true });
  });
});
