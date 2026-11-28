import { describe, it, expect, vi } from "vitest";
import { resolveTxt } from "node:dns/promises";
import { asnLookup } from "../../../src/lookups/asn.js";

vi.mock("node:dns/promises", () => ({
  resolveTxt: vi.fn().mockImplementation((host: string) => {
    if (host === "1.2.0.192.origin.asn.cymru.com") {
      return Promise.resolve([["64496 | 192.0.2.0/24 | ZZ | TEST | 1992-12-01"]]);
    }
    if (host === "AS64496.asn.cymru.com") {
      return Promise.resolve([["64496 | ZZ | TEST | 2000-03-30 | TEST NETWORK"]]);
    }
    if (host === "1000000000000000000000008bd01002.origin6.asn.cymru.com") {
      return Promise.resolve([["64497 | 2001:db8::/32 | ZZ | TEST | 1992-12-01"]]);
    }
    if (host === "AS64497.asn.cymru.com") {
      return Promise.resolve([["64497 | ZZ | TEST | 2000-03-30 | TEST IPV6 NETWORK"]]);
    }
    return Promise.reject(new Error("NXDOMAIN"));
  })
}));

describe("asnLookup", () => {
  it("returns ASN, prefix, registry, org for an IPv4", async () => {
    const result = await asnLookup("192.0.2.1");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.asn).toBe(64496);
      expect(result.data.prefix).toBe("192.0.2.0/24");
      expect(result.data.country).toBe("ZZ");
      expect(result.data.registry).toBe("TEST");
      expect(result.data.organization).toMatch(/TEST NETWORK/);
    }
  });

  it("rejects non-IP input without issuing a DNS query", async () => {
    vi.mocked(resolveTxt).mockClear();
    const result = await asnLookup("example.com");
    expect(result).toEqual({ ok: false, error: "invalid IP address", retriable: false });
    expect(resolveTxt).not.toHaveBeenCalled();
  });

  it("looks up IPv6 using the nibble-reversed origin6 zone", async () => {
    const result = await asnLookup("2001:db8::1");
    expect(resolveTxt).toHaveBeenCalledWith("1000000000000000000000008bd01002.origin6.asn.cymru.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.asn).toBe(64497);
      expect(result.data.prefix).toBe("2001:db8::/32");
      expect(result.data.country).toBe("ZZ");
    }
  });

  it("reports an empty TXT answer as no ASN record", async () => {
    vi.mocked(resolveTxt).mockResolvedValueOnce([]);
    expect(await asnLookup("192.0.2.1")).toEqual({ ok: false, error: "no ASN record", retriable: false });
  });

  it("returns a retriable timeout when Team Cymru DNS hangs", async () => {
    vi.mocked(resolveTxt).mockImplementationOnce(() => new Promise(() => undefined));

    const result = await asnLookup("192.0.2.1", 1);

    expect(result).toEqual({
      ok: false,
      error: "asn lookup timed out after 1ms",
      retriable: true,
      retryAfterMs: 1,
    });
  });
});
