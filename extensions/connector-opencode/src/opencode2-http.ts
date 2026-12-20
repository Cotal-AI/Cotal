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
    readonly kind?: string,
  ) {
    super(message);
    this.name = "OpenCodeHttpError";
  }

  static async from(res: Response, path: string): Promise<OpenCodeHttpError> {
    const raw = await res.text().catch(() => "");
    let parsed: { _tag?: unknown; field?: unknown; kind?: unknown } = {};
    try { parsed = JSON.parse(raw) as typeof parsed; } catch {}
    const text = (v: unknown) => (typeof v === "string" ? v : undefined);
    const body = Buffer.from(raw).subarray(0, 2048).toString("utf8");
    return new OpenCodeHttpError(res.status, text(parsed._tag), text(parsed.field), `OpenCode HTTP ${res.status} ${res.statusText} for ${path}${body ? `: ${body}` : ""}`, text(parsed.kind));
  }
}

/** OpenCode answered with `status`, and its body could not be read or decoded. The status is an
 *  answer even though the body is lost. */
export class OpenCodeBodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "OpenCodeBodyError";
  }
}

/** The private server's authenticated HTTP API. `onStatus` is told the reply's status as soon as its
 *  headers arrive, before the body is read. */
export type OpenCodeApi = <T>(path: string, init?: RequestInit, timeoutMs?: number, maxJsonBytes?: number, onStatus?: (status: number) => void) => Promise<T>;

export function privateOpenCodeApi(serverUrl: string, serverAuth: string): OpenCodeApi {
  return async <T>(path: string, init?: RequestInit, timeoutMs = 10_000, maxJsonBytes?: number, onStatus?: (status: number) => void): Promise<T> => {
    const res = await request(serverUrl, serverAuth, path, init, timeoutMs);
    onStatus?.(res.status);
    if (!res.ok) {
      if (maxJsonBytes === undefined) throw await OpenCodeHttpError.from(res, path);
      await res.body?.cancel().catch(() => undefined);
      throw new OpenCodeHttpError(res.status, undefined, undefined, `OpenCode HTTP ${res.status}`);
    }
    if (res.status === 204) return undefined as T;
    try {
      return (maxJsonBytes === undefined ? await res.json() : JSON.parse((await boundedBody(res, maxJsonBytes)).toString("utf8"))) as T;
    } catch (error) {
      throw new OpenCodeBodyError(res.status, `OpenCode HTTP ${res.status} for ${path}: the body could not be read: ${(error as Error).message}`);
    }
  };
}

function request(serverUrl: string, serverAuth: string, path: string, init?: RequestInit, timeoutMs = 10_000) {
  return fetch(`${serverUrl}${path}`, {
    ...init,
    signal: init?.signal ?? AbortSignal.timeout(timeoutMs),
    headers: { authorization: serverAuth, "content-type": "application/json", ...(init?.headers ?? {}) },
  });
}

/** Read the native export as bytes so its revision hashes the same payload the caller receives. */
export async function readOpenCodeExport(serverUrl: string, serverAuth: string, id: string, signal: AbortSignal, maxBytes: number): Promise<Buffer> {
  const res = await request(serverUrl, serverAuth, `/api/experimental/session/${encodeURIComponent(id)}/export`, { redirect: "error", signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new OpenCodeHttpError(res.status, undefined, undefined, `OpenCode HTTP ${res.status}`);
  }
  return boundedBody(res, maxBytes);
}

/** A large native response is unavailable, not a truncated view. */
async function boundedBody(res: Response, maxBytes: number): Promise<Buffer> {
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
  return Buffer.concat(chunks, bytes);
}
