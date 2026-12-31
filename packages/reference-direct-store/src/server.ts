/**
 * The reference store's object server: plain HTTP on loopback, objects in a temp directory. It is a
 * test double and nothing else. It exists so the direct artifact path is tested against a store that
 * really enforces the rules the daemon relies on; it is not a store for operators.
 *
 * A link is signed with an HMAC over its method, key, expiry and, for an upload, the declared SHA-256,
 * length and content type. The server checks the signature, refuses an expired or edited link, takes
 * an upload only if the body's SHA-256 and length are the signed ones, and only if the key is new
 * (create-only: 412). It computes every stored object's SHA-256 itself and reports it as a full-object
 * checksum. A range link serves exactly its one closed range as 206.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What the server keeps beside each object's bytes. */
export interface ObjectMeta {
  sha256: string;
  size: number;
  etag: string;
  contentType?: string;
  contentDisposition?: string;
  cacheControl?: string;
  lastModifiedMs: number;
}

/** Named fault switches, for the cuts. Each one changes exactly one behaviour. */
export interface Faults {
  /** Every request is cut off without a reply: the store gives no answer. */
  stopped: boolean;
  /** An accepted upload is stored, then its reply is dropped. */
  dropUploadReply: boolean;
  /** HEAD reports this checksum type in place of FULL_OBJECT. */
  checksumType?: string;
  /** HEAD reports no checksum at all. */
  omitChecksum: boolean;
  /** A range is served one byte later than signed. */
  shiftRange: boolean;
  /** How far the store's clock is ahead of this computer's, in ms. */
  clockAheadMs: number;
  /** Awaited before a stage or kept-copy read answers: a test pauses a request inside the store. */
  gate?: () => Promise<void>;
}

export interface UploadClaims { method: "PUT"; key: string; exp: number; sha256: string; size: number; contentType: string }
export interface RangeClaims { method: "GET"; key: string; exp: number; offset: number; length: number }

const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

export class ReferenceObjectServer {
  readonly faults: Faults = { stopped: false, dropUploadReply: false, omitChecksum: false, shiftRange: false, clockAheadMs: 0 };
  private readonly key = randomBytes(32);
  private server: Server | undefined;
  private port = 0;

  constructor(readonly root: string) {
    mkdirSync(join(root, "objects"), { recursive: true });
  }

  /** The store's own time. */
  now(): number { return Date.now() + this.faults.clockAheadMs; }

  get origin(): string { return `http://127.0.0.1:${this.port}`; }

  async start(port = 0): Promise<number> {
    const server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
    this.server = server;
    this.port = (server.address() as { port: number }).port;
    return this.port;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    if (s) await new Promise<void>((resolve) => { s.closeAllConnections(); s.close(() => resolve()); });
  }

  // ---- links ----

  sign(claims: UploadClaims | RangeClaims): string {
    const body = b64u(JSON.stringify(claims));
    const sig = b64u(createHmac("sha256", this.key).update(body).digest());
    return `${this.origin}/o/${encodeURIComponent(claims.key)}?c=${body}&s=${sig}`;
  }

  private verify(url: URL): UploadClaims | RangeClaims | undefined {
    const body = url.searchParams.get("c"), sig = url.searchParams.get("s");
    if (body === null || sig === null || [...url.searchParams.keys()].some((k) => k !== "c" && k !== "s")) return undefined;
    const want = createHmac("sha256", this.key).update(body).digest();
    const got = Buffer.from(sig, "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as UploadClaims | RangeClaims;
    return decodeURIComponent(url.pathname.slice(3)) === claims.key ? claims : undefined;
  }

  // ---- objects, by key ----

  private paths(key: string): { data: string; meta: string } {
    if (!/^[a-z0-9=._/-]+$/.test(key) || key.split("/").some((s) => s === "" || s === "." || s === "..")) throw new Error("reference-direct-store: not an object key");
    const base = join(this.root, "objects", key);
    return { data: `${base}.data`, meta: `${base}.meta.json` };
  }

  head(key: string): ObjectMeta | undefined {
    const p = this.paths(key);
    if (!existsSync(p.meta)) return undefined;
    return JSON.parse(readFileSync(p.meta, "utf8")) as ObjectMeta;
  }

  read(key: string): Buffer | undefined {
    const p = this.paths(key);
    return existsSync(p.meta) ? readFileSync(p.data) : undefined;
  }

  /** Write an object if `key` is new. The meta file lands last, so a half-written object reads absent. */
  create(key: string, bytes: Buffer, meta: Omit<ObjectMeta, "sha256" | "size" | "etag" | "lastModifiedMs">): ObjectMeta | "exists" {
    return existsSync(this.paths(key).meta) ? "exists" : this.write(key, bytes, meta);
  }

  /** Write an object, in the place of the one at `key` if there is one. */
  write(key: string, bytes: Buffer, meta: Omit<ObjectMeta, "sha256" | "size" | "etag" | "lastModifiedMs">): ObjectMeta {
    const p = this.paths(key);
    mkdirSync(dirname(p.data), { recursive: true });
    const full: ObjectMeta = {
      ...meta, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length,
      etag: `"${randomBytes(12).toString("hex")}"`, lastModifiedMs: Date.now(),
    };
    writeFileSync(p.data, bytes);
    const tmp = `${p.meta}.${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, JSON.stringify(full));
    renameSync(tmp, p.meta);
    return full;
  }

  /** The possession fault: the object now holds other bytes of the same length, and the store reports
   *  their real SHA-256, as a store truthfully holding the wrong bytes would. */
  replaceBytes(key: string, bytes: Buffer): void {
    const p = this.paths(key);
    const meta = this.head(key);
    if (meta === undefined) throw new Error("reference-direct-store: no object to replace");
    if (bytes.length !== meta.size) throw new Error("reference-direct-store: the replacement must keep the length");
    writeFileSync(p.data, bytes);
    writeFileSync(p.meta, JSON.stringify({ ...meta, sha256: createHash("sha256").update(bytes).digest("hex"), etag: `"${randomBytes(12).toString("hex")}"` }));
  }

  remove(key: string): void {
    const p = this.paths(key);
    rmSync(p.meta, { force: true });
    rmSync(p.data, { force: true });
  }

  /** Every key under `prefix`, with its size and modification time. */
  list(prefix: string): { key: string; size: number; lastModifiedMs: number }[] {
    const out: { key: string; size: number; lastModifiedMs: number }[] = [];
    const base = join(this.root, "objects");
    const walk = (dir: string, rel: string): void => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(dir, e.name), r);
        else if (e.name.endsWith(".meta.json")) {
          const key = r.slice(0, -".meta.json".length);
          if (key.startsWith(prefix)) out.push({ key, size: statSync(this.paths(key).data).size, lastModifiedMs: statSync(join(dir, e.name)).mtimeMs });
        }
      }
    };
    walk(base, "");
    return out;
  }

  // ---- HTTP ----

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.faults.stopped) { req.socket.destroy(); return; }
    try {
      const url = new URL(req.url ?? "/", this.origin);
      const claims = this.verify(url);
      if (claims === undefined || claims.method !== req.method) return end(res, 403, "the signature does not match");
      if (this.now() >= claims.exp) return end(res, 403, "the link has expired");
      if (claims.method === "PUT") return await this.upload(req, res, claims);
      return this.range(req, res, claims);
    } catch {
      end(res, 500, "internal error");
    }
  }

  private async upload(req: IncomingMessage, res: ServerResponse, c: UploadClaims): Promise<void> {
    const signed = new Set(["x-content-sha256", "content-type", "content-length", "if-none-match"]);
    const extra = Object.keys(req.headers).filter((h) => h.startsWith("x-") && !signed.has(h));
    if (extra.length) return drain(req, res, 403, "an unsigned header was sent");
    if (req.headers["x-content-sha256"] !== c.sha256) return drain(req, res, 403, "the checksum header is not the signed one");
    if (req.headers["content-type"] !== c.contentType) return drain(req, res, 403, "the content type is not the signed one");
    if (req.headers["if-none-match"] !== "*") return drain(req, res, 403, "the upload is not create-only");
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of req) {
      n += (chunk as Buffer).length;
      if (n > c.size) return end(res, 400, "the body is longer than the signed length");
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    if (body.length !== c.size) return end(res, 400, "the body is not the signed length");
    if (createHash("sha256").update(body).digest("hex") !== c.sha256) return end(res, 400, "the body is not the signed checksum");
    const r = this.create(c.key, body, { contentType: c.contentType });
    if (r === "exists") return end(res, 412, "the key exists");
    if (this.faults.dropUploadReply) { req.socket.destroy(); return; }
    end(res, 200, "");
  }

  private range(req: IncomingMessage, res: ServerResponse, c: RangeClaims): void {
    const want = `bytes=${c.offset}-${c.offset + c.length - 1}`;
    if (req.headers.range !== want) return end(res, 403, "the range is not the signed one");
    const meta = this.head(c.key);
    const bytes = this.read(c.key);
    if (meta === undefined || bytes === undefined) return end(res, 404, "no such object");
    const from = c.offset + (this.faults.shiftRange ? 1 : 0), to = from + c.length - 1;
    if (to >= bytes.length) return end(res, 416, "the range is past the end");
    res.statusCode = 206;
    res.setHeader("content-type", meta.contentType ?? "application/octet-stream");
    if (meta.contentDisposition) res.setHeader("content-disposition", meta.contentDisposition);
    if (meta.cacheControl) res.setHeader("cache-control", meta.cacheControl);
    res.setHeader("content-range", `bytes ${from}-${to}/${bytes.length}`);
    res.end(bytes.subarray(from, to + 1));
  }
}

function end(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain");
  res.end(message);
}

/** Refuse after reading the body, so the client sees the status rather than a reset. */
function drain(req: IncomingMessage, res: ServerResponse, status: number, message: string): void {
  req.resume();
  req.once("end", () => end(res, status, message));
}
