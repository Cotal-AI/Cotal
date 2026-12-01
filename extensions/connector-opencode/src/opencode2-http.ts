/**
 * The OpenCode 2.x server's HTTP client types: an error answer as `plugin2.ts`'s `opencodeApi` throws
 * it, and that client's call shape.
 */
export class OpenCodeHttpError extends Error {
  constructor(
    readonly status: number,
    readonly tag: string | undefined,
    readonly field: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = "OpenCodeHttpError";
  }

  static async from(res: Response, path: string): Promise<OpenCodeHttpError> {
    const raw = await res.text().catch(() => "");
    let parsed: { _tag?: unknown; field?: unknown } = {};
    try { parsed = JSON.parse(raw) as typeof parsed; } catch {}
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const body = Buffer.from(raw).subarray(0, 2048).toString("utf8");
    return new OpenCodeHttpError(res.status, text(parsed._tag), text(parsed.field), `OpenCode HTTP ${res.status} ${res.statusText} for ${path}${body ? `: ${body}` : ""}`);
  }
}

/** The private server's authenticated HTTP API. */
export type OpenCodeApi = <T>(path: string, init?: RequestInit, timeoutMs?: number, maxJsonBytes?: number) => Promise<T>;

export function privateOpenCodeApi(serverUrl: string, serverAuth: string): OpenCodeApi {
  return async <T>(path: string, init?: RequestInit, timeoutMs = 10_000, maxJsonBytes?: number): Promise<T> => {
    const res = await fetch(`${serverUrl}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
      headers: { authorization: serverAuth, "content-type": "application/json", ...(init?.headers ?? {}) },
    });
    if (!res.ok) {
      if (maxJsonBytes === undefined) throw await OpenCodeHttpError.from(res, path);
      await res.body?.cancel().catch(() => undefined);
      throw new OpenCodeHttpError(res.status, undefined, undefined, `OpenCode HTTP ${res.status}`);
    }
    if (res.status === 204) return undefined as T;
    return (await (maxJsonBytes === undefined ? res.json() : boundedOpenCodeJson(res, maxJsonBytes))) as T;
  };
}

/** Read a bounded native JSON body. A large response is unavailable, not a truncated view. */
async function boundedOpenCodeJson(res: Response, maxBytes: number): Promise<unknown> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("OpenCode returned no JSON body");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("OpenCode returned too much JSON");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
