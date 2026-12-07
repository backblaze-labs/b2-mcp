import { EventEmitter } from "events";
import { PassThrough } from "stream";
import { ReadableStream } from "node:stream/web";
import type * as http from "http";
import { createVercelNodeHandler, vercelClientAddress } from "../../deploy/vercel/node-function";
import { logger } from "../../src/utils/logger";
import { writeWebResponse } from "../../src/utils/node-web-bridge";

const savedEnv = { ...process.env };

class FakeServerResponse extends EventEmitter {
  destroyed = false;
  headersSent = false;
  statusCode = 0;
  headers: http.OutgoingHttpHeaders = {};
  chunks: Uint8Array[] = [];
  writeReturns: boolean[] = [];
  writeHead = vi.fn((status: number, headers: http.OutgoingHttpHeaders) => {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  });
  write = vi.fn((chunk: Uint8Array) => {
    this.chunks.push(chunk);
    return this.writeReturns.shift() ?? true;
  });
  end = vi.fn(() => {
    this.emit("finish");
    return this;
  });
  destroy = vi.fn((error?: Error) => {
    this.destroyed = true;
    this.emit("error", error ?? new Error("destroyed"));
    return this;
  });
}

function textStream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function fakeRequest(): http.IncomingMessage {
  const req = new PassThrough() as unknown as http.IncomingMessage;
  req.method = "GET";
  req.url = "/mcp?token=ignored";
  req.headers = { host: "mcp.example.com" };
  Object.defineProperty(req, "socket", {
    value: { remoteAddress: "198.51.100.10" },
  });
  return req;
}

describe("Node Web bridge", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...savedEnv };
  });

  it("waits for drain when ServerResponse applies backpressure", async () => {
    const res = new FakeServerResponse();
    res.writeReturns = [false, true];
    const response = new Response(textStream(["a", "b"]));

    const pending = writeWebResponse(
      response,
      res as unknown as http.ServerResponse,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(res.write).toHaveBeenCalledTimes(1));
    expect(res.end).not.toHaveBeenCalled();

    res.emit("drain");
    await pending;

    expect(res.write).toHaveBeenCalledTimes(2);
    expect(res.end).toHaveBeenCalledTimes(1);
  });

  describe("response header hardening", () => {
    async function writtenHeaders(response: Response): Promise<http.OutgoingHttpHeaders> {
      const res = new FakeServerResponse();
      await writeWebResponse(
        response,
        res as unknown as http.ServerResponse,
        new AbortController().signal,
      );
      return res.headers;
    }

    it("adds nosniff and a restrictive CSP to JSON responses", async () => {
      const headers = await writtenHeaders(
        new Response("{}", { headers: { "Content-Type": "application/json" } }),
      );

      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["content-security-policy"]).toBe(
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      expect(headers["content-type"]).toBe("application/json");
    });

    it("keeps a CSP chosen by the route", async () => {
      const headers = await writtenHeaders(
        new Response("{}", {
          headers: { "Content-Type": "application/json", "Content-Security-Policy": "sandbox" },
        }),
      );

      expect(headers["content-security-policy"]).toBe("sandbox");
    });

    it.each(["text/html", "text/html; charset=utf-8", "TEXT/HTML", "application/xhtml+xml"])(
      "downgrades %s to plain text",
      async (type) => {
        const headers = await writtenHeaders(
          new Response("<script>alert(1)</script>", { headers: { "Content-Type": type } }),
        );

        expect(headers["content-type"]).toBe("text/plain; charset=utf-8");
        expect(headers["x-content-type-options"]).toBe("nosniff");
      },
    );

    it.each([
      "application/json, text/html",
      "text/html, application/json",
      "application/json; charset=utf-8,  TEXT/HTML ; charset=utf-8",
    ])("downgrades the multi-valued content type %s", async (type) => {
      const headers = new Headers();
      for (const value of type.split(",")) headers.append("Content-Type", value);
      const written = await writtenHeaders(new Response("<form></form>", { headers }));

      expect(written["content-type"]).toBe("text/plain; charset=utf-8");
    });

    it.each(["image/svg+xml", "text/xml", "application/xml"])(
      "downgrades %s to plain text",
      async (type) => {
        const headers = await writtenHeaders(
          new Response("<svg/>", { headers: { "Content-Type": type } }),
        );

        expect(headers["content-type"]).toBe("text/plain; charset=utf-8");
      },
    );

    it("labels a streamed body with no content type as plain text", async () => {
      const headers = await writtenHeaders(new Response(textStream(["{}"])));

      expect(headers["content-type"]).toBe("text/plain; charset=utf-8");
    });

    it("does not invent a content type for a bodyless response", async () => {
      const headers = await writtenHeaders(new Response(null, { status: 204 }));

      expect(headers["content-type"]).toBeUndefined();
      expect(headers["x-content-type-options"]).toBe("nosniff");
    });

    it("leaves event streams untouched apart from the security headers", async () => {
      const headers = await writtenHeaders(
        new Response(textStream(["data: x\n\n"]), {
          headers: { "Content-Type": "text/event-stream" },
        }),
      );

      expect(headers["content-type"]).toBe("text/event-stream");
    });
  });

  it("cancels the upstream response body when the client aborts", async () => {
    let cancelled = false;
    const res = new FakeServerResponse();
    res.writeReturns = [false];
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode("chunk"));
      },
      cancel() {
        cancelled = true;
      },
    });

    const pending = writeWebResponse(
      new Response(body),
      res as unknown as http.ServerResponse,
      controller.signal,
    );
    await vi.waitFor(() => expect(res.write).toHaveBeenCalledTimes(1));

    controller.abort();
    await pending;

    expect(cancelled).toBe(true);
    expect(res.end).not.toHaveBeenCalled();
  });

  it("logs redacted diagnostics for unexpected Vercel handler failures", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const res = new FakeServerResponse();
    const handler = createVercelNodeHandler(() => {
      throw new Error("Authorization: Bearer secret-token-value");
    });

    await handler(fakeRequest(), res as unknown as http.ServerResponse);

    expect(res.statusCode).toBe(500);
    expect(res.headers?.["x-content-type-options"]).toBe("nosniff");
    expect(res.headers?.["content-security-policy"]).toContain("form-action 'none'");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        method: "GET",
        path: "/mcp",
        headersSent: false,
        aborted: false,
        errorName: "Error",
      }),
      "vercel.http.failed",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret-token-value");
  });

  it("passes the trusted Vercel forwarded client address to the route", async () => {
    process.env = { ...savedEnv, VERCEL: "1" };
    const req = fakeRequest();
    req.headers = {
      host: "mcp.example.com",
      "x-forwarded-for": "203.0.113.77, 198.51.100.1",
    };
    const res = new FakeServerResponse();
    const route = vi.fn(() => new Response("ok"));
    const handler = createVercelNodeHandler(route);

    await handler(req, res as unknown as http.ServerResponse);

    expect(route).toHaveBeenCalledWith(
      expect.any(Request),
      expect.objectContaining({ remoteAddress: "203.0.113.77" }),
    );
  });

  it("prefers x-vercel-forwarded-for over generic forwarded headers", () => {
    process.env = { ...savedEnv, VERCEL: "1" };
    expect(
      vercelClientAddress({
        "x-vercel-forwarded-for": "2001:db8::1",
        "x-forwarded-for": "203.0.113.77, 198.51.100.1",
        "x-real-ip": "198.51.100.2",
      }),
    ).toBe("2001:db8::1");
  });
});
