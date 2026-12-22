/**
 * `@cotal-ai/reference-direct-store`: a TEST DOUBLE of a store that takes artifact bytes directly. It
 * is private and never published. It exists so that the direct artifact path, which Cotal ships with no
 * direct store of its own, is tested end to end against a store that really enforces the rules the
 * daemon relies on. It is not a local direct store for operators, and must not grow into one.
 *
 * Importing it registers the store under the name `reference-direct`. Its one material entry,
 * `reference-direct.json`, holds `{ root, port }`: the folder its objects live in and the loopback port
 * its object server listens on. The first space opened over a material starts that server in this
 * process; a test reaches it through {@link referenceServer} for its fault switches.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  ARTIFACT_RANGE_MAX, ARTIFACT_STORE_KIND, artifactPartsDigest, registry, type ArtifactStore, type ArtifactStoreDated, type ArtifactStoreDirect,
  type ArtifactStoreDirectAt, type ArtifactStoreDirectLimits, type ArtifactStoreGuard, type ArtifactStoreHandles, type ArtifactStoreLink,
  type ArtifactStorePartProbe, type ArtifactStorePartsAt, type ArtifactStorePartsStart, type ArtifactStoreSpace, type ArtifactStoredObject,
} from "@cotal-ai/core";
import { ReferenceObjectServer, type ObjectMeta } from "./server.js";

export { ReferenceObjectServer, type Faults, type ObjectMeta } from "./server.js";

export const REFERENCE_DIRECT_STORE = "reference-direct";
export const REFERENCE_MATERIAL_KIND = "reference-direct.json";

/** The headers every durable copy carries, whatever the uploader sent. */
export const SAFE_METADATA = { contentType: "application/octet-stream", contentDisposition: "attachment", cacheControl: "private, no-store" } as const;

const BLOCK_BYTES = 1024 * 1024;
const LINK_TTL_SECONDS = 300;
const PROOF = "=proof";
const PARTS = "=parts";
const DAY_MS = 24 * 60 * 60 * 1000;

export interface ReferenceSettings { root: string; port: number }

/** The material entry for `settings`, exactly as a binder stores it. */
export const referenceMaterial = (settings: ReferenceSettings): string => JSON.stringify({ root: settings.root, port: settings.port });

/** The location a material names. */
export const referenceConfigId = (settings: ReferenceSettings): string =>
  createHash("sha256").update(`reference-direct\0${settings.root}\0${settings.port}`).digest("hex");

function parseSettings(raw: string | undefined): ReferenceSettings {
  if (raw === undefined) throw new Error(`reference-direct-store: the ${REFERENCE_MATERIAL_KIND} entry is missing`);
  let o: unknown;
  try { o = JSON.parse(raw); } catch { throw new Error(`reference-direct-store: ${REFERENCE_MATERIAL_KIND} is not JSON`); }
  const v = o as Partial<ReferenceSettings> | null;
  if (v === null || typeof v !== "object" || typeof v.root !== "string" || v.root === "") throw new Error("reference-direct-store: the root is missing");
  if (typeof v.port !== "number" || !Number.isSafeInteger(v.port) || v.port < 1 || v.port > 65535) throw new Error("reference-direct-store: the port is not a port");
  return { root: v.root, port: v.port };
}

type Material = (kind: string) => Promise<string | undefined>;
function materialOf(handles: ArtifactStoreHandles): Material {
  const m = handles.material;
  if (typeof m !== "function") throw new Error("reference-direct-store: the store needs its \"material\" handle");
  return m as Material;
}

/** Servers by configId, so every space opened over one material in this process shares one server. */
const servers = new Map<string, Promise<ReferenceObjectServer>>();

/** The object server for `settings`, started on first use. */
export function referenceServer(settings: ReferenceSettings): Promise<ReferenceObjectServer> {
  const id = referenceConfigId(settings);
  let s = servers.get(id);
  if (s === undefined) {
    const server = new ReferenceObjectServer(settings.root);
    s = server.start(settings.port).then(() => server);
    s.catch(() => servers.delete(id));
    servers.set(id, s);
  }
  return s;
}

/** Stop every server this process started. For a test's teardown. */
export async function stopReferenceServers(): Promise<void> {
  const all = [...servers.values()];
  servers.clear();
  for (const s of all) await (await s.catch(() => undefined))?.stop();
}

const hex = (digest: string): string => {
  const m = /^sha256:([0-9a-f]{64})$/.exec(digest);
  if (!m) throw new Error("reference-direct-store: not a digest");
  return m[1]!;
};
const token = (v: string, what: string): string => {
  if (!/^[a-z0-9-]{1,64}$/.test(v)) throw new Error(`reference-direct-store: ${what} is not a key token`);
  return v;
};

/** The direct facet over one server and one space. */
export class ReferenceDirect implements ArtifactStoreDirect {
  readonly linkTtlSeconds = LINK_TTL_SECONDS;
  readonly configId: string;
  /** What the store declares it holds. None by default, as a store from before revision 4; a test sets
   *  it to declare larger uploads and uploads in parts. */
  limits: ArtifactStoreDirectLimits | undefined = undefined;
  /** The store's clock, for the end it sets on each upload in parts. A test sets its own. */
  now: () => number = Date.now;
  readonly spaceToken: string;

  constructor(readonly server: ReferenceObjectServer, settings: ReferenceSettings, space: string) {
    this.configId = referenceConfigId(settings);
    this.spaceToken = createHash("sha256").update(space).digest("hex");
  }

  private stagePrefix = (g: string) => `staging/${this.spaceToken}/${token(g, "the generation")}/`;
  private durablePrefix = (g: string) => `objects/${this.spaceToken}/${token(g, "the generation")}/`;

  at(generation: string): ArtifactStoreDirectAt {
    const stage = (id: string) => `${this.stagePrefix(generation)}${token(id, "the upload id")}`;
    const durable = (digest: string, id: string) => `${this.durablePrefix(generation)}${hex(digest)}/${token(id, "the upload id")}`;
    const inParts = (id: string) => `${this.durablePrefix(generation)}${PARTS}/${token(id, "the upload id")}`;
    return {
      parts: this.partsAt(inParts, `${this.durablePrefix(generation)}${PARTS}/`),
      uploadLink: async (uploadId, digest, size) => this.uploadLink(stage(uploadId), digest, size),
      staged: async (uploadId) => { await this.server.faults.gate?.(); return this.head(stage(uploadId)); },
      durable: async (digest, uploadId) => { await this.server.faults.gate?.(); return this.head(durable(digest, uploadId)); },
      copy: async (uploadId, digest, etag, guard) => this.copy(stage(uploadId), durable(digest, uploadId), etag, guard),
      rangeLink: async (digest, uploadId, offset, length) => this.rangeLink(durable(digest, uploadId), offset, length),
      removeStaged: async (uploadId, guard) => this.remove(stage(uploadId), guard),
      removeDurable: async (digest, uploadId, guard) => this.remove(durable(digest, uploadId), guard),
      inventory: async () => {
        this.answer();
        const staged: ArtifactStoreDated<string>[] = this.server.list(this.stagePrefix(generation))
          .map((o) => ({ key: o.key.slice(this.stagePrefix(generation).length), lastModifiedMs: o.lastModifiedMs }));
        const durableRows: ArtifactStoreDated<{ digest: string; uploadId: string }>[] = [];
        for (const o of this.server.list(this.durablePrefix(generation))) {
          const [d, id] = o.key.slice(this.durablePrefix(generation).length).split("/");
          // Objects stored in parts are not (digest, upload id) copies.
          if (d === PARTS) continue;
          if (d && id) durableRows.push({ key: { digest: `sha256:${d}`, uploadId: id }, lastModifiedMs: o.lastModifiedMs });
        }
        return { staged, durable: durableRows };
      },
    };
  }

  /** Start an upload in parts at `key`, with the end the store's abandon rule sets for that key. */
  startParts(key: string): ArtifactStorePartsStart {
    const handle = this.server.startParts(key);
    const rule = this.server.faults.abandonPrefix ?? "objects/";
    const days = this.server.faults.abandonDays ?? this.limits?.parts?.abandonAgeDays;
    return days !== undefined && key.startsWith(rule) ? { handle, endsAtMs: this.now() + days * DAY_MS, rule } : { handle };
  }

  /** The operations on uploads in parts, at the key `key` builds for an upload id, under `prefix`. */
  private partsAt(key: (uploadId: string) => string, prefix: string): ArtifactStorePartsAt {
    return {
      start: async (uploadId, guard) => { this.answer(); guard("the start of an upload in parts"); return this.startParts(key(uploadId)); },
      partLink: async (uploadId, handle, part, sha256, length) => this.partLink(key(uploadId), handle, part, sha256, length),
      listParts: async (uploadId, handle) => {
        await this.server.faults.gate?.();
        this.answer();
        const listed = this.server.listParts(key(uploadId), handle);
        return listed === undefined ? "absent" : listed.map((p) => ({ number: p.number, size: p.size, sha256: `sha256:${p.sha256}`, etag: p.etag }));
      },
      complete: async (uploadId, handle, parts, guard) => {
        this.answer();
        guard("the completion of an upload in parts");
        const answer = this.server.completeParts(key(uploadId), handle, parts);
        if (answer === "absent") throw new Error("reference-direct-store: no such upload");
        const lie = this.server.faults.completeAnswer;
        if (answer === "completed" && lie === "no-answer") throw new Error("reference-direct-store: the store did not answer");
        if (answer === "completed" && lie === "part-changed") return "part-changed";
        return answer;
      },
      abort: async (uploadId, handle, guard) => { this.answer(); guard("the abort of an upload in parts"); return this.server.abortParts(key(uploadId), handle); },
      object: async (uploadId) => {
        await this.server.faults.gate?.();
        this.answer();
        const m = this.server.head(key(uploadId));
        if (m === undefined) return "absent";
        if (m.parts === undefined) return { size: m.size, parts: 0, checksumType: "FULL_OBJECT" };
        return { size: m.size, parts: m.parts.length, checksumType: "COMPOSITE", partChecks: m.parts.map((q) => ({ size: q.size, sha256: `sha256:${q.sha256}` })) };
      },
      rangeLink: async (uploadId, offset, length) => this.rangeLink(key(uploadId), offset, length),
      remove: async (uploadId, guard) => this.remove(key(uploadId), guard),
      inventory: async () => {
        this.answer();
        return this.server.list(prefix).map((o) => ({ key: o.key.slice(prefix.length), lastModifiedMs: o.lastModifiedMs }));
      },
    };
  }

  partLink(key: string, handle: string, part: number, digest: string, size: number, ttlSeconds = this.linkTtlSeconds): ArtifactStoreLink {
    const sha256 = hex(digest);
    const exp = Date.now() + ttlSeconds * 1000;
    const url = this.server.sign({ method: "PUT", key, exp, sha256, size, part, handle });
    return { url, headers: { "x-content-sha256": sha256, "content-length": String(size) }, expiresAt: new Date(exp).toISOString() };
  }

  /** A stopped server gives no answer: every call that needs one throws, so "absent" is never a guess. */
  private answer(): void {
    if (this.server.faults.stopped) throw new Error("reference-direct-store: the store did not answer");
  }

  uploadLink(key: string, digest: string, size: number, ttlSeconds = this.linkTtlSeconds): ArtifactStoreLink {
    const sha256 = hex(digest);
    const exp = Date.now() + ttlSeconds * 1000;
    const url = this.server.sign({ method: "PUT", key, exp, sha256, size, contentType: SAFE_METADATA.contentType });
    return {
      url,
      headers: { "x-content-sha256": sha256, "content-length": String(size), "if-none-match": "*", "content-type": SAFE_METADATA.contentType },
      expiresAt: new Date(exp).toISOString(),
    };
  }

  rangeLink(key: string, offset: number, length: number): ArtifactStoreLink {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > ARTIFACT_RANGE_MAX)
      throw new Error("reference-direct-store: the range is out of bounds");
    const exp = Date.now() + this.linkTtlSeconds * 1000;
    return { url: this.server.sign({ method: "GET", key, exp, offset, length }), headers: { range: `bytes=${offset}-${offset + length - 1}` }, expiresAt: new Date(exp).toISOString() };
  }

  head(key: string): ArtifactStoredObject | "absent" {
    this.answer();
    const m = this.server.head(key);
    if (m === undefined) return "absent";
    const o = stored(m, this.server.faults.checksumType);
    if (this.server.faults.omitChecksum) { delete o.sha256; delete o.checksumType; }
    return o;
  }

  copy(source: string, dest: string, sourceEtag: string, guard: ArtifactStoreGuard): void {
    this.answer();
    guard("the store copy");
    const m = this.server.head(source);
    const bytes = this.server.read(source);
    if (m === undefined || bytes === undefined) throw new Error("reference-direct-store: the copy's source is gone");
    if (m.etag !== sourceEtag) throw new Error("reference-direct-store: the copy's source changed (412)");
    if (this.server.create(dest, bytes, SAFE_METADATA) === "exists") throw new Error("reference-direct-store: the copy's destination exists (412)");
  }

  remove(key: string, guard: ArtifactStoreGuard): void {
    this.answer();
    guard("the store delete");
    this.server.remove(key);
  }

  async sweepProofs(beforeEpochMs: number, guard: ArtifactStoreGuard): Promise<number> {
    this.answer();
    let n = 0;
    for (const prefix of [`staging/${this.spaceToken}/${PROOF}/`, `objects/${this.spaceToken}/${PROOF}/`])
      for (const o of this.server.list(prefix)) if (o.lastModifiedMs < beforeEpochMs) { this.remove(o.key, guard); n++; }
    return n;
  }

  prove(level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<void> {
    return proveReference(this, level, guard);
  }

  probeParts(_level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<ArtifactStorePartProbe> {
    return probeReferenceParts(this, guard);
  }

  /** Proof keys under `=proof`, outside every generation. */
  proofKey(where: "staging" | "objects"): string {
    return `${where}/${this.spaceToken}/${PROOF}/${randomBytes(8).toString("hex")}`;
  }
}

function stored(m: ObjectMeta, checksumType = "FULL_OBJECT"): ArtifactStoredObject {
  return {
    size: m.size, sha256: `sha256:${m.sha256}`, checksumType, etag: m.etag,
    ...(m.contentType !== undefined ? { contentType: m.contentType } : {}),
    ...(m.contentDisposition !== undefined ? { contentDisposition: m.contentDisposition } : {}),
    ...(m.cacheControl !== undefined ? { cacheControl: m.cacheControl } : {}),
    tagCount: 0,
  };
}

/** The reference store's check of itself, in the shape the direct path relies on: proven absence, a
 *  link that refuses other bytes and a second use, a full-object SHA-256 and length, the conditional
 *  copy with the safe headers, one exact range, and an expired link refused. Refuses by name. */
async function proveReference(d: ReferenceDirect, level: "bind" | "daily", guard: ArtifactStoreGuard): Promise<void> {
  const fail = (cell: string, why: string): never => { throw new Error(`reference-direct-store: the bind proof failed at ${cell}: ${why}`); };
  const bytes = randomBytes(4096 + 7);
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const stage = d.proofKey("staging"), durable = d.proofKey("objects");
  const put = async (url: string, headers: Record<string, string>, body: Buffer) => {
    const h = { ...headers };
    delete h["content-length"];
    const r = await fetch(url, { method: "PUT", headers: h, body: new Blob([body as Uint8Array<ArrayBuffer>]), redirect: "error" });
    await r.arrayBuffer().catch(() => undefined);
    return r.status;
  };
  try {
    if (d.head(durable) !== "absent") fail("absence", "a key never written reads as present");
    const link = d.uploadLink(stage, digest, bytes.length);
    const other = Buffer.from(bytes); other[0] = other[0]! ^ 1;
    guard("a proof upload");
    if ((await put(link.url, link.headers, other)) < 400 || d.head(stage) !== "absent") fail("the upload link", "it took other bytes");
    guard("a proof upload");
    if ((await put(link.url, link.headers, bytes)) !== 200) fail("the upload link", "it refused the right bytes");
    guard("a proof upload");
    if ((await put(link.url, link.headers, bytes)) < 400) fail("the upload link", "a second use was accepted");
    const s = d.head(stage);
    if (s === "absent" || s.sha256 !== digest || s.size !== bytes.length) fail("the checksum", "the stored SHA-256 or length differs");
    if ((s as ArtifactStoredObject).checksumType !== "FULL_OBJECT") fail("the checksum", "the store did not report a full-object SHA-256");
    if (level === "bind") {
      d.copy(stage, durable, (s as ArtifactStoredObject).etag, guard);
      const c = d.head(durable);
      if (c === "absent" || c.sha256 !== digest || c.contentType !== SAFE_METADATA.contentType || c.contentDisposition !== SAFE_METADATA.contentDisposition
        || c.cacheControl !== SAFE_METADATA.cacheControl || c.contentEncoding !== undefined || c.tagCount !== 0)
        fail("the copy", "it does not hold the declared bytes with the safe headers");
      const r = d.rangeLink(durable, 100, 1000);
      const g = await fetch(r.url, { headers: r.headers, redirect: "error" });
      const body = Buffer.from(await g.arrayBuffer());
      if (g.status !== 206 || !body.equals(bytes.subarray(100, 1100)) || g.headers.get("content-range") !== `bytes 100-1099/${bytes.length}`)
        fail("the range", `it was not served exactly (HTTP ${g.status})`);
      const late = d.uploadLink(d.proofKey("staging"), digest, bytes.length, -1);
      guard("a proof upload");
      if ((await put(late.url, late.headers, bytes)) < 400) fail("the expiry", "an expired link was accepted");
    }
  } finally {
    for (const k of [stage, durable]) { try { d.remove(k, guard); } catch { /* the sweep removes it */ } }
  }
}

/** The reference store's part probe: a two-part upload of different lengths under the proof keys whose
 *  second part is first sent with other bytes and must be refused, then the listing, the completion and
 *  the read of the completed object with each part's length and SHA-256; a part link for a key outside
 *  the keys of uploads in parts, which must be refused; a second upload aborted and then listed as gone;
 *  and an abandon rule that covers every key uploads in parts are written to, not only the probe's key.
 *  Each failed check answers `parts: false` with its reason. */
async function probeReferenceParts(d: ReferenceDirect, guard: ArtifactStoreGuard): Promise<ArtifactStorePartProbe> {
  const no = (reason: string): ArtifactStorePartProbe => ({ parts: false, reason: `reference-direct-store: the part probe failed: ${reason}` });
  if (d.limits?.parts === undefined) return no("the store declares no uploads in parts");
  const family = `objects/${d.spaceToken}/`;
  const key = `${family}${PROOF}/${PARTS}/proof-${randomBytes(8).toString("hex")}`;
  const rule = d.server.faults.abandonPrefix ?? "objects/";
  if (!family.startsWith(rule) || !key.startsWith(rule)) return no("the abandon rule does not cover every key uploads in parts are written to");
  const put = async (link: ArtifactStoreLink, body: Buffer) => {
    const h = { ...link.headers };
    delete h["content-length"];
    guard("a proof part");
    const r = await fetch(link.url, { method: "PUT", headers: h, body: new Blob([body as Uint8Array<ArrayBuffer>]), redirect: "error" });
    await r.arrayBuffer().catch(() => undefined);
    return r.status;
  };
  const sha = (b: Buffer) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
  const one = randomBytes(1000), two = randomBytes(700);
  const other = Buffer.from(two); other[0] = other[0]! ^ 1;
  guard("the start of a proof upload in parts");
  const handle = d.server.startParts(key);
  const spare = `${family}${PROOF}/${PARTS}/proof-${randomBytes(8).toString("hex")}`;
  guard("the start of a proof upload in parts");
  const aborted = d.server.startParts(spare);
  try {
    guard("the abort of a proof upload in parts");
    if (d.server.abortParts(spare, aborted) !== "aborted" || d.server.listParts(spare, aborted) !== undefined) return no("an aborted upload is still listed");
    if ((await put(d.partLink(key, handle, 1, sha(one), one.length), one)) !== 200) return no("a part with the signed bytes was refused");
    if ((await put(d.partLink(key, handle, 2, sha(two), two.length), other)) < 400) return no("a part whose bytes do not match its signed SHA-256 was taken");
    const listed = d.server.listParts(key, handle);
    if (listed === undefined || listed.length !== 1 || `sha256:${listed[0]!.sha256}` !== sha(one)) return no("the listing does not hold exactly the part the store took");
    const outside = `${family}${PROOF}/proof-${randomBytes(8).toString("hex")}`;
    if ((await put(d.partLink(outside, handle, 1, sha(one), one.length), one)) < 400 || d.head(outside) !== "absent") return no("a part link wrote outside the keys of uploads in parts");
    if ((await put(d.partLink(key, handle, 2, sha(two), two.length), two)) !== 200) return no("a part with the signed bytes was refused");
    const all = d.server.listParts(key, handle) ?? [];
    guard("the completion of a proof upload in parts");
    if (d.server.completeParts(key, handle, all.map((p) => ({ number: p.number, etag: p.etag, sha256: `sha256:${p.sha256}` }))) !== "completed") return no("the completion was refused");
    const m = d.server.head(key);
    const recorded = m?.parts?.map((q) => ({ size: q.size, sha256: `sha256:${q.sha256}` }));
    if (recorded === undefined || m!.size !== one.length + two.length
      || artifactPartsDigest(recorded) !== artifactPartsDigest([{ size: one.length, sha256: sha(one) }, { size: two.length, sha256: sha(two) }]))
      return no("the completed object does not hold the parts' lengths and SHA-256 values");
    return { parts: true };
  } finally {
    d.server.abortParts(key, handle);
    d.server.abortParts(spare, aborted);
    try { d.remove(key, guard); } catch { /* the proof sweep removes it */ }
  }
}

/** How many spaces hold a proven facet that was not closed: a test's check that the daemon releases
 *  every store space it opened. */
let openFacets = 0;
export const referenceOpenFacets = (): number => openFacets;

/** One space on the reference store. Its facet exists once {@link prove} passed. */
class ReferenceSpace implements ArtifactStoreSpace {
  readonly blockBytes = BLOCK_BYTES;
  private facet: ReferenceDirect | undefined;
  constructor(private readonly space: string, private readonly material: Material) {}

  get direct(): ReferenceDirect | undefined { return this.facet; }
  admits(): string | undefined { return undefined; }
  put(): Promise<never> { return directOnly("put"); }
  stat(): Promise<never> { return directOnly("stat"); }
  read(): Promise<never> { return directOnly("read"); }
  removeRecord(): Promise<never> { return directOnly("removeRecord"); }
  removeBytes(): Promise<never> { return directOnly("removeBytes"); }
  digests(): Promise<never> { return directOnly("digests"); }

  async prove(guard: ArtifactStoreGuard = () => {}): Promise<void> {
    const settings = parseSettings(await this.material(REFERENCE_MATERIAL_KIND));
    const next = new ReferenceDirect(await referenceServer(settings), settings, this.space);
    await next.prove("bind", guard);
    if (this.facet === undefined) openFacets++;
    this.facet = next;
  }

  close(): void {
    if (this.facet !== undefined) openFacets--;
    this.facet = undefined;
  }
}

const directOnly = (what: string): never => {
  throw new Error(`reference-direct-store: ${what} is not available on a store that takes bytes directly`);
};

export const referenceDirectStore: ArtifactStore = {
  kind: ARTIFACT_STORE_KIND,
  name: REFERENCE_DIRECT_STORE,
  blockBytes: BLOCK_BYTES,
  direct: true,
  materialKinds: [REFERENCE_MATERIAL_KIND],
  open(space, handles) { return new ReferenceSpace(space, materialOf(handles)); },
  async inspect(_space, handles) {
    const settings = parseSettings(await materialOf(handles)(REFERENCE_MATERIAL_KIND));
    return { configId: referenceConfigId(settings), settings: { root: settings.root, port: settings.port } };
  },
};

registry.register(referenceDirectStore);
