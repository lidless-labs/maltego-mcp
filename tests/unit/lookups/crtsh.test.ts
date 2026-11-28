import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { MAX_LIMIT } from "../../../src/lookups/crtsh.js";
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher, Dispatcher, errors } from "undici";
import { crtshLookup } from "../../../src/lookups/crtsh.js";

let originalDispatcher: Dispatcher;
let mockAgent: MockAgent;

beforeEach(() => {
  originalDispatcher = getGlobalDispatcher();
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  setGlobalDispatcher(mockAgent);
});

afterEach(async () => {
  await mockAgent.close();
  setGlobalDispatcher(originalDispatcher);
});

describe("crtshLookup", () => {
  it("parses cert entries for a domain", async () => {
    const fixture = await readFile(
      resolve(__dirname, "../../../fixtures/responses/crtsh-example.com.json"),
      "utf8"
    );
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, fixture, { headers: { "content-type": "application/json" } });

    const result = await crtshLookup("example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.certs).toHaveLength(1);
      expect(result.data.certs[0].commonName).toBe("www.example.com");
      expect(result.data.certs[0].sans).toContain("*.example.com");
      expect(result.data.certs[0].sans).toContain("example.com");
    }
  });

  it("returns retriable error on 429", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(429, "", { headers: { "retry-after": "60" } });

    const result = await crtshLookup("example.com");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.retriable).toBe(true);
      expect(result.retryAfterMs).toBe(60_000);
    }
  });

  it("destroys unread response bodies on non-2xx responses", async () => {
    const destroySpy = vi.spyOn(Readable.prototype, "destroy");
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(404, "not found");

    try {
      const result = await crtshLookup("example.com");
      expect(result).toEqual({ ok: false, error: "crt.sh returned 404", retriable: false });
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      destroySpy.mockRestore();
    }
  });

  it("forwards timeoutMs to undici request options", async () => {
    let requestTimeouts: Pick<Dispatcher.DispatchOptions, "headersTimeout" | "bodyTimeout"> | undefined;
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(
        200,
        (opts) => {
          const dispatchOpts = opts as Dispatcher.DispatchOptions;
          requestTimeouts = {
            headersTimeout: dispatchOpts.headersTimeout,
            bodyTimeout: dispatchOpts.bodyTimeout,
          };
          return "[]";
        },
        { headers: { "content-type": "application/json" } },
      );

    await crtshLookup("example.com", 7777);

    expect(requestTimeouts?.headersTimeout).toBe(7777);
    expect(requestTimeouts?.bodyTimeout).toBe(7777);
  });

  it("uses the default lookup timeout when timeoutMs is omitted", async () => {
    let requestTimeouts: Pick<Dispatcher.DispatchOptions, "headersTimeout" | "bodyTimeout"> | undefined;
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(
        200,
        (opts) => {
          const dispatchOpts = opts as Dispatcher.DispatchOptions;
          requestTimeouts = {
            headersTimeout: dispatchOpts.headersTimeout,
            bodyTimeout: dispatchOpts.bodyTimeout,
          };
          return "[]";
        },
        { headers: { "content-type": "application/json" } },
      );

    await crtshLookup("example.com");

    expect(requestTimeouts?.headersTimeout).toBe(30_000);
    expect(requestTimeouts?.bodyTimeout).toBe(30_000);
  });

  it("maps undici HeadersTimeoutError to a retriable lookup error", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .replyWithError(new errors.HeadersTimeoutError());

    const result = await crtshLookup("example.com", 50);

    expect(result).toEqual({
      ok: false,
      error: "crt.sh request failed: Headers Timeout Error",
      retriable: true,
    });
  });

  it("maps undici BodyTimeoutError to a retriable lookup error", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .replyWithError(new errors.BodyTimeoutError());

    const result = await crtshLookup("example.com", 50);

    expect(result).toEqual({
      ok: false,
      error: "crt.sh request failed: Body Timeout Error",
      retriable: true,
    });
  });

  it("maps undici ConnectTimeoutError to a retriable lookup error", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .replyWithError(new errors.ConnectTimeoutError());

    const result = await crtshLookup("example.com", 50);

    expect(result).toEqual({
      ok: false,
      error: "crt.sh request failed: Connect Timeout Error",
      retriable: true,
    });
  });

  it("maps undici RequestAbortedError to a retriable lookup error", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .replyWithError(new errors.RequestAbortedError());

    const result = await crtshLookup("example.com");

    expect(result).toEqual({
      ok: false,
      error: "crt.sh request failed: Request aborted",
      retriable: true,
    });
  });

  it("does not forward an AbortSignal to undici request options", async () => {
    let requestSignal: Dispatcher.RequestOptions["signal"] | undefined;
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(
        200,
        (opts) => {
          requestSignal = (opts as Dispatcher.RequestOptions).signal;
          return "[]";
        },
        { headers: { "content-type": "application/json" } },
      );

    await crtshLookup("example.com");

    expect(requestSignal).toBeUndefined();
  });

  it("maps transport errors to retriable lookup errors", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .replyWithError(new Error("connect ECONNREFUSED 127.0.0.1:443"));

    const result = await crtshLookup("example.com");

    expect(result).toEqual({
      ok: false,
      error: "crt.sh request failed: connect ECONNREFUSED 127.0.0.1:443",
      retriable: true,
    });
  });

  it("uses timeoutMs as retryAfterMs when rate limited without retry-after", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(429, "");

    const result = await crtshLookup("example.com", 1234);

    expect(result).toEqual({
      ok: false,
      error: "crt.sh rate limited",
      retriable: true,
      retryAfterMs: 1234,
    });
  });

  it("returns a non-retriable error for client HTTP failures", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(404, "not found");

    const result = await crtshLookup("example.com");

    expect(result).toEqual({
      ok: false,
      error: "crt.sh returned 404",
      retriable: false,
    });
  });

  it("returns a non-retriable error for HTTP 400", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(400, "bad request");

    const result = await crtshLookup("example.com");

    expect(result).toEqual({
      ok: false,
      error: "crt.sh returned 400",
      retriable: false,
    });
  });

  it("returns a retriable error for server HTTP failures", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(503, "service unavailable");

    const result = await crtshLookup("example.com");

    expect(result).toEqual({
      ok: false,
      error: "crt.sh returned 503",
      retriable: true,
    });
  });

  it("returns a retriable error for HTTP 500", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(500, "internal server error");

    const result = await crtshLookup("example.com");

    expect(result).toEqual({
      ok: false,
      error: "crt.sh returned 500",
      retriable: true,
    });
  });

  it.each([
    ["HTML", "<html>busy</html>"],
    ["empty", ""],
    ["truncated JSON", '[{"id":1'],
  ])("returns a retriable error for a 200 %s body without echoing it", async (_label, body) => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, body, { headers: { "content-type": "application/json" } });

    await expect(crtshLookup("example.com")).resolves.toEqual({
      ok: false,
      error: "crt.sh returned invalid JSON",
      retriable: true,
    });
  });

  it("returns a retriable error when JSON is not an array", async () => {
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify({ error: "busy" }));

    await expect(crtshLookup("example.com")).resolves.toEqual({
      ok: false,
      error: "crt.sh returned an invalid response",
      retriable: true,
    });
  });

  it("returns a retriable request error and destroys the body after a stream read failure", async () => {
    class StreamErrorDispatcher extends Dispatcher {
      dispatch(_options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandlers): boolean {
        handler.onConnect?.(() => {});
        handler.onHeaders?.(
          200,
          [Buffer.from("content-type"), Buffer.from("application/json")],
          () => {},
          "OK",
        );
        setImmediate(() => handler.onError?.(new Error("body stream interrupted")));
        return true;
      }
    }

    const dispatcher = new StreamErrorDispatcher();
    setGlobalDispatcher(dispatcher);
    const destroySpy = vi.spyOn(Readable.prototype, "destroy");
    try {
      await expect(crtshLookup("example.com")).resolves.toEqual({
        ok: false,
        error: "crt.sh request failed: body stream interrupted",
        retriable: true,
      });
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      destroySpy.mockRestore();
      setGlobalDispatcher(mockAgent);
    }
  });

  it("skips rows missing required fields while preserving valid rows", async () => {
    const rows = [
      { id: 1, common_name: "valid.example.com", issuer_name: "Issuer", name_value: "valid.example.com", not_before: "", not_after: "", serial_number: "1", entry_timestamp: "2025-01-01T00:00:00" },
      { id: 2, common_name: "missing-time.example.com", issuer_name: "Issuer", name_value: "missing-time.example.com", not_before: "", not_after: "", serial_number: "2", entry_timestamp: null },
      { id: 3, common_name: "invalid-time.example.com", issuer_name: "Issuer", name_value: "invalid-time.example.com", not_before: "", not_after: "", serial_number: "3", entry_timestamp: "not-a-date" },
      { id: 4, common_name: "missing-names.example.com", issuer_name: "Issuer", name_value: null, not_before: "", not_after: "", serial_number: "4", entry_timestamp: "2025-01-02T00:00:00" },
      { id: "5", common_name: "invalid-id.example.com", issuer_name: "Issuer", name_value: "invalid-id.example.com", not_before: "", not_after: "", serial_number: "5", entry_timestamp: "2025-01-03T00:00:00" },
      { common_name: "missing-id.example.com", issuer_name: "Issuer", name_value: "missing-id.example.com", not_before: "", not_after: "", serial_number: "6", entry_timestamp: "2025-01-04T00:00:00" },
    ];
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.total).toBe(1);
      expect(result.data.certs.map(({ id }) => id)).toEqual([1]);
    }
  });

  it("normalizes nullable certificate string fields to empty strings", async () => {
    const rows = [{
      id: 1,
      common_name: null,
      issuer_name: null,
      name_value: "nullable.example.com",
      not_before: null,
      not_after: null,
      serial_number: null,
      entry_timestamp: "2025-01-01T00:00:00",
    }];
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.certs[0]).toMatchObject({
        commonName: "",
        issuer: "",
        notBefore: "",
        notAfter: "",
        serialNumber: "",
      });
    }
  });

  it("rejects a response whose content-length exceeds the body cap", async () => {
    const destroySpy = vi.spyOn(Readable.prototype, "destroy");
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, "[]", { headers: { "content-length": String(10 * 1024 * 1024 + 1) } });

    try {
      await expect(crtshLookup("example.com")).resolves.toEqual({
        ok: false,
        error: "crt.sh response exceeded size limit",
        retriable: true,
      });
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      destroySpy.mockRestore();
    }
  });

  it("enforces the body cap while streaming even when content-length is small", async () => {
    const oversizedBody = Buffer.alloc(10 * 1024 * 1024 + 1, 32);
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, oversizedBody, { headers: { "content-type": "application/json", "content-length": "1" } });

    const destroySpy = vi.spyOn(Readable.prototype, "destroy");
    try {
      await expect(crtshLookup("example.com")).resolves.toEqual({
        ok: false,
        error: "crt.sh response exceeded size limit",
        retriable: true,
      });
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      destroySpy.mockRestore();
    }
  });

  it("deduplicates certificate ids and keeps the newest entry", async () => {
    const rows = [
      { id: 1, common_name: "old.example.com", issuer_name: "Issuer", name_value: "old.example.com", not_before: "", not_after: "", serial_number: "1", entry_timestamp: "2024-01-01T00:00:00" },
      { id: 1, common_name: "new.example.com", issuer_name: "Issuer", name_value: "new.example.com", not_before: "", not_after: "", serial_number: "1", entry_timestamp: "2025-01-01T00:00:00" },
      { id: 2, common_name: "second.example.com", issuer_name: "Issuer", name_value: "second.example.com", not_before: "", not_after: "", serial_number: "2", entry_timestamp: "2023-01-01T00:00:00" },
    ];
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.total).toBe(2);
      expect(result.data.certs.map(({ id }) => id)).toEqual([1, 2]);
      expect(result.data.certs[0].commonName).toBe("new.example.com");
      expect(result.data.truncated).toBe(false);
    }
  });

  it("sorts newest first and caps the default result at 200", async () => {
    const rows = Array.from({ length: 2000 }, (_, index) => {
      const day = String(index % 28 + 1).padStart(2, "0");
      return {
        id: index + 1,
        common_name: `host-${index + 1}.example.com`,
        issuer_name: "Issuer",
        name_value: `host-${index + 1}.example.com`,
        not_before: "",
        not_after: "",
        serial_number: String(index + 1),
        entry_timestamp: `2025-01-${day}T00:00:00`,
      };
    });
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com");
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.certs).toHaveLength(200);
      expect(result.data.total).toBe(2000);
      expect(result.data.truncated).toBe(true);
      expect(result.data.certs[0].entryTimestamp).toBe("2025-01-28T00:00:00");
    }
  });

  it("honors an explicit limit up to the supported maximum", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      id: index + 1, common_name: `host-${index + 1}.example.com`, issuer_name: "Issuer",
      name_value: `host-${index + 1}.example.com`, not_before: "", not_after: "",
      serial_number: String(index + 1), entry_timestamp: `2025-01-0${5 - index}T00:00:00`,
    }));
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com", 30_000, 2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.certs).toHaveLength(2);
      expect(result.data.total).toBe(5);
      expect(result.data.truncated).toBe(true);
    }
  });

  it("clamps limits above the supported maximum", async () => {
    const rows = Array.from({ length: MAX_LIMIT + 5 }, (_, index) => ({
      id: index + 1, common_name: `host-${index + 1}.example.com`, issuer_name: "Issuer",
      name_value: `host-${index + 1}.example.com`, not_before: "", not_after: "",
      serial_number: String(index + 1), entry_timestamp: `2025-01-01T00:${String(index % 60).padStart(2, "0")}:00`,
    }));
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com", 30_000, 2000);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.certs).toHaveLength(MAX_LIMIT);
      expect(result.data.total).toBe(MAX_LIMIT + 5);
      expect(result.data.truncated).toBe(true);
    }
  });

  it("uses the default when the requested limit is NaN", async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({
      id: index + 1, common_name: `host-${index + 1}.example.com`, issuer_name: "Issuer",
      name_value: `host-${index + 1}.example.com`, not_before: "", not_after: "",
      serial_number: String(index + 1), entry_timestamp: "2025-01-01T00:00:00",
    }));
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com", 30_000, Number.NaN);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.certs).toHaveLength(200);
  });

  it.each([[0, 1], [2.9, 2]])("normalizes requested limit %s to %s", async (requestedLimit, expectedCount) => {
    const rows = Array.from({ length: 3 }, (_, index) => ({
      id: index + 1, common_name: `host-${index + 1}.example.com`, issuer_name: "Issuer",
      name_value: `host-${index + 1}.example.com`, not_before: "", not_after: "",
      serial_number: String(index + 1), entry_timestamp: `2025-01-0${index + 1}T00:00:00`,
    }));
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com", 30_000, requestedLimit);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.certs).toHaveLength(expectedCount);
  });

  it("does not mark an exact-limit result truncated", async () => {
    const rows = Array.from({ length: 2 }, (_, index) => ({
      id: index + 1, common_name: `host-${index + 1}.example.com`, issuer_name: "Issuer",
      name_value: `host-${index + 1}.example.com`, not_before: "", not_after: "",
      serial_number: String(index + 1), entry_timestamp: `2025-01-0${index + 1}T00:00:00`,
    }));
    mockAgent
      .get("https://crt.sh")
      .intercept({ path: "/?q=example.com&output=json" })
      .reply(200, JSON.stringify(rows));

    const result = await crtshLookup("example.com", 30_000, 2);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.certs).toHaveLength(2);
      expect(result.data.total).toBe(2);
      expect(result.data.truncated).toBe(false);
    }
  });
});
