/**
 * Five `cotal chat --stdio` started together on a signed-in computer, against a healthy local static
 * mesh, while the account's sign-in service is slow or silent.
 *
 * Every command with the shared target flags refreshes each signed-in account's space catalog before
 * its body runs, under one file lock per computer (`space-catalogs.lock`, a 30 s wait), and holds that
 * lock across the sign-in and catalog requests (30 s each). A chat to a registered local mesh uses
 * nothing from that refresh, yet the chats queue on the lock: the first sits until its requests end,
 * and the others sit silently and are then refused with "holds the space catalog sync and did not
 * release it".
 *
 * The fixture sign-in service runs on loopback in this process and is the only network the chats
 * meet:
 *  - control: no sign-in; five chats show what the stack itself costs;
 *  - hung: the service accepts every connection and never answers;
 *  - delayed: the service answers each request after DELAY_MS with an empty catalog.
 * Each signed-in chat must have its first send accepted by the mesh within the slowest control chat
 * plus MARGIN_MS, measured in the same run so that machine speed cancels out, and print no
 * refusal, and the service must see no request from them. The delayed mode ends with `cotal sync`,
 * which must still read the catalog.
 *
 * The pins then run against a service that answers at once and lists one space. Each command that
 * needs the catalog must still read it before it runs, against a cache aged past the five-second
 * window: a catalog target, an unregistered name, `--server` alone, no target in a folder with no
 * space, `use`, `meshes list`, `status`, `app-identity` on a miss, and `sync`. A `send` to the
 * registered local mesh, by `--space`, by its folder or by the selection, must send the service no
 * request and succeed; so must one by the selection `up` adopted. Login and the background service's
 * space list keep their own refresh and are not driven here. Last, with this process holding the catalog lock, a `send` to the catalog space must
 * print, while it waits, the line naming the process it waits for.
 *
 * Runs the built binary in a sandboxed COTAL_HOME, XDG_CONFIG_HOME and project root. Needs
 * `nats-server` on PATH.
 *
 * Run: pnpm smoke:chat-catalog-sync-wait
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSmokeSandboxDown, createSuite, freePort, killAndAwaitExit, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const BIN = join(WT, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

/** The suite compares each signed-in chat against its own control burst, run on the same machine in the
 *  same run, so machine speed cancels out: a hung or delayed chat must have its first send accepted
 *  within the slowest control chat plus MARGIN_MS. Measured on loaded runs, fixed chats came within
 *  4.2 s of the slowest control chat (25.2 against 21.0 s), while chats that waited on the refresh were
 *  at least 18.6 s behind it (31.5 against 12.9 s, with 10 s answers). MARGIN_MS sits between the two. */
const MARGIN_MS = 10_000;
/** Control chats wait on nothing; they only need to be served, well inside this. */
const CONTROL_CEILING_MS = 60_000;
/** The delayed service's answer time per request: one refresh (sign-in, then catalog) takes twice
 *  this, so a chat that waits on it falls behind control by more than MARGIN_MS, while each request
 *  stays inside its own 30 s limit. */
const DELAY_MS = 14_000;
/** A chat still unanswered after this is stopped; it covers a waiter refused at 30 s that then
 *  sits through a 30 s request of its own. */
const GIVE_UP_MS = 100_000;
const CHATS = 5;
/** The one space the answering service's catalog lists. */
const CATALOG_SPACE = "catalog-team";

const PORT = await freePort();
const home = mkdtempSync(join(tmpdir(), "cotal-catalogwait-home-"));
const root = mkdtempSync(join(tmpdir(), "cotal-catalogwait-root-"));
const configDir = join(home, "xdg");
const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1",
};
const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cli = (...args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 300_000 };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(process.execPath, [BIN, ...args], options);
};

process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = configDir;
const { saveIdpSession } = await import("@cotal-ai/auth");
const { acquireLock } = await import("@cotal-ai/workspace");

const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
/** A refusal line, or the catalog lock refusal anywhere in the output. */
const refusal = (stderr: string) => plain(stderr).split("\n").find((line) => /^\s*✗ /.test(line) || /space catalog sync/.test(line))?.trim();

/** Wait for the child to close, up to `ms`; stop it if it is still running then. */
async function closeWithin(child: ChildProcess, ms: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([new Promise((r) => child.once("close", r)), new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
  if (child.exitCode === null && child.signalCode === null) await killAndAwaitExit(child, "SIGTERM");
}

/** Start `cotal chat general --stdio`, send one message, and time it to the mesh's answer to that send. */
async function timedChat(name: string): Promise<{ ms: number; served: boolean; stderr: string; exit: number | null }> {
  const started = performance.now();
  const child = spawn(process.execPath, [BIN, "chat", "general", "--stdio", "--name", name], { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", stderr = "";
  const answered = () => out.split("\n").filter(Boolean).some((line) => {
    try { const r = JSON.parse(line) as { type?: string; id?: string; outcome?: string }; return r.type === "result" && r.id === "s1" && (r.outcome === "ok" || r.outcome === "stored"); }
    catch { return false; }
  });
  let giveUp: NodeJS.Timeout | undefined;
  const served = await new Promise<boolean>((done) => {
    child.stdout.on("data", (b: Buffer) => { out += b.toString(); if (answered()) done(true); });
    child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
    child.once("close", () => done(answered()));
    giveUp = setTimeout(() => done(false), GIVE_UP_MS);
    child.stdin.write(`${JSON.stringify({ schemaVersion: 1, type: "send", id: "s1", channel: "general", text: `catalog wait probe ${name}` })}\n`);
  });
  clearTimeout(giveUp);
  const ms = performance.now() - started;
  child.stdin.end();
  await closeWithin(child, 20_000);
  return { ms, served, stderr, exit: child.exitCode };
}

/** Five chats started together; one served-within-bound cell and one no-refusal cell each. Returns the
 *  slowest chat's time to its first served send. */
async function burst(mode: string, boundMs: number, bound: string): Promise<number> {
  const runs = await Promise.all(Array.from({ length: CHATS }, (_, i) => timedChat(`${mode}-${i + 1}`)));
  runs.forEach((r, i) => {
    const line = refusal(r.stderr);
    console.log(`${mode} chat ${i + 1}: served ${r.served} after ${Math.round(r.ms)} ms, exit ${r.exit}; refusal: ${line ?? "none"}`);
    check(`${mode}: chat ${i + 1} has its first send accepted by the local mesh within ${bound}`, r.served && r.ms < boundMs,
      { ms: Math.round(r.ms), boundMs: Math.round(boundMs), served: r.served, exit: r.exit, stderr: plain(r.stderr).slice(-600) });
    check(`${mode}: chat ${i + 1} prints no refusal`, line === undefined, { refusal: line, exit: r.exit });
  });
  return Math.max(...runs.map((r) => r.ms));
}

/** The fixture sign-in service: `hang` holds every request open, `delay` answers each after DELAY_MS. */
async function signInService(mode: "hang" | "delay" | "answer") {
  const counts = { token: 0, catalog: 0 };
  const timers: NodeJS.Timeout[] = [];
  let origin = "";
  const answer = (url: string | undefined, res: ServerResponse) => {
    if (url === "/api/auth/token") {
      const payload = Buffer.from(JSON.stringify({ iss: origin, sub: "fixture-user" })).toString("base64url");
      res.writeHead(200, { "content-type": "application/json", link: `<${origin}/spaces>; rel="https://cotal.ai/relations/space-catalog"` });
      res.end(JSON.stringify({ token: `eyJhbGciOiJub25lIn0.${payload}.` }));
    } else if (url === "/spaces") {
      res.writeHead(200, { "content-type": "application/json" });
      const spaces = mode === "answer" ? [{
        id: `id-${CATALOG_SPACE}`, slug: CATALOG_SPACE, name: CATALOG_SPACE, kind: "team", role: "member",
        registration: { space: CATALOG_SPACE, server: "nats://127.0.0.1:1", tlsRequired: false,
          userAuth: { provider: "cotal", idp: { url: `${origin}/api/auth`, issuer: origin, audience: "catalog" }, endpoints: { url: `${origin}/exchange` } }, sentinelCreds: "test-only" },
      }] : [];
      res.end(JSON.stringify({ v: 1, account: { idpUrl: `${origin}/api/auth`, issuer: origin, sub: "fixture-user" }, spaces }));
    } else res.writeHead(404).end();
  };
  const server = createServer((req, res) => {
    if (req.url === "/api/auth/token") counts.token++;
    if (req.url === "/spaces") counts.catalog++;
    if (mode === "delay") timers.push(setTimeout(() => answer(req.url, res), DELAY_MS));
    else if (mode === "answer") answer(req.url, res);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    counts,
    signIn: () => saveIdpSession(home, `${origin}/api/auth`, { token: "fixture-session", sub: "fixture-user", expiresAt: Math.floor(Date.now() / 1000) + 3600 }),
    close: async () => {
      for (const t of timers) clearTimeout(t);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** Start `cotal <args>` in `cwd` and wait for it to end; this process serves the sign-in service, so
 *  the child is never run synchronously. */
async function run(cwd: string, args: string[]): Promise<{ exit: number | null; output: string }> {
  const child = spawn(process.execPath, [BIN, ...args], { cwd, env: { ...env, COTAL_NO_PROMPT: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (b: Buffer) => { output += b.toString(); });
  child.stderr.on("data", (b: Buffer) => { output += b.toString(); });
  await closeWithin(child, 90_000);
  return { exit: child.exitCode, output: plain(output) };
}

/** Move every cached account's catalog and advertisement times a minute back, so the next command
 *  that refreshes must ask the service: inside the five-second window it would not. */
function ageCatalogCache(): void {
  const path = join(home, "space-catalogs.json");
  const file = JSON.parse(readFileSync(path, "utf8")) as { accounts: Record<string, { fetchedAt?: string; advertisementCheckedAt?: string }> };
  const past = new Date(Date.now() - 60_000).toISOString();
  for (const account of Object.values(file.accounts)) {
    if (account.fetchedAt) account.fetchedAt = past;
    if (account.advertisementCheckedAt) account.advertisementCheckedAt = past;
  }
  writeFileSync(path, JSON.stringify(file, null, 2), { mode: 0o600 });
}

const signOut = () => {
  for (const file of ["idp-sessions.json", "space-catalogs.json"]) rmSync(join(home, file), { force: true });
};

try {
  const space = "catalog-wait";
  check("the fixture space is prepared", cli("space", "create", space, "--json").status === 0);
  const up = cli("up", "--space", space, "--detach", "--server", `nats://127.0.0.1:${PORT}`);
  check("up --detach starts the static stack", up.status === 0, `${up.stdout}${up.stderr}`.slice(-800));
  let answered = false;
  for (let i = 0; i < 15 && !answered; i++) {
    answered = cli("ps").status === 0;
    if (!answered) await sleep(2000);
  }
  check("the detached manager answers", answered);
  check("general is a durable channel", cli("channel", "set", "general", "--delivery", "durable").status === 0);

  console.log("control: no sign-in");
  const slowestControl = await burst("control", CONTROL_CEILING_MS, `${CONTROL_CEILING_MS} ms`);
  const signedInBound = slowestControl + MARGIN_MS;
  console.log(`control: slowest chat ${Math.round(slowestControl)} ms; signed-in chats must be served within ${Math.round(signedInBound)} ms`);
  const relative = `the slowest control chat plus ${MARGIN_MS} ms`;

  console.log("hung: the sign-in service accepts and never answers");
  {
    const idp = await signInService("hang");
    try {
      idp.signIn();
      await burst("hung", signedInBound, relative);
      console.log(`hung: the service received ${idp.counts.token} sign-in and ${idp.counts.catalog} catalog request(s)`);
      check("hung: chats to the registered local mesh send no request to the sign-in service", idp.counts.token + idp.counts.catalog === 0, idp.counts);
    } finally {
      await idp.close();
      signOut();
    }
  }

  console.log(`delayed: the sign-in service answers each request after ${DELAY_MS} ms`);
  {
    const idp = await signInService("delay");
    try {
      idp.signIn();
      await burst("delayed", signedInBound, relative);
      console.log(`delayed: the service received ${idp.counts.token} sign-in and ${idp.counts.catalog} catalog request(s)`);
      check("delayed: chats to the registered local mesh send no request to the sign-in service", idp.counts.token + idp.counts.catalog === 0, idp.counts);
      const before = idp.counts.catalog;
      const sync = spawn(process.execPath, [BIN, "sync", "--json"], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      let syncOut = "";
      sync.stdout.on("data", (b: Buffer) => { syncOut += b.toString(); });
      sync.stderr.on("data", (b: Buffer) => { syncOut += b.toString(); });
      await closeWithin(sync, 90_000);
      check("delayed: `cotal sync` still reads the account catalog and succeeds", sync.exitCode === 0 && idp.counts.catalog > before,
        { exit: sync.exitCode, catalogReads: idp.counts.catalog - before, output: plain(syncOut).slice(-600) });
    } finally {
      await idp.close();
      signOut();
    }
  }

  console.log("pins: which commands ask the sign-in service before they run");
  {
    const idp = await signInService("answer");
    const elsewhere = mkdtempSync(join(tmpdir(), "cotal-catalogwait-elsewhere-"));
    try {
      idp.signIn();
      const synced = await run(root, ["sync", "--json"]);
      check(`pins: \`cotal sync\` reads the catalog and registers "${CATALOG_SPACE}"`, synced.exit === 0 && idp.counts.catalog > 0, { exit: synced.exit, output: synced.output.slice(-600) });
      /** One command run against an aged cache, and whether the service saw a catalog request for it. */
      const asked = async (cwd: string, args: string[]) => {
        ageCatalogCache();
        const before = { ...idp.counts };
        const r = await run(cwd, args);
        const requests = idp.counts.token - before.token + idp.counts.catalog - before.catalog;
        console.log(`pins: cotal ${args.join(" ")}: exit ${r.exit}, ${requests} request(s) to the sign-in service`);
        return { requests, catalogReads: idp.counts.catalog - before.catalog, ...r };
      };
      // `cotal up` at the start of the suite selected its space because none was selected. That
      // adopted selection targets the local mesh from any folder, as one made with `use` does.
      const adopted = await asked(elsewhere, ["send", "-c", "general", "pin"]);
      check("pins: send with the selection `up` adopted for the local mesh sends no request to the sign-in service and succeeds",
        adopted.requests === 0 && adopted.exit === 0, { requests: adopted.requests, exit: adopted.exit, output: adopted.output.slice(-400) });
      // The refresh pins below need no selection, so a folder with no space has no target of its own.
      const cleared = await run(root, ["use", "--clear"]);
      check("pins: use --clear clears the selection before the refresh pins", cleared.exit === 0, cleared.output.slice(-400));
      const refreshes: Array<[string, string, string[]]> = [
        ["a target that comes from the catalog", root, ["send", "-c", "general", "pin", "--space", CATALOG_SPACE]],
        ["a --space name not registered here", root, ["send", "-c", "general", "pin", "--space", "not-registered-here"]],
        ["--server without --space", root, ["send", "-c", "general", "pin", "--server", `nats://127.0.0.1:${PORT}`]],
        ["no target flags in a folder with no space and no selection", elsewhere, ["send", "-c", "general", "pin"]],
        ["bare use", root, ["use"]],
        ["meshes list", root, ["meshes", "list"]],
        ["bare status", root, ["status"]],
        ["app-identity on an unregistered name", root, ["app-identity", "provision", "--name", "pin", "--space", "not-registered-here"]],
        ["sync", root, ["sync", "--json"]],
      ];
      for (const [entry, cwd, args] of refreshes) {
        const r = await asked(cwd, args);
        check(`pins: ${entry} still reads the account catalog before it runs`, r.catalogReads > 0, { requests: r.requests, exit: r.exit, output: r.output.slice(-400) });
      }
      const local: Array<[string, string, string[]]> = [
        ["send with --space naming the registered local mesh", elsewhere, ["send", "-c", "general", "pin", "--space", "catalog-wait"]],
        ["send with no target flags in the local mesh's folder", root, ["send", "-c", "general", "pin"]],
      ];
      for (const [entry, cwd, args] of local) {
        const r = await asked(cwd, args);
        check(`pins: ${entry} sends no request to the sign-in service and succeeds`, r.requests === 0 && r.exit === 0, { requests: r.requests, exit: r.exit, output: r.output.slice(-400) });
      }
      const selected = await run(root, ["use", "catalog-wait"]);
      check("pins: use selects the registered local mesh", selected.exit === 0, selected.output.slice(-400));
      const r = await asked(elsewhere, ["send", "-c", "general", "pin"]);
      check("pins: send with the registered local mesh selected sends no request to the sign-in service and succeeds", r.requests === 0 && r.exit === 0, { requests: r.requests, exit: r.exit, output: r.output.slice(-400) });
      await run(root, ["use", "--clear"]);

      // A command that needs the catalog and finds another process refreshing it says what it waits
      // for. This process holds the lock; the line must appear while it does.
      ageCatalogCache();
      const held = acquireLock(join(home, "space-catalogs.lock"), { label: "space catalog sync", waitMs: 0 });
      const waitLine = `waiting for another cotal command (pid ${process.pid}) to finish refreshing the space catalog`;
      const waiter = spawn(process.execPath, [BIN, "send", "-c", "general", "pin", "--space", CATALOG_SPACE], { cwd: root, env: { ...env, COTAL_NO_PROMPT: "1" }, stdio: ["ignore", "ignore", "pipe"] });
      let waiterErr = "";
      let giveUp: NodeJS.Timeout | undefined;
      const sawLine = await new Promise<boolean>((done) => {
        waiter.stderr.on("data", (b: Buffer) => { waiterErr += b.toString(); if (plain(waiterErr).includes(waitLine)) done(true); });
        waiter.once("close", () => done(plain(waiterErr).includes(waitLine)));
        giveUp = setTimeout(() => done(false), 40_000);
      });
      clearTimeout(giveUp);
      const stillWaiting = waiter.exitCode === null;
      held.release();
      await closeWithin(waiter, 60_000);
      console.log(`wait line: ${sawLine ? "printed" : "not printed"} while the lock was held; the waiter ${stillWaiting ? "was still waiting" : `had exited ${waiter.exitCode}`}`);
      check("wait line: a command whose catalog target waits on another refresh says so on stderr while it waits", sawLine && stillWaiting,
        { expected: waitLine, stderr: plain(waiterErr).slice(-600) });
    } finally {
      await idp.close();
      signOut();
      rmSync(elsewhere, { recursive: true, force: true });
    }
  }
} finally {
  const down = cli("down", "--yes");
  check("down stops the stack", down.status === 0, `${down.stdout}${down.stderr}`.slice(-600));
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  finish();
}
