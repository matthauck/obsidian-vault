// HTTP transport over a small client interface, so the plugin can use
// Obsidian's requestUrl (no CORS, but base64 on mobile) for JSON and fetch
// (streams, needs CORS and HTTPS) for file bodies, and tests can use fetch.

import type { ChangesResponse, ErrorBody, Hello, PushRequest, PushResponse } from "./protocol";
import type { Transport } from "./types";

export interface HttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
}

export interface HttpResponse {
  status: number;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface HttpClient {
  /** Must throw (any error) when the server can't be reached at all. */
  request(req: HttpRequest): Promise<HttpResponse>;
}

/** The server could not be reached. */
export class OfflineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OfflineError";
  }
}

/** The server answered with an error. */
export class ServerError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = "ServerError";
  }
}

export class HttpTransport implements Transport {
  private base: string;

  constructor(
    baseUrl: string,
    private token: string,
    private json: HttpClient,
    private binary: HttpClient = json,
  ) {
    this.base = baseUrl.replace(/\/+$/, "") + "/api/v1";
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  private async send(client: HttpClient, req: HttpRequest): Promise<HttpResponse> {
    let resp: HttpResponse;
    try {
      resp = await client.request(req);
    } catch (e) {
      throw new OfflineError(`can't reach the server: ${(e as Error)?.message ?? e}`);
    }
    if (resp.status >= 400) {
      let body: ErrorBody = { error: "http_" + resp.status, message: `HTTP ${resp.status}` };
      try {
        body = JSON.parse(await resp.text());
      } catch {
        /* not JSON */
      }
      throw new ServerError(resp.status, body.error, body.message);
    }
    return resp;
  }

  private async getJson<T>(path: string): Promise<T> {
    const r = await this.send(this.json, { url: this.base + path, method: "GET", headers: this.headers() });
    return JSON.parse(await r.text()) as T;
  }

  private async postJson<T>(path: string, body: unknown): Promise<T> {
    const r = await this.send(this.json, {
      url: this.base + path,
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    return JSON.parse(await r.text()) as T;
  }

  hello(): Promise<Hello> {
    return this.getJson("/hello");
  }

  changes(since: string | null): Promise<ChangesResponse> {
    return this.getJson(since ? `/changes?since=${encodeURIComponent(since)}` : "/changes");
  }

  async downloadBlob(oid: string): Promise<ArrayBuffer> {
    const r = await this.send(this.binary, { url: `${this.base}/blob/${oid}`, method: "GET", headers: this.headers() });
    return r.arrayBuffer();
  }

  async downloadLfs(oid: string): Promise<ArrayBuffer> {
    const r = await this.send(this.binary, { url: `${this.base}/lfs/${oid}`, method: "GET", headers: this.headers() });
    return r.arrayBuffer();
  }

  async missing(sha256: string[]): Promise<string[]> {
    if (sha256.length === 0) return [];
    const r = await this.postJson<{ missing: string[] }>("/missing", { sha256 });
    return r.missing;
  }

  async upload(sha256: string, data: ArrayBuffer): Promise<void> {
    await this.send(this.binary, {
      url: `${this.base}/upload/${sha256}`,
      method: "PUT",
      headers: this.headers({ "Content-Type": "application/octet-stream" }),
      body: data,
    });
  }

  push(req: PushRequest): Promise<PushResponse> {
    return this.postJson("/push", req);
  }
}

/** HttpClient over the standard fetch API. */
export function fetchClient(fetchImpl: typeof fetch = fetch): HttpClient {
  return {
    async request(req) {
      const r = await fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body });
      return { status: r.status, text: () => r.text(), arrayBuffer: () => r.arrayBuffer() };
    },
  };
}
