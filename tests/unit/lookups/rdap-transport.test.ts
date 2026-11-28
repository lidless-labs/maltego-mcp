import { afterEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import type { Dispatcher } from "undici";
import { createPinnedLookup, createRdapJsonRequester, isPublicAddress } from "../../../src/lookups/rdap-transport.js";

function response(statusCode: number, body: string | Buffer | Readable, headers: Record<string, string> = { "content-type": "application/rdap+json" }) {
  const stream = typeof body === "string" || Buffer.isBuffer(body) ? Readable.from([body]) : body;
  return { statusCode, headers, body: stream } as never;
}

function setup() {
  const lookup = vi.fn(async (hostname: string) => {
    if (hostname === "rdap.example.com") return [{ address: "192.0.2.10", family: 4 }];
    if (hostname === "loopback.example.com") return [{ address: "127.0.0.1", family: 4 }];
    if (hostname === "linklocal.example.com") return [{ address: "169.254.2.3", family: 4 }];
    if (hostname === "private.example.com") return [
      { address: ["10", "1", "2", "3"].join("."), family: 4 },
      { address: "192.0.2.10", family: 4 },
    ];
    return [];
  });
  const request = vi.fn();
  const dispatcher = { close: vi.fn().mockResolvedValue(undefined) } as unknown as Dispatcher;
  const createDispatcher = vi.fn(() => dispatcher);
  const isPublicAddress = (address: string) => address === "192.0.2.10";
  const requestJson = createRdapJsonRequester({ lookup, request, createDispatcher, isPublicAddress } as never);
  return { lookup, request, dispatcher, createDispatcher, requestJson };
}

describe("RDAP request transport", () => {
  afterEach(() => vi.useRealTimers());

  it("pins each connection lookup to the previously validated address", () => {
    const lookup = createPinnedLookup("192.0.2.10", 4);
    const single = vi.fn();
    const all = vi.fn();

    lookup("rdap.example.com", {}, single);
    lookup("rdap.example.com", { all: true }, all);

    expect(single).toHaveBeenCalledWith(null, "192.0.2.10", 4);
    expect(all).toHaveBeenCalledWith(null, [{ address: "192.0.2.10", family: 4 }]);
  });

  it.each([
    ["unspecified IPv4", "0.1.2.3", 4],
    ["RFC1918 10/8", ["10", "1", "2", "3"].join("."), 4],
    ["RFC1918 172.16/12", ["172", "16", "2", "3"].join("."), 4],
    ["RFC1918 192.168/16", ["192", "168", "2", "3"].join("."), 4],
    ["CGNAT", "100.64.2.3", 4],
    ["loopback IPv4", "127.0.0.1", 4],
    ["link-local IPv4", "169.254.2.3", 4],
    ["multicast IPv4", "224.0.0.1", 4],
    ["ULA IPv6", "fc00::1", 6],
    ["loopback IPv6", "::1", 6],
    ["link-local IPv6", "fe80::1", 6],
    ["multicast IPv6", "ff02::1", 6],
    ["IPv6 documentation 3fff::/20", "3fff::1", 6],
    ["mapped loopback", "::ffff:127.0.0.1", 6],
    ["mapped RFC1918", "::ffff:" + ["10", "1", "2", "3"].join("."), 6],
  ])("rejects %s as a public destination", (_label, address, family) => {
    expect(isPublicAddress(address, family)).toBe(false);
  });

  it.each([
    ["loopback redirect", "https://loopback.example.com/rdap"],
    ["link-local redirect", "https://linklocal.example.com/rdap"],
  ])("rejects a %s before dispatching to it", async (_label, location) => {
    const { request, lookup, requestJson } = setup();
    request.mockResolvedValueOnce(response(302, "", { location }));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000))
      .rejects.toThrow(/non-public/i);
    expect(request).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it("rejects a hostname when any resolved address is private", async () => {
    const { request, lookup, requestJson } = setup();

    await expect(requestJson("https://private.example.com/domain/example.com", 2000))
      .rejects.toThrow(/non-public/i);
    expect(lookup).toHaveBeenCalledWith("private.example.com", { all: true, verbatim: true });
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses an HTTP redirect", async () => {
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(302, "", { location: "http://rdap.example.com/domain/example.com" }));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000))
      .rejects.toThrow(/https/i);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a non-default port", "https://rdap.example.com:8443/domain/example.com", /default HTTPS port/],
    ["credentials", "https://user:pass@rdap.example.com/domain/example.com", /credentials/],
    ["a decimal loopback host", "https://2130706433/domain/example.com", /non-public/],
    ["an octal loopback host", "https://0177.0.0.1/domain/example.com", /non-public/],
    ["a hex loopback host", "https://0x7f.0.0.1/domain/example.com", /non-public/],
    ["a trailing-dot loopback host", "https://127.0.0.1./domain/example.com", /non-public/],
    ["an unspecified IPv6 host", "https://[::]/domain/example.com", /non-public/],
  ])("refuses a redirect to %s", async (_label, location, message) => {
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(302, "", { location }));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000)).rejects.toThrow(message);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refuses a non-default port on the first request", async () => {
    const { request, requestJson } = setup();

    await expect(requestJson("https://rdap.example.com:8443/domain/example.com", 2000)).rejects.toThrow(/default HTTPS port/);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["text/html", { "content-type": "text/html" }],
    ["a missing content type", {}],
  ])("rejects a 200 response with %s", async (_label, headers) => {
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(200, "{\"objectClassName\":\"domain\"}", headers));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000)).rejects.toThrow(/content type/);
  });

  it.each(["application/rdap+json", "application/json; charset=utf-8", "Application/RDAP+JSON"])("accepts %s", async (contentType) => {
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(200, "{\"ok\":true}", { "content-type": contentType }));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000)).resolves.toEqual({ ok: true });
  });

  it("stops after following three redirects", async () => {
    const { request, requestJson } = setup();
    request
      .mockResolvedValueOnce(response(302, "", { location: "/redirect-1" }))
      .mockResolvedValueOnce(response(302, "", { location: "/redirect-2" }))
      .mockResolvedValueOnce(response(302, "", { location: "/redirect-3" }))
      .mockResolvedValueOnce(response(302, "", { location: "/redirect-4" }));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000))
      .rejects.toThrow("RDAP redirect limit exceeded");
    expect(request).toHaveBeenCalledTimes(4);
  });

  it("bounds streamed bodies when content-length is absent", async () => {
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(200, Readable.from([
      Buffer.alloc(1024 * 1024, 0x61),
      Buffer.from("x"),
    ])));

    await expect(requestJson("https://rdap.example.com/domain/example.com", 2000))
      .rejects.toThrow(/size limit/i);
  });

  it("does not include an HTML error body in a 500 result", async () => {
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(500, "<html>private proxy details</html>", { "content-type": "text/html" }));

    const result = await requestJson("https://rdap.example.com/domain/example.com", 2000).catch((error: Error) => error);

    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe("RDAP returned 500");
    expect((result as Error).message).not.toContain("private proxy details");
    expect(request.mock.calls[0][1].headers["user-agent"]).toMatch(/^maltego-mcp\//);
  });

  it("applies one overall deadline across the dispatch", async () => {
    vi.useFakeTimers();
    const { request, requestJson } = setup();
    request.mockImplementationOnce((_url, options: { signal: AbortSignal }) => new Promise((_resolve, reject) => {
      options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    const pending = requestJson("https://rdap.example.com/domain/example.com", 25);
    const rejection = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });

  it("applies the same overall deadline while reading the response body", async () => {
    vi.useFakeTimers();
    const { request, requestJson } = setup();
    request.mockResolvedValueOnce(response(200, new Readable({ read() {} })));
    const pending = requestJson("https://rdap.example.com/domain/example.com", 25);
    const rejection = expect(pending).rejects.toThrow(/timed out/i);
    await vi.advanceTimersByTimeAsync(25);
    await rejection;
  });
});
