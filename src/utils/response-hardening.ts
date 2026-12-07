/**
 * Defense-in-depth security headers for every HTTP response the server emits.
 *
 * @packageDocumentation
 */

const ACTIVE_CONTENT_ESSENCES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
]);

/**
 * Report whether any value in a (possibly joined) `Content-Type` header is HTML, SVG, or XML.
 *
 * @remarks
 * `Headers.get()` joins repeated values with `, `, and browsers resolve a
 * multi-valued type to the last valid one, so every value is evaluated rather
 * than only the first.
 */
function declaresActiveContent(contentType: string): boolean {
  return contentType.split(",").some((value) => {
    const essence = value.split(";")[0]?.trim().toLowerCase() ?? "";
    return ACTIVE_CONTENT_ESSENCES.has(essence);
  });
}

/**
 * Apply defense-in-depth headers to a response's headers.
 *
 * @remarks
 * Every route is an API endpoint that returns JSON or an event stream, never a
 * rendered page. These defaults make that hold even if a future route returns
 * request-derived text: browsers may not sniff the body into another type, any
 * HTML, SVG, or XML content type (including inside a multi-valued header) is downgraded to
 * plain text, a body without a content type is labelled plain text, and a
 * restrictive CSP is set unless the route chose its own.
 *
 * @param response - Fetch response produced by the shared HTTP pipeline.
 *
 * @returns A fresh, mutable `Headers` instance with the defaults applied.
 */
export function hardenResponseHeaders(response: Response): Headers {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  if (!headers.has("content-security-policy")) {
    headers.set(
      "content-security-policy",
      "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  }
  const contentType = headers.get("content-type");
  if (contentType === null) {
    if (response.body !== null) headers.set("content-type", "text/plain; charset=utf-8");
  } else if (declaresActiveContent(contentType)) {
    headers.set("content-type", "text/plain; charset=utf-8");
  }
  return headers;
}

/**
 * Return a response whose headers carry the hardening defaults.
 *
 * @remarks
 * The body stream, status, and status text are preserved. Applying this more
 * than once is idempotent, so transport layers may harden again at write time.
 *
 * @param response - Response to harden.
 *
 * @returns Response with hardened headers sharing the original body stream.
 */
export function hardenResponse(response: Response): Response {
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: hardenResponseHeaders(response),
  });
}
