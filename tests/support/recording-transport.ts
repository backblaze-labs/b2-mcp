import type { HttpRequest, HttpResponse, HttpTransport } from "@backblaze-labs/b2-sdk";
import { b2EndpointName, requestJson } from "./sdk-test-helpers";

/** One native B2 request as it left the MCP server: the endpoint name and its parsed JSON body. */
export interface RecordedB2Request {
  endpoint: string;
  body: Record<string, unknown>;
}

/**
 * Wraps a real transport (typically the standalone simulator's) and records
 * every request's endpoint and JSON body before forwarding it unchanged, so
 * tests can pin the exact wire bodies while replies come from the server.
 */
export class RecordingHttpTransport implements HttpTransport {
  readonly requests: RecordedB2Request[] = [];

  constructor(private readonly inner: HttpTransport) {}

  async send(request: HttpRequest): Promise<HttpResponse> {
    this.requests.push({ endpoint: b2EndpointName(request), body: requestJson(request) });
    return this.inner.send(request);
  }

  requestsFor(endpoint: string): RecordedB2Request[] {
    return this.requests.filter((request) => request.endpoint === endpoint);
  }
}
