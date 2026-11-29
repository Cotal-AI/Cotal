/**
 * Computer logout guards (`cotal logout` + `serveDaemon`):
 *  G1  an unusable mesh record while the daemon is running refuses before revoking sign-in;
 *  G2  an unreadable/corrupt `account-spaces.json` when the daemon is stopped refuses before revoking sign-in;
 *  G3  an unusable mesh record when the daemon is stopped refuses before revoking sign-in;
 *  G4  a missing runtime directory (`NO_RUNTIME_DIR`) when hosted artifacts exist refuses before revoking sign-in,
 *      while clean homes with no hosted artifacts still sign out normally;
 *  G5  a stopped daemon when hosted artifacts exist refuses and names `cotal daemon start` (installed) or `cotal daemon serve`;
 *  G6  an unreadable cached login file refuses `SCHEMA_INVALID` (exit 1) without contacting the provider;
 *  G7  daemon socket `logout` rejects non-boolean `local` and `stopAgents` with `BAD_FIELD`.
 */
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { peerCredentials } from "@cotal-ai/seat";
import { loadIdpSession, normalizeIdpUrl, saveIdpSession } from "@cotal-ai/auth";
import { recordMesh, spaceSegment } from "@cotal-ai/workspace";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPaths } from "../daemon/endpoint.js";
import { unitReceiptFile } from "../daemon/install.js";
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
const configDir = join(root, "config");
const nativeDir = join(root, "native");
for (const dir of [home, rtDir, configDir, nativeDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.HOME = home;
process.env.XDG_RUNTIME_DIR = rtDir;
process.env.XDG_CONFIG_HOME = configDir;
process.env.DO_NOT_TRACK = "1";

writeFileSync(
  join(nativeDir, "systemctl"),
  `#!${process.execPath}\nif (process.argv.slice(2).join(" ") !== "--user show-environment") process.exit(89);\nconsole.log(${JSON.stringify(`XDG_CONFIG_HOME=${configDir}`)});\n`,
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
      sock.on("data", (c: string) => {
        buf += c;
        const nl = buf.indexOf("\n");
        if (nl !== -1) resolve(JSON.parse(buf.slice(0, nl)) as Record<string, any>);
      });
      sock.once("error", reject);
    });
  } finally { sock.destroy(); }
}

function runLogoutCli(args: string[], overrides: Record<string, string | undefined> = {}) {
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
  return new Promise<{ code: number | null; out: string; err: string; doc?: Record<string, any> }>((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, "logout", ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", b => { out += String(b); });
    child.stderr.on("data", b => { err += String(b); });
    child.once("error", reject);
    child.once("close", code => {
      let doc: Record<string, any> | undefined;
      try { doc = JSON.parse(out) as Record<string, any>; } catch {}
      resolve({ code, out, err, doc });
    });
  });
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
  const daemonSpaceDir = join(home, "daemon", spaceSegment(space));
  const seedSession = () => saveIdpSession(home, idpUrl, { token: SESSION, sub, expiresAt: Math.floor(Date.now() / 1000) + 3600 });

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
  seedSession();

  // G1 & G6 & G7: running daemon checks.
  daemon = await serveDaemon({ paths, sessionDir: home, version: "0.185.2", peerUid });

  for (const [id, payload] of [
    ["bad-local", { v: 1, id: "bad-local", op: "logout", idp: idpUrl, local: "yes" }],
    ["bad-stop", { v: 1, id: "bad-stop", op: "logout", idp: idpUrl, stopAgents: 1 }],
  ] as const) {
    const reply = await askSocket(paths.socket, payload);
    check(`G7 daemon socket refuses ${id} with BAD_FIELD`, reply.ok === false && reply.error?.code === "BAD_FIELD" && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, reply);
  }

  const brokenMesh = join(meshesDir, "broken.json");
  mkdirSync(meshesDir, { recursive: true, mode: 0o700 });
  writeFileSync(brokenMesh, "{corrupt-mesh", { mode: 0o600 });
  try {
    const g1 = await runLogoutCli(["--idp", idpUrl, "--json"]);
    check("G1 running daemon refuses logout when a mesh record is unusable", g1.code === 2 && g1.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && String(g1.doc?.error?.remedy ?? "").includes("cotal daemon spaces") && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, g1);
  } finally {
    rmSync(brokenMesh, { force: true });
  }

  const sessionsFile = join(home, "idp-sessions.json");
  writeFileSync(sessionsFile, "{corrupt-session", { mode: 0o600 });
  const g6 = await runLogoutCli(["--idp", idpUrl, "--json"]);
  check("G6 unreadable cached login refuses SCHEMA_INVALID (exit 1) without revoking", g6.code === 1 && g6.doc?.error?.code === "SCHEMA_INVALID" && signOutRequests === 0, g6);
  rmSync(sessionsFile, { force: true });
  seedSession();

  await daemon.close();
  daemon = undefined;

  // Stopped daemon checks (G2, G3, G4, G5).
  mkdirSync(daemonSpaceDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(daemonSpaceDir, "service-connect.json"), JSON.stringify({ v: 1, space }), { mode: 0o600 });

  const accountSpacesFile = join(home, "daemon", "account-spaces.json");
  const meshBackup = join(root, "saved-guard-mesh.json");
  const guardMeshPath = join(meshesDir, `${spaceSegment(space).replace(/^space\./, "mesh.")}.json`);
  // Isolate G2 from mesh-registry lookup by removing meshes temporarily so only account-spaces.json could name the space.
  rmSync(meshesDir, { recursive: true, force: true });
  writeFileSync(accountSpacesFile, "{corrupt-account-spaces", { mode: 0o600 });
  try {
    const g2 = await runLogoutCli(["--idp", idpUrl, "--json"]);
    check("G2 stopped daemon refuses logout when account-spaces.json is unreadable", g2.code === 2 && g2.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, g2);
  } finally {
    rmSync(accountSpacesFile, { force: true });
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
    void meshBackup; void guardMeshPath;
  }
  seedSession();

  writeFileSync(brokenMesh, "{corrupt-mesh", { mode: 0o600 });
  try {
    const g3 = await runLogoutCli(["--idp", idpUrl, "--json"]);
    check("G3 stopped daemon refuses logout when a mesh record is unusable", g3.code === 2 && g3.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && String(g3.doc?.error?.remedy ?? "").includes("cotal daemon spaces") && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, g3);
  } finally {
    rmSync(brokenMesh, { force: true });
  }
  seedSession();

  const g4 = await runLogoutCli(["--idp", idpUrl, "--json"], { XDG_RUNTIME_DIR: "" });
  check("G4 NO_RUNTIME_DIR refuses logout when hosted artifacts exist", g4.code === 2 && g4.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, g4);
  seedSession();

  const g5Foreground = await runLogoutCli(["--idp", idpUrl, "--json"]);
  check("G5a stopped foreground daemon refuses logout and names cotal daemon serve", g5Foreground.code === 2 && g5Foreground.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && String(g5Foreground.doc?.error?.remedy ?? "").includes("cotal daemon serve") && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, g5Foreground);

  const unit = "cotal-daemon.service";
  const unitDir = join(configDir, "systemd", "user");
  mkdirSync(unitDir, { recursive: true, mode: 0o700 });
  const unitPath = join(unitDir, unit);
  const unitBytes = `[Unit]\nDescription=Cotal machine daemon\n\n[Service]\nType=simple\nExecStart="${process.execPath}" "${cliEntry}" daemon serve\nRestart=always\n\n[Install]\nWantedBy=default.target\n`;
  writeFileSync(unitPath, unitBytes, { mode: 0o600 });
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  writeFileSync(unitReceiptFile(paths), `${JSON.stringify({ v: 1, unit, unitPath, unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString() })}\n`, { mode: 0o600 });

  const g5Installed = await runLogoutCli(["--idp", idpUrl, "--json"]);
  check("G5b stopped installed daemon refuses logout and names cotal daemon start", g5Installed.code === 2 && g5Installed.doc?.error?.code === "DEPENDENCY_UNAVAILABLE" && String(g5Installed.doc?.error?.remedy ?? "").includes("cotal daemon start") && signOutRequests === 0 && loadIdpSession(home, idpUrl) !== undefined, g5Installed);

  // G4b positive control: NO_RUNTIME_DIR with no hosted artifacts falls back to direct sign-out.
  rmSync(daemonSpaceDir, { recursive: true, force: true });
  const g4Clean = await runLogoutCli(["--idp", idpUrl, "--json"], { XDG_RUNTIME_DIR: "" });
  check("G4b NO_RUNTIME_DIR with no hosted artifacts signs out cleanly", g4Clean.code === 0 && signOutRequests === 1 && loadIdpSession(home, idpUrl) === undefined, g4Clean);
} finally {
  await daemon?.close().catch(() => {});
  idpServer.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nDAEMON LOGOUT GUARDS SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
