// HTTP transport over a small client interface, so the plugin can use
// Obsidian's requestUrl (no CORS, but base64 on mobile) for JSON and fetch
// (streams, needs CORS and HTTPS) for file bodies, and tests can use fetch.

import type { ChangesResponse, ErrorBody, Hello, KnownDates, PushRequest, PushResponse } from "./protocol";
import type { Transport } from "./types";

export interface HttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body?: string | ArrayBuffer;
  /** Aborted when the request takes too long. */
  signal?: AbortSignal;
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

// How long a request may take. Without a limit, one request that hangs (a
// VPN dropping, a laptop waking up) would block syncing until a restart.
const JSON_MS = 60_000;
const PUSH_MS = 300_000;
const BODY_MS = 120_000;
/** Slowest useful transfer, in bytes per ms (about 50 KB/s). */
const MIN_RATE = 50;
/** For downloads of unknown size. */
const UNKNOWN_BODY_MS = 600_000;

const bodyMs = (size?: number) => (size === undefined ? UNKNOWN_BODY_MS : BODY_MS + size / MIN_RATE);

export class HttpTransport implements Transport {
  private base: string;

  constructor(
    baseUrl: string,
    private token: string,
    private json: HttpClient,
    private binary: HttpClient = json,
    /** Scales every time limit (tests use a small one). */
    private timeScale = 1,
  ) {
    this.base = baseUrl.replace(/\/+$/, "") + "/api/v1";
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.token}`, ...extra };
  }

  /** Sends a request and reads the response, all within `ms`. */
  private async send<T>(client: HttpClient, req: HttpRequest, ms: number, read: (r: HttpResponse) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // (Raced as well as aborted: Obsidian's requestUrl can't be aborted.)
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("the request timed out"));
        abort.abort();
      }, ms * this.timeScale);
    });
    try {
      return await Promise.race([this.exchange(client, { ...req, signal: abort.signal }, read), late]);
    } catch (e) {
      if (e instanceof ServerError) throw e;
      throw new OfflineError(`can't reach the server: ${(e as Error)?.message ?? e}`);
    } finally {
      clearTimeout(timer);
    }
  }

  private async exchange<T>(client: HttpClient, req: HttpRequest, read: (r: HttpResponse) => Promise<T>): Promise<T> {
    const resp = await client.request(req);
    if (resp.status >= 400) {
      let body: ErrorBody = { error: "http_" + resp.status, message: `HTTP ${resp.status}` };
      try {
        body = JSON.parse(await resp.text());
      } catch {
        /* not JSON */
      }
      throw new ServerError(resp.status, body.error, body.message);
    }
    return read(resp);
  }

  private async getJson<T>(path: string): Promise<T> {
    const req: HttpRequest = { url: this.base + path, method: "GET", headers: this.headers() };
    return this.send(this.json, req, JSON_MS, async (r) => JSON.parse(await r.text()) as T);
  }

  private async postJson<T>(path: string, body: unknown, ms = JSON_MS): Promise<T> {
    const req: HttpRequest = {
      url: this.base + path,
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    };
    return this.send(this.json, req, ms, async (r) => JSON.parse(await r.text()) as T);
  }

  hello(): Promise<Hello> {
    return this.getJson("/hello");
  }

  changes(since: string | null): Promise<ChangesResponse> {
    return this.getJson(since ? `/changes?since=${encodeURIComponent(since)}` : "/changes");
  }

  private download(path: string, size?: number): Promise<ArrayBuffer> {
    const req: HttpRequest = { url: this.base + path, method: "GET", headers: this.headers() };
    return this.send(this.binary, req, bodyMs(size), (r) => r.arrayBuffer());
  }

  downloadBlob(oid: string, size?: number): Promise<ArrayBuffer> {
    return this.download(`/blob/${oid}`, size);
  }

  downloadLfs(oid: string, size?: number): Promise<ArrayBuffer> {
    return this.download(`/lfs/${oid}`, size);
  }

  async missing(sha256: string[]): Promise<string[]> {
    if (sha256.length === 0) return [];
    const r = await this.postJson<{ missing: string[] }>("/missing", { sha256 });
    return r.missing;
  }

  async upload(sha256: string, data: ArrayBuffer): Promise<void> {
    const req: HttpRequest = {
      url: `${this.base}/upload/${sha256}`,
      method: "PUT",
      headers: this.headers({ "Content-Type": "application/octet-stream" }),
      body: data,
    };
    await this.send(this.binary, req, bodyMs(data.byteLength), async () => undefined);
  }

  push(req: PushRequest): Promise<PushResponse> {
    return this.postJson("/push", req, PUSH_MS);
  }

  async fillDates(files: KnownDates[]): Promise<void> {
    await this.postJson("/dates", { files });
  }

  async pushResult(id: string): Promise<PushResponse | null> {
    try {
      return await this.getJson<PushResponse>(`/push/${id}`);
    } catch (e) {
      if (e instanceof ServerError && e.status === 404) return null;
      throw e;
    }
  }
}

/** HttpClient over the standard fetch API. */
export function fetchClient(fetchImpl: typeof fetch = fetch): HttpClient {
  return {
    async request(req) {
      const r = await fetchImpl(req.url, { method: req.method, headers: req.headers, body: req.body, signal: req.signal });
      return { status: r.status, text: () => r.text(), arrayBuffer: () => r.arrayBuffer() };
    },
  };
}
