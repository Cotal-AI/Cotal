/**
 * A private `opencode serve` that the command lists before launch read (command-catalog.ts,
 * command-catalog1.ts): started in the seat's directory, on loopback with a password and a database
 * of its own, in its own process group, and stopped with what it started once the read ends.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_FILE_WATCHER } from "./file-watchers.js";
import { claimSharedStore, type StoreScope } from "./shared-store.js";
import { SEAT_DB_ENV, SEAT_USERNAME_ENV } from "./seat-own-env.js";

/** The whole read, from the server's start to its stop. */
const LIST_MS = 15_000;

export interface PrivateServe {
  bin: string;
  cwd: string;
  env: Record<string, string>;
  /** The port `serve` binds. */
  port: string;
}

/** What a read is given: the server's URL, the authorization it takes, and a signal aborted once
 *  the read ends. */
export interface ServeRead {
  url: string;
  auth: string;
  signal: AbortSignal;
  retainedDirectory?: string;
}

/** Ask the OS for a free port (bind :0, read it, release) so co-located peers don't collide. */
export async function freePort(): Promise<number> {
  const srv = createServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const port = (srv.address() as { port: number }).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}

function listening(server: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen = "";
    server.stdout!.setEncoding("utf8");
    server.stdout!.on("data", (d: string) => {
      seen = (seen + d).slice(-4096);
      const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(seen);
      if (m) resolve(m[1]!);
    });
    server.on("error", reject);
    server.on("close", (code, signal) => reject(new Error(`opencode serve exited (${signal ?? code}) before it listened`)));
  });
}

export async function readPrivateServe<T>(o: PrivateServe, read: (serve: ServeRead) => Promise<T>): Promise<T> {
  return withPrivateServe(o, read, LIST_MS);
}

/** A dedicated owner controls the host lifetime, including all its seats. */
export async function withPrivateServe<T>(o: PrivateServe, read: (serve: ServeRead) => Promise<T>, limitMs: number, scope?: StoreScope): Promise<T> {
  const retained = scope && claimSharedStore(scope);
  const data = retained?.data ?? mkdtempSync(join(tmpdir(), "cotal-opencode-commands-"));
  const password = randomBytes(24).toString("hex");
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const controller = new AbortController();
  const server = spawn(o.bin, ["serve", "--hostname", "127.0.0.1", "--port", o.port], {
    cwd: o.cwd,
    env: { ...o.env, ...(!retained && NO_FILE_WATCHER), [SEAT_USERNAME_ENV]: "opencode", OPENCODE_SERVER_PASSWORD: password, [SEAT_DB_ENV]: join(data, "opencode.db") },
    stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    // Its own process group, so the stop below reaches what the server started too.
    detached: process.platform !== "win32",
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    server.once("exit", () => controller.abort());
    const bound = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`opencode serve did not list its commands within ${limitMs / 1000}s`)), limitMs); });
    const url = await Promise.race([listening(server), bound]);
    // Catalog reads are short. A managed host stays up until the embedding
    // Manager releases it, no matter how long the seats have been active.
    if (retained) {
      clearTimeout(timer);
      return await read({url, auth, signal:controller.signal, retainedDirectory:retained.data});
    }
    return await Promise.race([read({url, auth, signal:controller.signal}), bound]);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await stop(server);
    if (retained) retained.release();
    else rmSync(data, { recursive: true, force: true });
  }
}

/** Kill the server and what it started, and wait for it to exit, so nothing writes to its database
 *  once that is removed. On POSIX the group is killed even when the server already exited, since a
 *  process it started can outlive it. */
async function stop(server: ChildProcess): Promise<void> {
  const running = server.exitCode === null && server.signalCode === null;
  if (server.pid === undefined || (!running && process.platform === "win32")) return;
  const exited = running ? new Promise((done) => server.once("exit", done)) : undefined;
  try {
    process.kill(process.platform === "win32" ? server.pid : -server.pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
  await exited;
}
