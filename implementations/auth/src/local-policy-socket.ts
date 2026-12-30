import { createHash, randomBytes } from "node:crypto";
import { chmodSync, linkSync, lstatSync, realpathSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { EP_ERROR_CODES, EpEnvelopeError, type EpErrorCode } from "@cotal-ai/core";
import { assertLiteralReadTarget } from "./access-rule-record.js";
import type { accessRulePolicy } from "./access-rule-policy.js";
import { isTagPolicyRevision } from "./channel-tag-input.js";
import { MAX_REVISION_DIGITS } from "./channel-tag-policy-head.js";

const MAX_FRAME = 8192, TIMEOUT = 5000;
type Request = { v: 1; action: "set" | "remove"; person: string; channel: string; revision: string };
type Reply = { v: 1; revision: string } | { v: 1; error: string; code: EpErrorCode; outcome?: "unknown" };
type Writer = Pick<ReturnType<typeof accessRulePolicy>, "withdraw" | "remove">;
export type LocalPolicyUnix = {
  uid(): number;
  peerUid(socket: Socket): number;
  darwinUserCacheDir(): string;
  checkDir(dir: string, uid: number): void;
  ensureDir(dir: string, uid: number): void;
  checkSocket(path: string, uid: number): void;
  lock(fd: number): boolean;
};
const encode = (value: Request | Reply) => JSON.stringify(value);
const invalid = () => new Error("local policy request is invalid");
const unavailable = () => new Error("the local auth policy service is unavailable");

function parseRequest(text: string): Request {
  const raw = JSON.parse(text) as Partial<Request> | null;
  if (!raw || raw.v !== 1 || (raw.action !== "set" && raw.action !== "remove")
    || typeof raw.person !== "string" || typeof raw.channel !== "string" || !isTagPolicyRevision(raw.revision) || raw.revision.length > MAX_REVISION_DIGITS)
    throw invalid();
  assertLiteralReadTarget(raw.person, raw.channel);
  const request = { v: 1 as const, action: raw.action, person: raw.person, channel: raw.channel, revision: raw.revision };
  if (encode(request) !== text) throw invalid();
  return request;
}

function coordinates(stateDir: string, create: boolean, unix: LocalPolicyUnix) {
  const uid = unix.uid(), state = resolve(stateDir);
  if (realpathSync(state) !== state) throw unavailable();
  unix.checkDir(state, uid);
  const runtime = process.platform === "linux" ? process.env.XDG_RUNTIME_DIR ?? `/run/user/${uid}` : unix.darwinUserCacheDir();
  if (!isAbsolute(runtime)) throw unavailable();
  const runtimePath = realpathSync(runtime);
  if (process.platform === "linux" && runtimePath !== resolve(runtime)) throw unavailable();
  unix.checkDir(runtimePath, uid);
  const dir = join(runtimePath, "cotal-policy");
  if (create) unix.ensureDir(dir, uid);
  else unix.checkDir(dir, uid);
  const path = join(dir, `${createHash("sha256").update(state).digest("hex").slice(0, 32)}.sock`);
  if (Buffer.byteLength(path) > (process.platform === "linux" ? 107 : 103)) throw new Error("the auth policy socket path is too long");
  return { uid, path };
}

function frame(socket: Socket): Promise<string> {
  return new Promise((accept, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const timer = setTimeout(() => socket.destroy(unavailable()), TIMEOUT);
    socket.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > MAX_FRAME) socket.destroy(invalid());
      else chunks.push(chunk);
    });
    socket.once("error", reject);
    socket.once("close", () => { clearTimeout(timer); reject(unavailable()); });
    socket.once("end", () => {
      clearTimeout(timer);
      try { accept(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(invalid()); }
    });
  });
}

function peerIs(socket: Socket, uid: number, unix: LocalPolicyUnix): boolean {
  try { return unix.peerUid(socket) === uid; } catch { return false; }
}

async function apply(text: string, policy: Writer): Promise<Reply> {
  let request: Request;
  try { request = parseRequest(text); } catch { return { v: 1, code: "bad-request", error: invalid().message }; }
  try {
    const op = request.action === "set" ? policy.withdraw : policy.remove;
    return { v: 1, revision: await op(request.person, request.channel, request.revision) };
  } catch (error) {
    return error instanceof EpEnvelopeError ? { v: 1, code: error.code, error: error.message, ...(error.outcome === "unknown" ? { outcome: "unknown" } : {}) }
      : { v: 1, code: "unavailable", error: unavailable().message, outcome: "unknown" };
  }
}

function parseReply(text: string): string {
  const raw = JSON.parse(text) as Reply | null;
  if (!raw || typeof raw !== "object" || raw.v !== 1) throw unavailable();
  if ("revision" in raw && isTagPolicyRevision(raw.revision) && raw.revision.length <= MAX_REVISION_DIGITS
    && text === encode({ v: 1, revision: raw.revision })) return raw.revision;
  if ("error" in raw && typeof raw.error === "string" && EP_ERROR_CODES.includes(raw.code) && (raw.outcome === undefined || raw.outcome === "unknown")
    && text === encode({ v: 1, code: raw.code, error: raw.error, ...(raw.outcome === undefined ? {} : { outcome: raw.outcome }) }))
    throw new EpEnvelopeError(raw.code, raw.error, undefined, raw.outcome ?? "not-executed");
  throw unavailable();
}

function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  return new Promise<void>(done => server.close(() => done()));
}

export async function serveLocalPolicySocket(stateDir: string, policy: Writer, unix: LocalPolicyUnix, holdsWitness: () => boolean) {
  const { uid, path } = coordinates(stateDir, true, unix);
  if (!holdsWitness()) throw unavailable();
  const bindPath = join(dirname(path), `.${randomBytes(8).toString("hex")}`);
  const clients = new Set<Socket>(), inFlight = new Set<Promise<void>>();
  let bound: { dev: bigint; ino: bigint } | undefined, published = false;
  let serving = false;
  const owns = (candidate: string) => {
    const current = lstatSync(candidate, { bigint: true, throwIfNoEntry: false });
    return current?.isSocket() && current.uid === BigInt(uid) && bound && current.dev === bound.dev && current.ino === bound.ino;
  };
  const server = createServer({ allowHalfOpen: true }, socket => {
    if (!serving || Math.max(clients.size, inFlight.size) >= 16 || !peerIs(socket, uid, unix)) { socket.destroy(); return; }
    clients.add(socket);
    socket.once("close", () => clients.delete(socket));
    const work = frame(socket).then(async text => {
      if (!serving) return;
      unix.checkDir(dirname(path), uid);
      unix.checkSocket(path, uid);
      if (!owns(path) || !peerIs(socket, uid, unix)) throw unavailable();
      socket.end(encode(await apply(text, policy)));
    }).catch(() => { socket.destroy(); });
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(bindPath, () => { server.off("error", reject); ready(); });
  });
  const stopAdmitting = () => {
    serving = false;
    for (const socket of clients) socket.destroy();
  };
  server.on("error", stopAdmitting);
  try {
    bound = lstatSync(bindPath, { bigint: true });
    if (!holdsWitness()) throw unavailable();
    chmodSync(bindPath, 0o600);
    unix.checkSocket(bindPath, uid);
    unix.checkDir(dirname(path), uid);
    const leftover = lstatSync(path, { throwIfNoEntry: false });
    if (leftover) {
      if (!leftover.isSocket() || leftover.uid !== uid) throw unavailable();
      unlinkSync(path);
    }
    // Publishing by hard link never replaces an existing listener name.
    linkSync(bindPath, path);
    published = true;
    unlinkSync(bindPath);
  } catch (error) {
    try { if (published && owns(path)) unlinkSync(path); }
    finally { await closeServer(server); }
    throw error;
  }
  serving = true;
  return async () => {
    stopAdmitting();
    try { if (owns(path)) unlinkSync(path); }
    finally { await Promise.all([closeServer(server), ...inFlight]); }
  };
}

export async function requestLocalPolicy(stateDir: string, value: Omit<Request, "v">, unix: LocalPolicyUnix): Promise<string> {
  const request = encode({ v: 1, action: value.action, person: value.person, channel: value.channel, revision: value.revision });
  parseRequest(request);
  let endpoint: ReturnType<typeof coordinates>;
  try { endpoint = coordinates(stateDir, false, unix); unix.checkSocket(endpoint.path, endpoint.uid); }
  catch { throw unavailable(); }
  const { uid, path } = endpoint;
  const socket = createConnection({ path, allowHalfOpen: true });
  let submitted = false;
  try {
    await new Promise<void>((accept, reject) => {
      const timer = setTimeout(() => socket.destroy(unavailable()), TIMEOUT);
      socket.once("connect", () => { clearTimeout(timer); accept(); });
      socket.once("error", error => { clearTimeout(timer); reject(error); });
      socket.once("close", () => { clearTimeout(timer); reject(unavailable()); });
    });
    if (!peerIs(socket, uid, unix)) throw unavailable();
    unix.checkDir(dirname(path), uid);
    unix.checkSocket(path, uid);
    const response = frame(socket);
    submitted = true;
    socket.end(request);
    return parseReply(await response);
  } catch (error) {
    if (error instanceof EpEnvelopeError) throw error;
    if (submitted) throw new EpEnvelopeError("unavailable", "local policy write outcome is unknown", undefined, "unknown");
    throw unavailable();
  } finally { socket.destroy(); }
}
