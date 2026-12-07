import { hardenResponse } from "../../src/utils/response-hardening";
import { createB2McpFetchHandler } from "../../src/http-fetch-handler";
import { createServerlessAdapterRuntime } from "../../src/serverless-adapter-runtime";

describe("hardenResponse", () => {
  it("applies the defaults and preserves status, statusText, and body", async () => {
    const hardened = hardenResponse(
      new Response("<b>x</b>", {
        status: 418,
        statusText: "Teapot",
        headers: { "Content-Type": "text/html" },
      }),
    );

    expect(hardened.status).toBe(418);
    expect(hardened.statusText).toBe("Teapot");
    expect(await hardened.text()).toBe("<b>x</b>");
    expect(hardened.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(hardened.headers.get("x-content-type-options")).toBe("nosniff");
    expect(hardened.headers.get("content-security-policy")).toBe(
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it.each(["image/svg+xml", "text/xml", "application/xml", "application/json, text/html"])(
    "downgrades %s to plain text",
    (type) => {
      const hardened = hardenResponse(new Response("<x/>", { headers: { "Content-Type": type } }));

      expect(hardened.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    },
  );

  it("labels a body without a content type as plain text", () => {
    const hardened = hardenResponse(new Response(new Uint8Array([1])));

    expect(hardened.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("is idempotent", () => {
    const once = hardenResponse(new Response("{}", { headers: { "Content-Type": "text/html" } }));
    const twice = hardenResponse(once);

    expect([...twice.headers]).toEqual([...once.headers]);
  });
});

describe("shared pipeline hardening", () => {
  it("hardens responses from the fetch handler, which both transports share", async () => {
    const handler = createB2McpFetchHandler({ idleSweepMode: "request" });
    try {
      const response = await handler.fetch(new Request("http://localhost/nope"));

      expect(response.status).toBe(404);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
    } finally {
      await handler.close();
    }
  });

  describe("serverless wrappers", () => {
    function expectHardened(response: Response): void {
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-security-policy")).toContain("form-action 'none'");
    }

    function makeRuntime(validate: () => void) {
      return createServerlessAdapterRuntime({
        createHandlerOptions: { idleSweepMode: "request" },
        validateStaticConfiguration: validate,
      } as never);
    }

    const notConfigured = () => {
      throw new Error("not configured");
    };

    it.each([
      [
        "protectedResourceMetadataFetch",
        (r: ReturnType<typeof makeRuntime>) => r.protectedResourceMetadataFetch(),
      ],
      [
        "authorizationServerMetadataFetch",
        (r: ReturnType<typeof makeRuntime>) => r.authorizationServerMetadataFetch(),
      ],
      [
        "healthFetch",
        (r: ReturnType<typeof makeRuntime>) =>
          r.healthFetch(new Request("http://localhost/health")),
      ],
      [
        "mcpFetch (serverless-owned rejection)",
        (r: ReturnType<typeof makeRuntime>) =>
          r.mcpFetch(new Request("http://localhost/mcp", { method: "PUT" }), {}),
      ],
    ])("hardens %s", async (_name, call) => {
      const runtime = makeRuntime(notConfigured);
      try {
        expectHardened(await call(runtime));
      } finally {
        await runtime.closeForTests();
      }
    });
  });
});
