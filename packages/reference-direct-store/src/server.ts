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
 *
 * Uploads in parts live in memory until they complete. A part link is signed with the upload's handle,
 * its part number, SHA-256 and length; the server takes the part only at a key of uploads in parts, only
 * for an upload it holds, and only when the body's SHA-256 and length are the signed ones. A part sent
 * again replaces the earlier one. A completed object records the SHA-256 of each part and reports a
 * composite checksum, never a whole-object one.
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
  /** The SHA-256 (hex) and length of each part, in part order, on an object an upload in parts completed. */
  parts?: { sha256: string; size: number }[];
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
  /** Awaited before a stage or kept-copy read answers: a test pauses a request inside the store. */
  gate?: () => Promise<void>;
  /** A part whose bytes are not the signed ones is taken anyway. */
  acceptAnyPart: boolean;
  /** A completion completes the upload, then answers this in place of "completed". */
  completeAnswer?: "part-changed" | "no-answer";
  /** The prefix of keys the store's abandon rule ends incomplete uploads under. Default `objects/`. */
  abandonPrefix?: string;
  /** The abandon rule's age in days, in place of the age the store declares. */
  abandonDays?: number;
}

/** One upload in parts, held in memory until it completes or is aborted. */
interface PartsUpload { key: string; parts: Map<number, { bytes: Buffer; sha256: string; etag: string }> }

export interface UploadClaims { method: "PUT"; key: string; exp: number; sha256: string; size: number; contentType: string }
export interface RangeClaims { method: "GET"; key: string; exp: number; offset: number; length: number }
export interface PartClaims { method: "PUT"; key: string; exp: number; sha256: string; size: number; part: number; handle: string }

const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");

export class ReferenceObjectServer {
  readonly faults: Faults = { stopped: false, dropUploadReply: false, omitChecksum: false, shiftRange: false, acceptAnyPart: false };
  private readonly uploads = new Map<string, PartsUpload>();
  private readonly key = randomBytes(32);
  private server: Server | undefined;
  private port = 0;

  constructor(readonly root: string) {
    mkdirSync(join(root, "objects"), { recursive: true });
  }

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

  sign(claims: UploadClaims | RangeClaims | PartClaims): string {
    const body = b64u(JSON.stringify(claims));
    const sig = b64u(createHmac("sha256", this.key).update(body).digest());
    return `${this.origin}/o/${encodeURIComponent(claims.key)}?c=${body}&s=${sig}`;
  }

  private verify(url: URL): UploadClaims | RangeClaims | PartClaims | undefined {
    const body = url.searchParams.get("c"), sig = url.searchParams.get("s");
    if (body === null || sig === null || [...url.searchParams.keys()].some((k) => k !== "c" && k !== "s")) return undefined;
    const want = createHmac("sha256", this.key).update(body).digest();
    const got = Buffer.from(sig, "base64url");
    if (got.length !== want.length || !timingSafeEqual(got, want)) return undefined;
    const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as UploadClaims | RangeClaims | PartClaims;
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
    const p = this.paths(key);
    if (existsSync(p.meta)) return "exists";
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

  // ---- uploads in parts ----

  /** Start an upload in parts at `key`. Returns its handle. */
  startParts(key: string): string {
    this.paths(key);
    const handle = randomBytes(16).toString("hex");
    this.uploads.set(handle, { key, parts: new Map() });
    return handle;
  }

  /** The parts an upload holds, in part order, or undefined when the server holds no such upload. */
  listParts(key: string, handle: string): { number: number; size: number; sha256: string; etag: string }[] | undefined {
    const u = this.uploads.get(handle);
    if (u === undefined || u.key !== key) return undefined;
    return [...u.parts.entries()].sort(([a], [b]) => a - b).map(([number, p]) => ({ number, size: p.bytes.length, sha256: p.sha256, etag: p.etag }));
  }

  /** Complete an upload from exactly the named parts, each at the named validator and SHA-256. */
  completeParts(key: string, handle: string, parts: readonly { number: number; etag: string; sha256: string }[]): "completed" | "part-changed" | "absent" {
    const u = this.uploads.get(handle);
    if (u === undefined || u.key !== key) return "absent";
    const chunks: Buffer[] = [];
    const shas: { sha256: string; size: number }[] = [];
    for (const named of parts) {
      const p = u.parts.get(named.number);
      if (p === undefined || p.etag !== named.etag || `sha256:${p.sha256}` !== named.sha256) return "part-changed";
      chunks.push(p.bytes);
      shas.push({ sha256: p.sha256, size: p.bytes.length });
    }
    if (this.create(key, Buffer.concat(chunks), { contentType: "application/octet-stream", contentDisposition: "attachment", cacheControl: "private, no-store", parts: shas }) === "exists")
      throw new Error("reference-direct-store: the completed object's key exists");
    this.uploads.delete(handle);
    return "completed";
  }

  /** Abort an upload. "absent" when the server holds no such upload. */
  abortParts(key: string, handle: string): "aborted" | "absent" {
    const u = this.uploads.get(handle);
    if (u === undefined || u.key !== key) return "absent";
    this.uploads.delete(handle);
    return "aborted";
  }

  /** Every key under `prefix`, with its modification time. */
  list(prefix: string): { key: string; lastModifiedMs: number }[] {
    const out: { key: string; lastModifiedMs: number }[] = [];
    const base = join(this.root, "objects");
    const walk = (dir: string, rel: string): void => {
      if (!existsSync(dir)) return;
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(join(dir, e.name), r);
        else if (e.name.endsWith(".meta.json")) {
          const key = r.slice(0, -".meta.json".length);
          if (key.startsWith(prefix)) out.push({ key, lastModifiedMs: statSync(join(dir, e.name)).mtimeMs });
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
      if (Date.now() >= claims.exp) return end(res, 403, "the link has expired");
      if (claims.method === "PUT") return "part" in claims ? await this.uploadPart(req, res, claims) : await this.upload(req, res, claims as UploadClaims);
      return this.range(req, res, claims as RangeClaims);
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

  private async uploadPart(req: IncomingMessage, res: ServerResponse, c: PartClaims): Promise<void> {
    if (!c.key.includes("/=parts/")) return drain(req, res, 403, "a part link writes only keys of uploads in parts");
    const signed = new Set(["x-content-sha256", "content-length"]);
    const extra = Object.keys(req.headers).filter((h) => h.startsWith("x-") && !signed.has(h));
    if (extra.length) return drain(req, res, 403, "an unsigned header was sent");
    if (req.headers["x-content-sha256"] !== c.sha256) return drain(req, res, 403, "the checksum header is not the signed one");
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const chunk of req) {
      n += (chunk as Buffer).length;
      if (n > c.size) return end(res, 400, "the body is longer than the signed length");
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks);
    if (body.length !== c.size) return end(res, 400, "the body is not the signed length");
    const sha256 = createHash("sha256").update(body).digest("hex");
    if (sha256 !== c.sha256 && !this.faults.acceptAnyPart) return end(res, 400, "the body is not the signed checksum");
    const u = this.uploads.get(c.handle);
    if (u === undefined || u.key !== c.key) return end(res, 404, "no such upload");
    u.parts.set(c.part, { bytes: body, sha256, etag: `"${randomBytes(12).toString("hex")}"` });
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
