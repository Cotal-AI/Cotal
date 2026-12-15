/**
 * Computer logout guards (`cotal logout`, `runDesktopBridge`, and `serveDaemon`):
 *  G7   daemon socket `logout` rejects non-boolean `local` and `stopAgents` with `BAD_FIELD`;
 *  G6   an unreadable cached login file refuses `SCHEMA_INVALID` (exit 1) without contacting the provider;
 *  G1   an unusable mesh record while the daemon is running names the file and one working step whose execution lets retry sign out;
 *  G1b  a corrupt `account-spaces.json` while the daemon is running names that file (not the space registry) and one working step whose execution lets retry sign out;
 *  G1c  an unreadable daemon directory while the daemon is running names the directory and one working step whose execution lets retry sign out;
 *  G8   a live daemon holding the lock in another `XDG_RUNTIME_DIR` refuses via `otherRuntimeRefusal` instead of claiming the service is stopped;
 *  G2   a corrupt `account-spaces.json` when the daemon is stopped names the real `COTAL_HOME` file and one working step whose execution lets retry sign out;
 *  G3   an unusable mesh record when the daemon is stopped names the real file and one working step whose execution lets retry sign out;
 *  G3b  an unreadable daemon directory when the daemon is stopped names the real directory and one working step whose execution lets retry sign out;
 *  G4   a private missing `XDG_RUNTIME_DIR` (`NO_RUNTIME_DIR`) refuses when hosted artifacts exist and signs out cleanly when none exist (G4b), never touching `/run/user/<uid>`;
 *  G5   a stopped daemon (foreground G5a, stopped-by-person CLI G5b, stopped-by-person Desktop bridge G5c) disconnects spaces and signs out in-process without starting the service or clearing `service-stopped-by-you`.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { lstatSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { PassThrough, Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { peerCredentials } from "@cotal-ai/seat";
import { loadIdpSession, normalizeIdpUrl, saveIdpSession } from "@cotal-ai/auth";
import { meshFile, recordMesh, spaceKey, spaceSegment } from "@cotal-ai/workspace";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { runDesktopBridge, sanitizeDesktopLogoutError, sanitizeDesktopLogoutResult } from "../daemon/desktop.js";
import { daemonPaths } from "../daemon/endpoint.js";
import { personStopped, unitReceiptFile } from "../daemon/install.js";
import { fixSingleOwnedEntryMode, repairLogoutLocalPermissions } from "../daemon/logout-computer.js";
import { serveDaemon } from "../daemon/server.js";

if (process.platform !== "linux") skipSuite(`daemon-logout-guards smoke: Linux only; skipped on ${process.platform}`);
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const cliEntry = join(repo, "bin", "dist", "cotal.js");
const root = mkdtempSync(join(tmpdir(), "dlg-"));
chmodSync(root, 0o700);
const home = join(root, "home");
const rtDir = join(root, "rt");
const otherRtDir = join(root, "other-rt");
const absentRtDir = join(root, "absent-rt");
/** Hides /run/user/<uid>, so an unusable configured runtime is refused as on a machine with no per-user directory. */
const noPerUserRuntime = new URL("fixtures/no-per-user-runtime.mjs", import.meta.url).href;
const configDir = join(root, "config");
const nativeDir = join(root, "native");
const systemctlLog = join(root, "systemctl-calls.log");
for (const dir of [home, rtDir, otherRtDir, configDir, nativeDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = rtDir;
process.env.XDG_CONFIG_HOME = configDir;
process.env.PATH = `${nativeDir}:${process.env.PATH ?? ""}`;
process.env.DO_NOT_TRACK = "1";

writeFileSync(
  join(nativeDir, "systemctl"),
  `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(systemctlLog)}, args + "\\n");
if (args === "--user show-environment") { console.log(${JSON.stringify(`XDG_CONFIG_HOME=${configDir}`)}); process.exit(0); }
if (args.startsWith("--user show --no-pager --property=ActiveState --value ")) { console.log("inactive"); process.exit(0); }
process.exit(89);
`,
  { mode: 0o700 },
);
for (const cmd of ["loginctl", "launchctl", "schtasks"]) {
  writeFileSync(join(nativeDir, cmd), "#!/bin/sh\nexit 89\n", { mode: 0o700 });
}

const SESSION = "dlg-session-handle-not-a-secret";
let signOutRequests = 0;
const idpServer = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/sign-out" && req.method === "POST") {
    signOutRequests++;
    if (req.headers.authorization !== `Bearer ${SESSION}`) { res.writeHead(401); res.end("{}"); return; }
    res.end("{}");
    return;
  }
  res.writeHead(404);
  res.end("{}");
});

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, JSON.stringify(extra ?? "")?.slice(0, 600)); }
};

const peerUid = (s: Socket) => peerCredentials(s).uid;
async function askSocket(socket: string, frame: Record<string, unknown>): Promise<Record<string, any>> {
  const sock = netConnect(socket);
  await new Promise<void>((res, rej) => { sock.once("connect", () => res()); sock.once("error", rej); });
  sock.write(`${JSON.stringify(frame)}\n`);
  sock.setEncoding("utf8");
  let buf = "";
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { sock.destroy(); reject(new Error("socket reply timed out")); }, 10_000);
      sock.on("data", (c: string) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) { clearTimeout(timer); resolve(JSON.parse(buf.slice(0, nl)) as Record<string, any>); }
      });
      sock.once("error", err => { clearTimeout(timer); reject(err); });
    });
  } finally { sock.destroy(); }
}

function cliEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: `${nativeDir}:${process.env.PATH ?? ""}`,
    HOME: home,
    COTAL_HOME: home,
    XDG_CONFIG_HOME: configDir,
    XDG_DATA_HOME: join(root, "data"),
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_RUNTIME_DIR: rtDir,
    TMPDIR: tmpdir(),
    COTAL_SKIP_CONNECTOR_SEED: "1",
    COTAL_TELEMETRY: "off",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return smokeTelemetryEnv(env);
}

function runLogoutCli(args: string[], overrides: Record<string, string | undefined> = {}, timeoutMs = 30_000) {
  const env = cliEnv(overrides);
  return new Promise<{ code: number | null; out: string; err: string; doc?: Record<string, any> }>((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, "logout", ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", b => { out += String(b); });
    child.stderr.on("data", b => { err += String(b); });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`logout CLI timed out after ${timeoutMs}ms: stdout=${out.slice(0, 200)} stderr=${err.slice(0, 200)}`));
        return;
      }
      let doc: Record<string, any> | undefined;
      try { doc = JSON.parse(out) as Record<string, any>; } catch {}
      resolve({ code, out, err, doc });
    });
  });
}

function runPrintedRemedyStep(remedy: unknown, overrides: Record<string, string | undefined> = {}): { step?: string; status: number | null; stderr: string } {
  const text = String(remedy ?? "");
  const matches = [...text.matchAll(/`([^`]+)`/g)].map(m => m[1]!).filter(cmd => !cmd.startsWith("cotal logout"));
  const step = matches[0];
  if (!step) return { status: -1, stderr: `no executable step in remedy: ${text}` };
  const ran = spawnSync("/bin/sh", ["-c", step], { cwd: root, env: cliEnv(overrides), encoding: "utf8", timeout: 10_000 });
  return { step, status: ran.status, stderr: ran.stderr ?? "" };
}

let daemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
try {
  await new Promise<void>(resolve => idpServer.listen(0, "127.0.0.1", resolve));
  const idpOrigin = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
  const idpUrl = `${idpOrigin}/api/auth`;
  const normalized = normalizeIdpUrl(idpUrl);
  const sub = "guard-owner";
  const ownerKey = createHash("sha256").update(`${new URL(normalized).origin}\0${sub}`).digest("hex");
  const space = "guard-space";
  const paths = daemonPaths({ XDG_RUNTIME_DIR: rtDir });
  const meshesDir = join(home, "meshes");
  const daemonRoot = join(home, "daemon");
  const daemonSpaceDir = join(daemonRoot, spaceSegment(space));
  const accountSpacesFile = join(daemonRoot, "account-spaces.json");
  const signedOutAccountFile = join(daemonRoot, "signed-out-account.json");
  const brokenMesh = join(meshesDir, "broken.json");

  const seedMeshAndSession = (withArtifact = false) => {
    rmSync(signedOutAccountFile, { force: true });
    recordMesh({
      space,
      server: "nats://127.0.0.1:1",
      root,
      mode: "user",
      origin: "catalog",
      catalogOwner: ownerKey,
      userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: idpUrl, audience: "cotal" } },
      ts: new Date().toISOString(),
    });
    saveIdpSession(home, idpUrl, { token: SESSION, sub, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    if (withArtifact) {
      mkdirSync(daemonSpaceDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(daemonSpaceDir, "service-connect.json"), JSON.stringify({ v: 1, space }), { mode: 0o600 });
    }
  };

  seedMeshAndSession();

  // Running daemon checks (G7, G6, G1, G1b, G1c, G8).
  daemon = await serveDaemon({ paths, sessionDir: home, version: "0.186.0", peerUid });

  for (const [id, payload] of [
    ["bad-local", { v: 1, id: "bad-local", op: "logout", idp: idpUrl, local: "yes" }],
    ["bad-stop", { v: 1, id: "bad-stop", op: "logout", idp: idpUrl, stopAgents: 1 }],
  ] as const) {
    const reply = await askSocket(paths.socket, payload);
    check(`G7 daemon socket refuses ${id} with BAD_FIELD`, reply.ok === false && reply.error?.code === "BAD_FIELD" && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, reply);
  }

  const sessionsFile = join(home, "idp-sessions.json");
  writeFileSync(sessionsFile, "{corrupt-session", { mode: 0o600 });
  const g6 = await runLogoutCli(["--idp", idpUrl, "--json"]);
  check("G6 unreadable cached login refuses SCHEMA_INVALID (exit 1) without revoking", g6.code === 1 && g6.doc?.error?.code === "SCHEMA_INVALID" && signOutRequests === 0, g6);
  rmSync(sessionsFile, { force: true });
  seedMeshAndSession();

  // G1: running daemon + unusable mesh record -> names brokenMesh and a working step -> retry succeeds.
  mkdirSync(meshesDir, { recursive: true, mode: 0o700 });
  writeFileSync(brokenMesh, "{corrupt-mesh", { mode: 0o600 });
  try {
    const beforeReqs = signOutRequests;
    const g1 = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msg = String(g1.doc?.error?.message ?? "");
    const remedy = String(g1.doc?.error?.remedy ?? "");
    check("G1 running daemon names the unusable mesh file and not daemon spaces",
      g1.code === 2 && g1.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
      && msg.includes(brokenMesh) && !msg.includes("~/.cotal") && !remedy.includes("~/.cotal")
      && !remedy.includes("daemon spaces") && !remedy.includes("daemon serve")
      && signOutRequests === beforeReqs && loadIdpSession(home, idpUrl) !== undefined,
      g1);
    const fix1 = runPrintedRemedyStep(remedy);
    const g1Retry = fix1.status === 0 ? await runLogoutCli(["--idp", idpUrl, "--json"]) : undefined;
    check("G1a running the printed mesh remedy step lets the retry sign out",
      fix1.status === 0 && g1Retry?.code === 0 && signOutRequests === beforeReqs + 1 && loadIdpSession(home, idpUrl) === undefined,
      { fix1, g1Retry });
  } finally {
    rmSync(brokenMesh, { force: true });
    rmSync(`${brokenMesh}.bak`, { force: true });
  }
  seedMeshAndSession();

  // G1b: running daemon + corrupt account-spaces.json -> names accountSpacesFile (not space registry) -> printed step -> retry succeeds.
  mkdirSync(daemonRoot, { recursive: true, mode: 0o700 });
  writeFileSync(accountSpacesFile, "{corrupt-account-spaces", { mode: 0o600 });
  try {
    const beforeReqs = signOutRequests;
    const g1b = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msg = String(g1b.doc?.error?.message ?? "");
    const remedy = String(g1b.doc?.error?.remedy ?? "");
    check("G1b running daemon names corrupt account-spaces.json (not space registry) and a working step",
      g1b.code === 2 && g1b.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
      && msg.includes("saved space state") && !msg.includes("local space registry")
      && msg.includes(accountSpacesFile) && !msg.includes("~/.cotal") && !remedy.includes("~/.cotal")
      && !remedy.includes("daemon spaces") && !remedy.includes("daemon serve")
      && signOutRequests === beforeReqs && loadIdpSession(home, idpUrl) !== undefined,
      g1b);
    const fix1b = runPrintedRemedyStep(remedy);
    const g1bRetry = fix1b.status === 0 ? await runLogoutCli(["--idp", idpUrl, "--json"]) : undefined;
    check("G1b-retry running the printed account-spaces remedy step lets the retry sign out",
      fix1b.status === 0 && g1bRetry?.code === 0 && signOutRequests === beforeReqs + 1 && loadIdpSession(home, idpUrl) === undefined,
      { fix1b, g1bRetry });
  } finally {
    rmSync(accountSpacesFile, { force: true });
    rmSync(`${accountSpacesFile}.bak`, { force: true });
  }
  seedMeshAndSession(true);

  // G1c: running daemon + unreadable daemon directory -> names daemonRoot and chmod step -> retry succeeds.
  chmodSync(daemonRoot, 0o000);
  try {
    const beforeReqs = signOutRequests;
    const g1c = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msg = String(g1c.doc?.error?.message ?? "");
    const remedy = String(g1c.doc?.error?.remedy ?? "");
    check("G1c running daemon names unreadable daemon directory and a working step",
      g1c.code === 2 && g1c.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
      && msg.includes("daemon directory") && msg.includes(daemonRoot)
      && signOutRequests === beforeReqs && loadIdpSession(home, idpUrl) !== undefined,
      g1c);
    const fix1c = runPrintedRemedyStep(remedy);
    const g1cRetry = fix1c.status === 0 ? await runLogoutCli(["--idp", idpUrl, "--json"]) : undefined;
    check("G1c-retry running the printed daemon-directory remedy step lets the retry sign out",
      fix1c.status === 0 && g1cRetry?.code === 0 && signOutRequests === beforeReqs + 1 && loadIdpSession(home, idpUrl) === undefined,
      { fix1c, g1cRetry });
  } finally {
    try { chmodSync(daemonRoot, 0o700); } catch {}
  }
  seedMeshAndSession(true);

  // G8 (C1): live daemon holding the lock in rtDir while CLI uses otherRtDir -> otherRuntimeRefusal, not "stopped".
  const beforeG8Reqs = signOutRequests;
  const g8 = await runLogoutCli(["--idp", idpUrl, "--json"], { XDG_RUNTIME_DIR: otherRtDir });
  check("G8 live daemon in another XDG_RUNTIME_DIR refuses via otherRuntimeRefusal instead of claiming stopped",
    g8.code === 2
    && String(g8.doc?.error?.message ?? "").includes("different runtime directory")
    && !String(g8.doc?.error?.message ?? "").includes("background service is stopped")
    && String(g8.doc?.error?.remedy ?? "").includes("XDG_RUNTIME_DIR")
    && signOutRequests === beforeG8Reqs && loadIdpSession(home, idpUrl) !== undefined,
    g8);

  const callBridge = async (req: Record<string, unknown>) => {
    const out = new PassThrough();
    let raw = "";
    out.setEncoding("utf8");
    out.on("data", chunk => { raw += chunk; });
    await runDesktopBridge({
      version: "0.186.0",
      peerUid,
      resolveTarget: () => ({ paths }),
      input: Readable.from([`${JSON.stringify(req)}\n`]),
      output: out,
    });
    return JSON.parse(raw.trim().split("\n").pop() ?? "{}") as Record<string, any>;
  };
  const bridgeReplyClean = (frame: Record<string, any>) => {
    const errText = `${frame.error?.message ?? ""}\n${frame.error?.remedy ?? ""}\n${JSON.stringify(frame.error?.detail ?? {})}`;
    return !/[`]|cotal\s|chmod\s|mv\s/.test(errText) && !errText.includes(home) && !errText.includes(root);
  };

  // G8b: running daemon Desktop bridge permissions + damaged localOnly recovery across the live socket.
  writeFileSync(accountSpacesFile, JSON.stringify({ v: 1, spaces: { [space]: { owner: ownerKey, id: "sp-id-1", revision: 1 } } }), { mode: 0o000 });
  try {
    const liveRefusedPerm = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    const beforeLiveFix = signOutRequests;
    const liveFixedPerm = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
    check("G8b running daemon Desktop bridge permissions refusal + fixPermissions sign-out has no command or path",
      liveRefusedPerm.ok === false
      && liveRefusedPerm.error?.detail?.file === "account-spaces"
      && liveRefusedPerm.error?.detail?.fix === "permissions"
      && bridgeReplyClean(liveRefusedPerm)
      && liveFixedPerm.ok === true
      && liveFixedPerm.result?.localLoginCleared === true
      && signOutRequests === beforeLiveFix + 1
      && loadIdpSession(home, idpUrl) === undefined,
      { liveRefusedPerm, liveFixedPerm });
  } finally {
    try { chmodSync(accountSpacesFile, 0o600); } catch {}
    rmSync(accountSpacesFile, { force: true });
  }
  seedMeshAndSession(true);
  writeFileSync(brokenMesh, "{corrupt-mesh-live", { mode: 0o600 });
  try {
    const beforeLiveLocal = signOutRequests;
    const liveRefusedDamaged = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    const liveLocalOut = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    check("G8c running daemon Desktop bridge damaged meshes refusal + localOnly sign-out leaves file untouched",
      liveRefusedDamaged.ok === false
      && liveRefusedDamaged.error?.detail?.file === "meshes"
      && liveRefusedDamaged.error?.detail?.fix === "damaged"
      && bridgeReplyClean(liveRefusedDamaged)
      && liveLocalOut.ok === true
      && liveLocalOut.result?.localLoginCleared === true
      && signOutRequests === beforeLiveLocal
      && readFileSync(brokenMesh, "utf8") === "{corrupt-mesh-live"
      && !existsSync(`${brokenMesh}.bak`)
      && loadIdpSession(home, idpUrl) === undefined,
      { liveRefusedDamaged, liveLocalOut });
  } finally {
    rmSync(brokenMesh, { force: true });
  }
  // G8d (B4a & B4b): another account's damaged manager-cleanup.json never blocks this account's sign-out; this account's own damaged manager-cleanup.json names that file (never daemon directory + chmod) and its printed step lets retry sign out.
  const foreignDir = join(daemonRoot, spaceSegment("foreign-acct-space"));
  mkdirSync(foreignDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(foreignDir, "manager-cleanup.json"), "{foreign-corrupt-cleanup", { mode: 0o600 });
  try {
    seedMeshAndSession(true);
    const beforeB4a = signOutRequests;
    const g8dForeign = await runLogoutCli(["--idp", idpUrl, "--json"]);
    check("G8d-foreign another account's damaged manager-cleanup.json does not block this account's sign-out",
      g8dForeign.code === 0
      && signOutRequests === beforeB4a + 1
      && loadIdpSession(home, idpUrl) === undefined
      && readFileSync(join(foreignDir, "manager-cleanup.json"), "utf8") === "{foreign-corrupt-cleanup",
      g8dForeign);
  } finally {
    rmSync(foreignDir, { recursive: true, force: true });
  }

  seedMeshAndSession(true);
  // Remove space from savedSpaces so targetSpacesForLogout enters the user-auth status check on this account's space.
  rmSync(accountSpacesFile, { force: true });
  const ownCleanupFile = join(daemonSpaceDir, "manager-cleanup.json");
  writeFileSync(ownCleanupFile, "{own-corrupt-cleanup", { mode: 0o600 });
  try {
    const g8dOwn = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msgOwn = String(g8dOwn.doc?.error?.message ?? "");
    const remOwn = String(g8dOwn.doc?.error?.remedy ?? "");
    check("G8d-own own space's damaged manager-cleanup.json names that file with mv remedy and never blames daemon directory",
      g8dOwn.code === 2
      && msgOwn.includes(ownCleanupFile)
      && !msgOwn.includes("daemon directory")
      && !remOwn.includes("chmod u+rwx")
      && remOwn.includes("mv "),
      g8dOwn);
    const fixOwn = runPrintedRemedyStep(remOwn);
    const retryOwn = await runLogoutCli(["--idp", idpUrl, "--json"]);
    check("G8d-own-retry running printed manager-cleanup remedy lets retry sign out",
      fixOwn.status === 0 && retryOwn.code === 0 && loadIdpSession(home, idpUrl) === undefined,
      { fixOwn, retryOwn });
  } finally {
    rmSync(ownCleanupFile, { force: true });
    rmSync(`${ownCleanupFile}.bak`, { force: true });
  }
  seedMeshAndSession(true);

  await daemon.close();
  daemon = undefined;

  // Stopped daemon checks (G2, G3, G3b, G4, G4b, G5a, G5b, G5c).
  seedMeshAndSession(true);

  // G2: stopped daemon + corrupt account-spaces.json -> names real COTAL_HOME path -> printed step -> retry disconnects & signs out.
  rmSync(meshesDir, { recursive: true, force: true });
  writeFileSync(accountSpacesFile, "{corrupt-account-spaces", { mode: 0o600 });
  try {
    const beforeReqs = signOutRequests;
    const g2 = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msg = String(g2.doc?.error?.message ?? "");
    const remedy = String(g2.doc?.error?.remedy ?? "");
    check("G2 stopped daemon names corrupt account-spaces.json under COTAL_HOME without daemon serve",
      g2.code === 2 && g2.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
      && msg.includes(accountSpacesFile) && !msg.includes("~/.cotal") && !remedy.includes("~/.cotal")
      && !remedy.includes("daemon serve") && !remedy.includes("daemon spaces")
      && signOutRequests === beforeReqs && loadIdpSession(home, idpUrl) !== undefined,
      g2);
    recordMesh({
      space,
      server: "nats://127.0.0.1:1",
      root,
      mode: "user",
      origin: "catalog",
      catalogOwner: ownerKey,
      userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: idpUrl, audience: "cotal" } },
      ts: new Date().toISOString(),
    });
    const fix2 = runPrintedRemedyStep(remedy);
    const g2Retry = fix2.status === 0 ? await runLogoutCli(["--idp", idpUrl, "--json"]) : undefined;
    check("G2a running the printed account-spaces remedy step when stopped lets retry disconnect and sign out",
      fix2.status === 0 && g2Retry?.code === 0 && signOutRequests === beforeReqs + 1
      && !existsSync(join(daemonSpaceDir, "service-connect.json")) && loadIdpSession(home, idpUrl) === undefined,
      { fix2, g2Retry });
  } finally {
    rmSync(accountSpacesFile, { force: true });
    rmSync(`${accountSpacesFile}.bak`, { force: true });
  }
  seedMeshAndSession(true);

  // G3: stopped daemon + unusable mesh record -> names brokenMesh -> printed step -> retry disconnects & signs out.
  writeFileSync(brokenMesh, "{corrupt-mesh", { mode: 0o600 });
  try {
    const beforeReqs = signOutRequests;
    const g3 = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msg = String(g3.doc?.error?.message ?? "");
    const remedy = String(g3.doc?.error?.remedy ?? "");
    check("G3 stopped daemon names unusable mesh file without daemon spaces",
      g3.code === 2 && g3.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
      && msg.includes(brokenMesh) && !remedy.includes("daemon spaces") && !remedy.includes("daemon serve")
      && signOutRequests === beforeReqs && loadIdpSession(home, idpUrl) !== undefined,
      g3);
    const fix3 = runPrintedRemedyStep(remedy);
    const g3Retry = fix3.status === 0 ? await runLogoutCli(["--idp", idpUrl, "--json"]) : undefined;
    check("G3a running the printed mesh remedy step when stopped lets retry disconnect and sign out",
      fix3.status === 0 && g3Retry?.code === 0 && signOutRequests === beforeReqs + 1
      && !existsSync(join(daemonSpaceDir, "service-connect.json")) && loadIdpSession(home, idpUrl) === undefined,
      { fix3, g3Retry });
  } finally {
    rmSync(brokenMesh, { force: true });
    rmSync(`${brokenMesh}.bak`, { force: true });
  }
  seedMeshAndSession(true);

  // G3b: stopped daemon + unreadable daemon directory -> names daemonRoot and chmod step -> retry disconnects & signs out.
  chmodSync(daemonRoot, 0o000);
  try {
    const beforeReqs = signOutRequests;
    const g3b = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const msg = String(g3b.doc?.error?.message ?? "");
    const remedy = String(g3b.doc?.error?.remedy ?? "");
    check("G3b stopped daemon names unreadable daemon directory and a working step",
      g3b.code === 2 && g3b.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
      && msg.includes("daemon directory") && msg.includes(daemonRoot)
      && signOutRequests === beforeReqs && loadIdpSession(home, idpUrl) !== undefined,
      g3b);
    const fix3b = runPrintedRemedyStep(remedy);
    const g3bRetry = fix3b.status === 0 ? await runLogoutCli(["--idp", idpUrl, "--json"]) : undefined;
    check("G3b-retry running the printed daemon-directory step when stopped lets retry disconnect and sign out",
      fix3b.status === 0 && g3bRetry?.code === 0 && signOutRequests === beforeReqs + 1
      && !existsSync(join(daemonSpaceDir, "service-connect.json")) && loadIdpSession(home, idpUrl) === undefined,
      { fix3b, g3bRetry });
  } finally {
    try { chmodSync(daemonRoot, 0o700); } catch {}
  }
  seedMeshAndSession(true);

  // G4 (B2): private missing XDG_RUNTIME_DIR reaches NO_RUNTIME_DIR without touching /run/user/<uid>.
  const beforeG4Reqs = signOutRequests;
  const g4 = await runLogoutCli(["--idp", idpUrl, "--json"], { XDG_RUNTIME_DIR: absentRtDir, NODE_OPTIONS: `--import ${noPerUserRuntime}` });
  check("G4 private missing XDG_RUNTIME_DIR reaches NO_RUNTIME_DIR and refuses when hosted artifacts exist",
    g4.code === 2 && g4.doc?.error?.code === "DEPENDENCY_UNAVAILABLE"
    && String(g4.doc?.error?.message ?? "").includes(absentRtDir)
    && signOutRequests === beforeG4Reqs && loadIdpSession(home, idpUrl) !== undefined,
    g4);

  // G5a (B3): stopped foreground daemon with held artifacts disconnects in-process and signs out without starting a daemon.
  const beforeG5aReqs = signOutRequests;
  const g5a = await runLogoutCli(["--idp", idpUrl, "--json"]);
  check("G5a stopped foreground daemon disconnects held spaces and signs out without starting a daemon",
    g5a.code === 0 && signOutRequests === beforeG5aReqs + 1
    && Array.isArray(g5a.doc?.result?.disconnectedSpaces) && g5a.doc.result.disconnectedSpaces.includes(space)
    && !existsSync(join(daemonSpaceDir, "service-connect.json"))
    && existsSync(signedOutAccountFile)
    && loadIdpSession(home, idpUrl) === undefined,
    g5a);

  // G5b (B3): installed service stopped by the person -> CLI logout disconnects & signs out, keeps service stopped and marker intact.
  const unit = "cotal-daemon.service";
  const unitDir = join(configDir, "systemd", "user");
  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  const unitPath = join(unitDir, unit);
  const unitBytes = `[Unit]\nDescription=Cotal machine daemon\n\n[Service]\nType=simple\nExecStart="${process.execPath}" "${cliEntry}" daemon serve\nRestart=always\n\n[Install]\nWantedBy=default.target\n`;
  writeFileSync(unitPath, unitBytes, { mode: 0o600 });
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  writeFileSync(unitReceiptFile(paths), `${JSON.stringify({ v: 1, unit, unitPath, unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  writeFileSync(join(paths.state, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
  rmSync(systemctlLog, { force: true });
  seedMeshAndSession(true);

  const beforeG5bReqs = signOutRequests;
  const g5b = await runLogoutCli(["--idp", idpUrl, "--plain"]);
  const ctlCallsAfterCli = existsSync(systemctlLog) ? readFileSync(systemctlLog, "utf8") : "";
  check("G5b stopped-by-person service signs out via CLI, keeps service stopped and marker intact, and never mentions daemon start",
    g5b.code === 0 && signOutRequests === beforeG5bReqs + 1
    && !g5b.out.includes("daemon start") && !g5b.err.includes("daemon start")
    && g5b.out.includes(space)
    && !existsSync(join(daemonSpaceDir, "service-connect.json"))
    && existsSync(signedOutAccountFile)
    && personStopped(paths) === true
    && !/\b(start|enable)\b/.test(ctlCallsAfterCli)
    && loadIdpSession(home, idpUrl) === undefined,
    { g5b, ctlCallsAfterCli, personStopped: personStopped(paths) });

  // G5c (B3): installed service stopped by the person -> Desktop bridge logout disconnects & signs out while keeping marker intact.
  seedMeshAndSession(true);
  const beforeG5cReqs = signOutRequests;
  const bridgeOut = new PassThrough();
  let bridgeRaw = "";
  bridgeOut.setEncoding("utf8");
  bridgeOut.on("data", chunk => { bridgeRaw += chunk; });
  await runDesktopBridge({
    version: "0.186.0",
    resolveTarget: () => ({ paths }),
    input: Readable.from([`${JSON.stringify({ op: "logout", idp: idpUrl, stopAgents: true })}\n`]),
    output: bridgeOut,
  });
  const bridgeFrame = JSON.parse(bridgeRaw.trim().split("\n").pop() ?? "{}") as Record<string, any>;
  check("G5c stopped-by-person service signs out via Desktop bridge and keeps service stopped and marker intact",
    bridgeFrame.ok === true && bridgeFrame.result?.localLoginCleared === true
    && signOutRequests === beforeG5cReqs + 1
    && Array.isArray(bridgeFrame.result?.disconnectedSpaces) && bridgeFrame.result.disconnectedSpaces.includes(space)
    && !existsSync(join(daemonSpaceDir, "service-connect.json"))
    && existsSync(signedOutAccountFile)
    && personStopped(paths) === true
    && loadIdpSession(home, idpUrl) === undefined,
    bridgeFrame);

  // G4b positive control: private missing XDG_RUNTIME_DIR with no hosted artifacts falls back to direct sign-out.
  rmSync(daemonSpaceDir, { recursive: true, force: true });
  rmSync(accountSpacesFile, { force: true });
  seedMeshAndSession(false);
  const beforeG4bReqs = signOutRequests;
  const g4Clean = await runLogoutCli(["--idp", idpUrl, "--json"], { XDG_RUNTIME_DIR: absentRtDir, NODE_OPTIONS: `--import ${noPerUserRuntime}` });
  check("G4b private missing XDG_RUNTIME_DIR with no hosted artifacts signs out cleanly",
    g4Clean.code === 0 && signOutRequests === beforeG4bReqs + 1 && loadIdpSession(home, idpUrl) === undefined,
    g4Clean);

  // G9: .bak collision safety — existing .bak file or folder is never overwritten or nested into.
  seedMeshAndSession(true);
  mkdirSync(`${daemonRoot}.bak`, { recursive: true, mode: 0o700 });
  writeFileSync(join(`${daemonRoot}.bak`, "sentinel.txt"), "keep-folder", { mode: 0o600 });
  writeFileSync(`${accountSpacesFile}.bak`, "keep-file", { mode: 0o600 });
  writeFileSync(accountSpacesFile, "{corrupt-again", { mode: 0o600 });
  try {
    const g9File = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const remedyFile = String(g9File.doc?.error?.remedy ?? "");
    const fix9File = runPrintedRemedyStep(remedyFile);
    check("G9a CLI .bak remedy chooses an unused backup name and never overwrites an existing .bak file",
      fix9File.status === 0
      && readFileSync(`${accountSpacesFile}.bak`, "utf8") === "keep-file"
      && existsSync(`${accountSpacesFile}.bak.1`),
      { g9File, fix9File });
  } finally {
    rmSync(accountSpacesFile, { force: true });
    rmSync(`${accountSpacesFile}.bak`, { force: true });
    rmSync(`${accountSpacesFile}.bak.1`, { force: true });
  }
  rmSync(daemonRoot, { recursive: true, force: true });
  writeFileSync(daemonRoot, "not-a-directory", { mode: 0o600 });
  try {
    const g9Dir = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const remedyDir = String(g9Dir.doc?.error?.remedy ?? "");
    const fix9Dir = runPrintedRemedyStep(remedyDir);
    check("G9b CLI .bak remedy never nests into an existing .bak directory",
      fix9Dir.status === 0
      && readFileSync(join(`${daemonRoot}.bak`, "sentinel.txt"), "utf8") === "keep-folder"
      && !existsSync(join(`${daemonRoot}.bak`, "daemon"))
      && existsSync(`${daemonRoot}.bak.1`),
      { g9Dir, fix9Dir });
  } finally {
    rmSync(daemonRoot, { recursive: true, force: true });
    rmSync(`${daemonRoot}.bak`, { recursive: true, force: true });
    rmSync(`${daemonRoot}.bak.1`, { recursive: true, force: true });
  }

  // G10: Desktop bridge permissions case across all 4 files -> structured {file, fix:"permissions"}, zero command/path/id, and fixPermissions restores mode + signs out without starting service.
  seedMeshAndSession(true);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  writeFileSync(unitReceiptFile(paths), `${JSON.stringify({ v: 1, unit, unitPath, unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  writeFileSync(join(paths.state, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
  writeFileSync(accountSpacesFile, JSON.stringify({ v: 1, spaces: { [space]: { owner: ownerKey, id: "sp-id-1", revision: 1 } } }), { mode: 0o000 });
  try {
    const refusedPerm = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    check("G10a Desktop bridge unreadable account-spaces returns structured permissions detail and no command or path",
      refusedPerm.ok === false
      && refusedPerm.error?.detail?.file === "account-spaces"
      && refusedPerm.error?.detail?.fix === "permissions"
      && bridgeReplyClean(refusedPerm),
      refusedPerm);
    const beforeFixReqs = signOutRequests;
    const fixedPerm = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
    check("G10b Desktop bridge fixPermissions restores user read/write bit on account-spaces and signs out without starting the service",
      fixedPerm.ok === true
      && fixedPerm.result?.localLoginCleared === true
      && signOutRequests === beforeFixReqs + 1
      && personStopped(paths) === true
      && loadIdpSession(home, idpUrl) === undefined,
      fixedPerm);
  } finally {
    try { chmodSync(accountSpacesFile, 0o600); } catch {}
    rmSync(accountSpacesFile, { force: true });
  }

  for (const [permLabel, expectedFile, breakPerm, restorePerm] of [
    ["meshes", "meshes", () => chmodSync(meshFile(space), 0o000), () => { try { chmodSync(meshFile(space), 0o600); } catch {} }],
    ["daemon", "daemon", () => chmodSync(daemonRoot, 0o000), () => { try { chmodSync(daemonRoot, 0o700); } catch {} }],
    ["session", "session", () => chmodSync(join(home, "idp-sessions.json"), 0o000), () => { try { chmodSync(join(home, "idp-sessions.json"), 0o600); } catch {} }],
  ] as const) {
    seedMeshAndSession(true);
    breakPerm();
    try {
      const refused = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
      const beforeFix = signOutRequests;
      const fixed = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
      check(`G10-${permLabel} Desktop bridge permissions detail + fixPermissions sign-out for ${permLabel}`,
        refused.ok === false
        && refused.error?.detail?.file === expectedFile
        && refused.error?.detail?.fix === "permissions"
        && bridgeReplyClean(refused)
        && fixed.ok === true
        && fixed.result?.localLoginCleared === true
        && signOutRequests === beforeFix + 1
        && loadIdpSession(home, idpUrl) === undefined,
        { refused, fixed });
    } finally {
      restorePerm();
    }
  }

  // G10c: When fixPermissions encounters a symlink pointing outside COTAL_HOME, it refuses without changing target mode or clearing login.
  seedMeshAndSession(true);
  mkdirSync(daemonRoot, { recursive: true, mode: 0o700 });
  rmSync(accountSpacesFile, { force: true });
  const targetUnreadable = join(root, "outside.json");
  writeFileSync(targetUnreadable, "{}", { mode: 0o000 });
  symlinkSync(targetUnreadable, accountSpacesFile);
  try {
    const failedFix = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
    const outsideMode = lstatSync(targetUnreadable).mode & 0o777;
    check("G10c Desktop bridge symlink outside home refuses fixPermissions without touching target mode or login",
      failedFix.ok === false
      && failedFix.error?.detail?.file === "account-spaces"
      && failedFix.error?.detail?.fixFailed === true
      && outsideMode === 0o000
      && bridgeReplyClean(failedFix)
      && loadIdpSession(home, idpUrl) !== undefined,
      { failedFix, outsideMode });
  } finally {
    try { chmodSync(targetUnreadable, 0o600); } catch {}
    rmSync(accountSpacesFile, { force: true });
    rmSync(targetUnreadable, { force: true });
  }

  // G10d: When the local state changed before fixPermissions was pressed (either now readable, or now damaged), nothing is changed and the new state is shown without signing out.
  seedMeshAndSession(true);
  try {
    const beforeReadableStateReqs = signOutRequests;
    const stateNowReadable = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
    check("G10d-readable state changed to readable before fixPermissions changes nothing and does not sign out",
      stateNowReadable.ok === false
      && stateNowReadable.error?.detail?.stateChanged === true
      && !("file" in (stateNowReadable.error?.detail ?? {}))
      && signOutRequests === beforeReadableStateReqs
      && bridgeReplyClean(stateNowReadable)
      && loadIdpSession(home, idpUrl) !== undefined,
      stateNowReadable);

    writeFileSync(accountSpacesFile, "{became-damaged", { mode: 0o600 });
    const stateNowDamaged = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
    check("G10d-damaged state changed to damaged before fixPermissions changes nothing and returns the new damaged state",
      stateNowDamaged.ok === false
      && stateNowDamaged.error?.detail?.file === "account-spaces"
      && stateNowDamaged.error?.detail?.fix === "damaged"
      && signOutRequests === beforeReadableStateReqs
      && readFileSync(accountSpacesFile, "utf8") === "{became-damaged"
      && bridgeReplyClean(stateNowDamaged)
      && loadIdpSession(home, idpUrl) !== undefined,
      stateNowDamaged);
  } finally {
    rmSync(accountSpacesFile, { force: true });
  }

  // G10e (B5): stopped-service disconnect failure never prints daemon service-disconnect/setup/status and includes --idp on non-Cloud retry.
  seedMeshAndSession(true);
  chmodSync(daemonSpaceDir, 0o500);
  try {
    const g10e = await runLogoutCli(["--idp", idpUrl, "--json"]);
    const rem10e = String(g10e.doc?.error?.remedy ?? "");
    check("G10e stopped-service disconnect failure remedy omits daemon service-disconnect and includes --idp",
      g10e.code === 2
      && !rem10e.includes("service-disconnect")
      && !rem10e.includes("daemon setup")
      && rem10e.includes(`cotal logout --idp ${idpUrl}`)
      && loadIdpSession(home, idpUrl) !== undefined,
      g10e);
  } finally {
    chmodSync(daemonSpaceDir, 0o700);
  }

  // G11: Desktop bridge damaged account-spaces, meshes, and daemon -> structured {file, fix:"damaged"}, never moves the file, and localOnly signs out on this computer without moving .bak or contacting IdP.
  seedMeshAndSession(true);
  mkdirSync(daemonRoot, { recursive: true, mode: 0o700 });
  writeFileSync(accountSpacesFile, "{damaged-json", { mode: 0o600 });
  try {
    const beforeDamagedReqs = signOutRequests;
    const refusedDamaged = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    check("G11a Desktop bridge damaged account-spaces returns structured damaged detail with no command or path and moves nothing",
      refusedDamaged.ok === false
      && refusedDamaged.error?.detail?.file === "account-spaces"
      && refusedDamaged.error?.detail?.fix === "damaged"
      && bridgeReplyClean(refusedDamaged)
      && readFileSync(accountSpacesFile, "utf8") === "{damaged-json"
      && !existsSync(`${accountSpacesFile}.bak`),
      refusedDamaged);
    const localSignedOut = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    check("G11b Desktop bridge localOnly signs out on this computer without moving damaged files or contacting the provider",
      localSignedOut.ok === true
      && localSignedOut.result?.localLoginCleared === true
      && signOutRequests === beforeDamagedReqs
      && readFileSync(accountSpacesFile, "utf8") === "{damaged-json"
      && !existsSync(`${accountSpacesFile}.bak`)
      && existsSync(signedOutAccountFile)
      && loadIdpSession(home, idpUrl) === undefined,
      localSignedOut);
  } finally {
    rmSync(accountSpacesFile, { force: true });
  }

  seedMeshAndSession(true);
  writeFileSync(brokenMesh, "{damaged-mesh", { mode: 0o600 });
  try {
    const beforeMeshDamagedReqs = signOutRequests;
    const refusedMeshDamaged = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    const localMeshOut = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    check("G11c Desktop bridge damaged meshes returns {file:'meshes', fix:'damaged'} and localOnly clears login without moving broken mesh",
      refusedMeshDamaged.ok === false
      && refusedMeshDamaged.error?.detail?.file === "meshes"
      && refusedMeshDamaged.error?.detail?.fix === "damaged"
      && bridgeReplyClean(refusedMeshDamaged)
      && localMeshOut.ok === true
      && localMeshOut.result?.localLoginCleared === true
      && signOutRequests === beforeMeshDamagedReqs
      && readFileSync(brokenMesh, "utf8") === "{damaged-mesh"
      && !existsSync(`${brokenMesh}.bak`)
      && loadIdpSession(home, idpUrl) === undefined,
      { refusedMeshDamaged, localMeshOut });
  } finally {
    rmSync(brokenMesh, { force: true });
  }

  seedMeshAndSession(true);
  rmSync(daemonRoot, { recursive: true, force: true });
  writeFileSync(daemonRoot, "not-a-directory", { mode: 0o600 });
  try {
    const beforeDaemonDamagedReqs = signOutRequests;
    const refusedDaemonDamaged = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    const localDaemonOut = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    check("G11d damaged daemon location prevents safe lifetime exclusion and leaves the login and record intact",
      refusedDaemonDamaged.ok === false
      && refusedDaemonDamaged.error?.detail?.file === "daemon"
      && refusedDaemonDamaged.error?.detail?.fix === "damaged"
      && refusedDaemonDamaged.error?.message === "The background service's records on this computer are damaged, so Cotal can't disconnect your spaces."
      && bridgeReplyClean(refusedDaemonDamaged)
      && localDaemonOut.ok === false
      && localDaemonOut.error?.detail?.localOnlyFailed === true
      && String(localDaemonOut.error?.message).includes("A file is in the way of the background service's settings folder")
      && signOutRequests === beforeDaemonDamagedReqs
      && readFileSync(daemonRoot, "utf8") === "not-a-directory"
      && !existsSync(`${daemonRoot}.bak`)
      && loadIdpSession(home, idpUrl) !== undefined,
      { refusedDaemonDamaged, localDaemonOut });
  } finally {
    rmSync(daemonRoot, { recursive: true, force: true });
  }

  // G12: Desktop reports damage and preserves the entire session store when ownership is unprovable.
  seedMeshAndSession(true);
  writeFileSync(join(home, "idp-sessions.json"), "{broken-session-cache", { mode: 0o600 });
  const refusedSess = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
  check("G12a Desktop bridge damaged session returns structured {file:'session', fix:'damaged'} with no command or path",
    refusedSess.ok === false
    && refusedSess.error?.detail?.file === "session"
    && refusedSess.error?.detail?.fix === "damaged"
    && bridgeReplyClean(refusedSess),
    refusedSess);
  const localSessOut = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
  check("G12b Desktop bridge refuses to rewrite an irrecoverable multi-provider session store",
    localSessOut.ok === false
    && localSessOut.error?.detail?.localOnlyFailed === true
    && !existsSync(join(home, "idp-sessions.json.bak"))
    && readFileSync(join(home, "idp-sessions.json"), "utf8") === "{broken-session-cache",
    localSessOut);
  rmSync(join(home, "idp-sessions.json"));

  // G13 (9th pair): unknown {file, fix} pair refuses as UNSUPPORTED rather than falling back to the generic sentence.
  const unknownFixSanitized = sanitizeDesktopLogoutError({
    code: "DEPENDENCY_UNAVAILABLE",
    outcome: "refused",
    message: "raw local error at /secret/path",
    detail: { file: "daemon", fix: "unknown-fix" },
  });
  const unknownFileSanitized = sanitizeDesktopLogoutError({
    code: "DEPENDENCY_UNAVAILABLE",
    outcome: "refused",
    message: "raw local error at /secret/path",
    detail: { file: "unknown-file", fix: "permissions" },
  });
  check("G13 unknown {file, fix} pair refuses as UNSUPPORTED rather than falling back to the generic sentence",
    unknownFixSanitized.code === "UNSUPPORTED"
    && unknownFileSanitized.code === "UNSUPPORTED"
    && !String(unknownFixSanitized.message).includes("/secret/path")
    && !String(unknownFileSanitized.message).includes("/secret/path"),
    { unknownFixSanitized, unknownFileSanitized });

  // G10-win32: on win32 (and any non-linux/darwin platform), the permission fixer returns false without path chmod and changes nothing, and the bridge marks canFixPermissions: false with the true unreadable sentence.
  seedMeshAndSession(true);
  mkdirSync(daemonRoot, { recursive: true, mode: 0o700 });
  const winAcctSpaces = join(daemonRoot, "account-spaces.json");
  writeFileSync(winAcctSpaces, JSON.stringify({ v: 1, spaces: {} }), { mode: 0o000 });
  try {
    const beforeSt = lstatSync(winAcctSpaces);
    const winFixed = fixSingleOwnedEntryMode(home, winAcctSpaces, 0o400, false, "win32");
    const otherFixed = fixSingleOwnedEntryMode(home, winAcctSpaces, 0o400, false, "freebsd");
    const winRepair = repairLogoutLocalPermissions(home, idpUrl, "win32");
    const afterSt = lstatSync(winAcctSpaces);
    const winSanitized = ([
      ["account-spaces", "Cotal can't read Cotal's list of your spaces on this computer, so it couldn't sign out."],
      ["meshes", "Cotal can't read Cotal's saved space records on this computer, so it couldn't sign out."],
      ["daemon", "Cotal can't read Cotal's background service folder on this computer, so it couldn't sign out."],
      ["session", "Cotal can't read Cotal's saved sign-in on this computer, so it couldn't sign out."],
    ] as const).map(([file, expectedMessage]) => ({
      file,
      expectedMessage,
      out: sanitizeDesktopLogoutError({
        code: "DEPENDENCY_UNAVAILABLE",
        outcome: "refused",
        message: "raw local error at C:\\Users\\alice\\.cotal\\daemon",
        detail: { file, fix: "permissions" },
      }, "win32"),
    }));
    check("G10-win32 on win32 (and non-linux/darwin) the permission fixer changes nothing and bridge marks canFixPermissions: false with exact unreadable sentence",
      winFixed === false
      && otherFixed === false
      && winRepair.ok === false
      && winRepair.error.detail?.file === "account-spaces"
      && winRepair.error.detail?.fixFailed === true
      && (afterSt.mode & 0o777) === 0
      && afterSt.dev === beforeSt.dev
      && afterSt.ino === beforeSt.ino
      && loadIdpSession(home, idpUrl) !== undefined
      && winSanitized.every(({ file, expectedMessage, out }) =>
        out.message === expectedMessage
        && (out.detail as { file?: unknown; fix?: unknown; canFixPermissions?: unknown })?.file === file
        && (out.detail as { fix?: unknown })?.fix === "permissions"
        && (out.detail as { canFixPermissions?: unknown })?.canFixPermissions === false),
      { winFixed, otherFixed, winRepair, afterMode: afterSt.mode & 0o777, winSanitized });
  } finally {
    try { chmodSync(winAcctSpaces, 0o600); } catch {}
    rmSync(winAcctSpaces, { force: true });
  }

  // G14 (N2 state recheck): localOnly when local state is already readable refuses with stateChanged: true, omits file, and leaves session + spaces untouched.
  seedMeshAndSession(true);
  const beforeG14Reqs = signOutRequests;
  const g14Readable = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
  check("G14 localOnly when local state is already readable refuses with stateChanged: true without file and changes nothing",
    g14Readable.ok === false
    && g14Readable.error?.detail?.stateChanged === true
    && !("file" in (g14Readable.error?.detail ?? {}))
    && signOutRequests === beforeG14Reqs
    && existsSync(join(daemonSpaceDir, "service-connect.json"))
    && loadIdpSession(home, idpUrl) !== undefined,
    g14Readable);

  // G15 (N1 & N2): localOnly with a second signed-in account's Manager/space, shared/separate service sign-in stores, a service-only space, and a damaged session cache preserves the second account and completes full local sign-out for the requested account.
  const otherIdpUrl = "https://second-provider.example.test/api/auth";
  const otherSub = "second-owner";
  const otherOwnerKey = createHash("sha256").update(`${new URL(otherIdpUrl).origin}\0${otherSub}`).digest("hex");
  const otherSpace = "second-acct-space";
  const otherSpaceDir = join(daemonRoot, spaceSegment(otherSpace));
  const serviceOnlySpace = "service-only-space";
  const serviceOnlyDir = join(daemonRoot, spaceSegment(serviceOnlySpace));
  const sharedSvcStore = join(root, "svc-shared-store");
  const independentSvcStore = join(root, "svc-independent-store");
  const systemdUserUnits = join(home, ".config", "systemd", "user");
  const sharedSvcUnit = join(systemdUserUnits, `cotal-manager@${spaceKey("svc-shared")}.service`);
  const independentSvcUnit = join(systemdUserUnits, `cotal-manager@${spaceKey("svc-indep")}.service`);
  try {
    seedMeshAndSession(true);
    recordMesh({
      space: serviceOnlySpace,
      server: "nats://127.0.0.1:1",
      root,
      mode: "user",
      origin: "catalog",
      catalogOwner: ownerKey,
      userAuth: { provider: "cotal", idp: { url: idpUrl, issuer: idpUrl, audience: "cotal" } },
      ts: new Date().toISOString(),
    });
    mkdirSync(serviceOnlyDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(serviceOnlyDir, "service-connect.json"), JSON.stringify({ v: 1, space: serviceOnlySpace }), { mode: 0o600 });

    recordMesh({
      space: otherSpace,
      server: "nats://127.0.0.1:1",
      root,
      mode: "user",
      origin: "catalog",
      catalogOwner: otherOwnerKey,
      userAuth: { provider: "cotal", idp: { url: otherIdpUrl, issuer: otherIdpUrl, audience: "cotal" } },
      ts: new Date().toISOString(),
    });
    mkdirSync(otherSpaceDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(otherSpaceDir, "manager-host.json"), JSON.stringify({ v: 1, space: otherSpace }), { mode: 0o600 });
    writeFileSync(join(otherSpaceDir, "service-connect.json"), JSON.stringify({ v: 1, space: otherSpace }), { mode: 0o600 });
    writeFileSync(accountSpacesFile, JSON.stringify({
      v: 1,
      spaces: {
        [space]: { owner: ownerKey, id: "sp-id-1", revision: 1 },
        [serviceOnlySpace]: { owner: ownerKey, id: "sp-id-svc", revision: 1 },
        [otherSpace]: { owner: otherOwnerKey, id: "sp-id-2", revision: 1 },
      },
    }), { mode: 0o600 });
    writeFileSync(join(home, "space-catalogs.json"), JSON.stringify({
      ver: 1,
      accounts: {
        [ownerKey]: { idpUrl: normalized, issuer: normalized, sub, ownerKey, advertised: true, snapshot: { spaces: [{ id: "sp-id-1", slug: space }, { id: "sp-id-svc", slug: serviceOnlySpace }] } },
        [otherOwnerKey]: { idpUrl: otherIdpUrl, issuer: otherIdpUrl, sub: otherSub, ownerKey: otherOwnerKey, advertised: true, snapshot: { spaces: [{ id: "sp-id-2", slug: otherSpace }] } },
      },
    }, null, 2), { mode: 0o600 });

    mkdirSync(sharedSvcStore, { recursive: true, mode: 0o700 });
    mkdirSync(independentSvcStore, { recursive: true, mode: 0o700 });
    mkdirSync(systemdUserUnits, { recursive: true, mode: 0o700 });
    const renderFixture = (name: string, values: Record<string, string>) =>
      readFileSync(join(here, "fixtures", name), "utf8").replace(/@([A-Z_]+)@/g, (_, k: string) => values[k]!);
    const sharedEnv = join(root, "svc-shared.env");
    const indepEnv = join(root, "svc-indep.env");
    writeFileSync(sharedEnv, renderFixture("pre-cut-manager-unit.env", { PATH: "/usr/bin", SPACE: "svc-shared", SERVER: "nats://127.0.0.1:4222", STATE_DIR: sharedSvcStore }), { mode: 0o600 });
    writeFileSync(indepEnv, renderFixture("pre-cut-manager-unit.env", { PATH: "/usr/bin", SPACE: "svc-indep", SERVER: "nats://127.0.0.1:4222", STATE_DIR: independentSvcStore }), { mode: 0o600 });
    writeFileSync(sharedSvcUnit, renderFixture("pre-cut-manager-unit.service", { MESH: "svc-shared", ROOT: root, WORKING_DIRECTORY: root, ENVIRONMENT_FILE: sharedEnv, ENTRY: `${process.execPath} --import tsx /fixture/bin/cotal.ts` }), { mode: 0o600 });
    writeFileSync(independentSvcUnit, renderFixture("pre-cut-manager-unit.service", { MESH: "svc-indep", ROOT: root, WORKING_DIRECTORY: root, ENVIRONMENT_FILE: indepEnv, ENTRY: `${process.execPath} --import tsx /fixture/bin/cotal.ts` }), { mode: 0o600 });

    saveIdpSession(sharedSvcStore, idpUrl, { token: SESSION, sub, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    saveIdpSession(sharedSvcStore, otherIdpUrl, { token: "other-svc-session", sub: otherSub, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    saveIdpSession(independentSvcStore, idpUrl, { token: "independent-svc-token", sub, expiresAt: Math.floor(Date.now() / 1000) + 3600 });

    // Write a truncated/damaged multi-provider idp-sessions.json where both provider entries are salvageable, plus a broken mesh so meshes are also damaged.
    const damagedMultiSession = `{"ver":1,"sessions":{${JSON.stringify(normalized)}:{"token":${JSON.stringify(SESSION)},"expiresAt":${Math.floor(Date.now() / 1000) + 3600},"sub":${JSON.stringify(sub)}},${JSON.stringify(otherIdpUrl)}:{"token":"other-main-session","expiresAt":${Math.floor(Date.now() / 1000) + 3600},"sub":${JSON.stringify(otherSub)}}`;
    writeFileSync(join(home, "idp-sessions.json"), damagedMultiSession, { mode: 0o600 });

    const beforeG15Reqs = signOutRequests;
    const g15Out = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    const g15CatalogsAfter = JSON.parse(readFileSync(join(home, "space-catalogs.json"), "utf8")) as { accounts: Record<string, unknown> };
    const bridgeResultJson = JSON.stringify(g15Out.result ?? {});
    check("G15 localOnly isolates second account's Manager/space/session, disconnects service-only space, clears shared service store, removes catalog + meshes, and sanitizes result",
      g15Out.ok === true
      && g15Out.result?.localLoginCleared === true
      && signOutRequests === beforeG15Reqs
      && Array.isArray(g15Out.result?.disconnectedSpaces)
      && g15Out.result.disconnectedSpaces.includes(space)
      && g15Out.result.disconnectedSpaces.includes(serviceOnlySpace)
      && !g15Out.result.disconnectedSpaces.includes(otherSpace)
      && !existsSync(join(daemonSpaceDir, "service-connect.json"))
      && !existsSync(join(serviceOnlyDir, "service-connect.json"))
      && existsSync(join(otherSpaceDir, "manager-host.json"))
      && existsSync(join(otherSpaceDir, "service-connect.json"))
      && existsSync(meshFile(otherSpace))
      && !existsSync(meshFile(space))
      && !existsSync(meshFile(serviceOnlySpace))
      && !(ownerKey in g15CatalogsAfter.accounts)
      && otherOwnerKey in g15CatalogsAfter.accounts
      && loadIdpSession(home, idpUrl) === undefined
      && loadIdpSession(home, otherIdpUrl)?.token === "other-main-session"
      && loadIdpSession(sharedSvcStore, idpUrl) === undefined
      && loadIdpSession(sharedSvcStore, otherIdpUrl)?.token === "other-svc-session"
      && loadIdpSession(independentSvcStore, idpUrl)?.token === "independent-svc-token"
      && !("skippedServices" in (g15Out.result ?? {}))
      && !/[`]|journalctl|cotal\s/.test(bridgeResultJson),
      { g15Out, g15CatalogsAfter });
  } finally {
    rmSync(otherSpaceDir, { recursive: true, force: true });
    rmSync(serviceOnlyDir, { recursive: true, force: true });
    rmSync(meshFile(otherSpace), { force: true });
    rmSync(meshFile(serviceOnlySpace), { force: true });
    rmSync(accountSpacesFile, { force: true });
    rmSync(join(home, "space-catalogs.json"), { force: true });
    rmSync(sharedSvcStore, { recursive: true, force: true });
    rmSync(independentSvcStore, { recursive: true, force: true });
    rmSync(sharedSvcUnit, { force: true });
    rmSync(independentSvcUnit, { force: true });
  }

  // G16: prove the cache can be cleared before disconnecting anything. Partial effects have their own integration cell.
  seedMeshAndSession(true);
  writeFileSync(brokenMesh, "{broken-for-g16", { mode: 0o600 });
  const sessionsDirBlocker = join(home, "idp-sessions.json");
  rmSync(sessionsDirBlocker, { force: true });
  mkdirSync(sessionsDirBlocker, { recursive: true, mode: 0o700 });
  try {
    const g16Fail = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    check("G16 localOnly refuses an invalid session-store path without disconnecting the selected space",
      g16Fail.ok === false
      && g16Fail.error?.code === "DEPENDENCY_UNAVAILABLE"
      && g16Fail.error?.detail?.localOnlyFailed === true
      && existsSync(join(daemonSpaceDir, "service-connect.json"))
      && !String(g16Fail.error?.message ?? "").includes("restore access")
      && bridgeReplyClean(g16Fail),
      g16Fail);
  } finally {
    rmSync(sessionsDirBlocker, { recursive: true, force: true });
    rmSync(brokenMesh, { force: true });
  }

  // G17 (N3): own space's damaged or unreadable manager-cleanup.json over the Desktop bridge returns {file:'daemon', fix:'damaged'|'permissions'}, fixPermissions repairs mode and signs out, and localOnly signs out without moving files.
  seedMeshAndSession(true);
  const g17Cleanup = join(daemonSpaceDir, "manager-cleanup.json");
  writeFileSync(g17Cleanup, "{damaged-cleanup", { mode: 0o600 });
  try {
    const g17DamagedRefused = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    const beforeG17Local = signOutRequests;
    const g17LocalOut = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, localOnly: true });
    check("G17a Desktop bridge own damaged manager-cleanup.json returns {file:'daemon', fix:'damaged'} and localOnly signs out cleanly",
      g17DamagedRefused.ok === false
      && g17DamagedRefused.error?.detail?.file === "daemon"
      && g17DamagedRefused.error?.detail?.fix === "damaged"
      && g17DamagedRefused.error?.message === "The background service's records on this computer are damaged, so Cotal can't disconnect your spaces."
      && bridgeReplyClean(g17DamagedRefused)
      && g17LocalOut.ok === true
      && g17LocalOut.result?.localLoginCleared === true
      && signOutRequests === beforeG17Local
      && !existsSync(`${g17Cleanup}.bak`)
      && loadIdpSession(home, idpUrl) === undefined,
      { g17DamagedRefused, g17LocalOut });
  } finally {
    rmSync(g17Cleanup, { force: true });
  }

  seedMeshAndSession(true);
  const validCleanupDoc = {
    version: 1,
    space,
    provider: "cotal",
    root,
    storeIdentity: { kind: "fs", root, id: "123e4567-e89b-12d3-a456-426614174000" },
    phase: "hosted",
  };
  writeFileSync(g17Cleanup, `${JSON.stringify(validCleanupDoc)}\n`, { mode: 0o000 });
  try {
    const g17PermRefused = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true });
    const beforeG17Fix = signOutRequests;
    const g17Fixed = await callBridge({ op: "logout", idp: idpUrl, stopAgents: true, fixPermissions: true });
    check("G17b Desktop bridge own unreadable manager-cleanup.json returns {file:'daemon', fix:'permissions'} and fixPermissions restores mode and signs out",
      g17PermRefused.ok === false
      && g17PermRefused.error?.detail?.file === "daemon"
      && g17PermRefused.error?.detail?.fix === "permissions"
      && g17PermRefused.error?.message === "Cotal can't read Cotal's background service folder on this computer, so it couldn't sign out."
      && bridgeReplyClean(g17PermRefused)
      && g17Fixed.ok === true
      && g17Fixed.result?.localLoginCleared === true
      && signOutRequests === beforeG17Fix + 1
      && loadIdpSession(home, idpUrl) === undefined,
      { g17PermRefused, g17Fixed });
  } finally {
    try { chmodSync(g17Cleanup, 0o600); } catch {}
    rmSync(g17Cleanup, { force: true });
  }

  // G18 (Desktop success sanitization): sanitizeDesktopLogoutResult strips skippedServices CLI strings and conversation labels.
  const sanitizedSuccess = sanitizeDesktopLogoutResult({
    kind: "logout",
    serverRevoked: true,
    localLoginCleared: true,
    removedRegistrations: ["team"],
    disconnectedSpaces: ["team"],
    skippedServices: ["Skipped Manager service cotal-manager@abc.service: Read `journalctl --user -u cotal-manager@abc.service`"],
    unconfirmedConversations: [{ label: "secret-chat", space: "team" }],
    conversationCheck: "unavailable",
  });
  check("G18 sanitizeDesktopLogoutResult strips CLI-bearing skippedServices and raw conversation labels",
    !("skippedServices" in sanitizedSuccess)
    && !("unconfirmedConversations" in sanitizedSuccess)
    && sanitizedSuccess.unconfirmedConversationCount === 1
    && !JSON.stringify(sanitizedSuccess).includes("journalctl")
    && !JSON.stringify(sanitizedSuccess).includes("secret-chat"),
    sanitizedSuccess);
} finally {
  await daemon?.close().catch(() => {});
  idpServer.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nDAEMON LOGOUT GUARDS SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
