/**
 * `cotal login` saves the sign-in before it refreshes the account's spaces. When only that refresh
 * fails, login says that the sign-in was saved, gives the refresh's own reason and remedy and ends
 * partial (exit 4). `cotal sync` then finishes the work without another device approval. A sign-in
 * that was rejected or signed out meanwhile fails with that reason. Runs the real command against a
 * loopback provider; broker-free.
 *
 * Run: pnpm smoke:login-spaces-not-refreshed
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { deleteIdpSession, loadIdpSession } from "../src/index.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-login-spaces-"));
const jwt = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ iss: "http://127.0.0.1", sub: "spaces-user", email: "human@example.test" })).toString("base64url")}.`;

/** A provider that approves every sign-in at once. `spaces` is the status its space catalog answers. */
async function provider(spaces: number) {
  const state = { spaces, approvals: 0, origin: "" };
  const server = createServer((req, res) => {
    const answer = (body: unknown, headers: Record<string, string> = {}) => res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (req.url === "/api/auth/device/code") {
      state.approvals++;
      return void answer({ device_code: "device", user_code: "CODE", verification_uri: `${state.origin}/device`, verification_uri_complete: `${state.origin}/device?code=CODE`, expires_in: 60, interval: 1 });
    }
    if (req.url === "/api/auth/device/token") return void answer({ access_token: "opaque-session", expires_in: 3600 });
    if (req.url === "/api/auth/token") return void answer({ token: jwt }, { link: `<${state.origin}/spaces>; rel="https://cotal.ai/relations/space-catalog"` });
    if (req.url !== "/spaces" || state.spaces !== 200) return void res.writeHead(req.url === "/spaces" ? state.spaces : 404).end();
    const idp = { url: `${state.origin}/api/auth`, issuer: "http://127.0.0.1", audience: "catalog" };
    const spaces = ["alpha", "beta"].map((space) => ({ id: space, slug: space, name: space, kind: "team", role: "owner",
      registration: { space, server: "nats://127.0.0.1:1", tlsRequired: false, userAuth: { provider: "cotal", idp, endpoints: { url: `${state.origin}/exchange` } }, sentinelCreds: `sentinel-${space}` } }));
    answer({ v: 1, account: { idpUrl: idp.url, issuer: idp.issuer, sub: "spaces-user" }, spaces });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, idp: `${state.origin}/api/auth`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The spaces registered in `home`, read from its files. */
const loadedSpaces = (home: string) => readdirSync(join(home, "meshes")).filter((file) => file.endsWith(".json")).map((file) => (JSON.parse(readFileSync(join(home, "meshes", file), "utf8")) as { space: string }).space).sort();
const homeOf = (name: string) => { const home = join(root, name); mkdirSync(home, { mode: 0o700 }); return home; };

/** The real CLI in its own home. `onErr` gets everything it has written to stderr so far. */
function cotal(home: string, args: string[], onErr?: (err: string) => void): Promise<{ status: number | null; out: string; err: string }> {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_TELEMETRY: "off", COLUMNS: "1000" };
  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), join(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts"), ...args], { cwd: home, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (data: Buffer) => { out += data; });
  child.stderr.on("data", (data: Buffer) => { err += data; onErr?.(err); });
  return new Promise((done) => child.on("close", (status) => done({ status, out, err })));
}
const signIn = (home: string, idp: string, onErr?: (err: string) => void) => cotal(home, ["login", "--idp", idp, "--no-browser", "--plain"], onErr);
const saved = "the sign-in was saved, and then the refresh of your spaces failed";
const detail = (login: { err: string }) => /^\s*Native detail:.*$/m.exec(login.err)?.[0] ?? "";

try {
  const failing = async () => {
    const at = await provider(503), home = homeOf("failing");
    try {
      const login = await signIn(home, at.idp);
      check("a space catalog that answers 503 ends the login partial: it says the sign-in was saved, and why the refresh failed",
        login.status === 4 && login.err.includes(saved) && detail(login).includes("/spaces failed (HTTP 503)") && loadIdpSession(home, at.idp)?.sub === "spaces-user", login);
      check("  and it names `cotal sync`", login.err.includes("run `cotal sync` to try the refresh again"), login.err);
      at.state.spaces = 200;
      const sync = await cotal(home, ["sync", "--plain"]), registered = loadedSpaces(home);
      check("  which registers the account's spaces without another approval", sync.status === 0 && registered.join() === "alpha,beta" && at.state.approvals === 1, { sync, registered, approvals: at.state.approvals });
    } finally { at.close(); }
  };
  const rejected = async () => {
    const at = await provider(401), home = homeOf("rejected");
    try {
      const login = await signIn(home, at.idp);
      check("a session the space catalog rejects fails with that reason and names signing in again",
        login.status === 1 && !login.err.includes(saved) && /rejected the cached session .*`cotal login --idp /.test(login.err), login);
    } finally { at.close(); }
  };
  const held = async () => {
    const at = await provider(200), home = homeOf("held");
    const lock = acquireLock(join(home, "space-catalogs.lock"), { label: "space catalog sync" });
    try {
      const login = await signIn(home, at.idp);
      check("a sync that another process holds past the wait ends the login partial, and its report names that process",
        login.status === 4 && login.err.includes(saved) && new RegExp(`pid ${process.pid}\\b`).test(detail(login)), login);
    } finally { lock.release(); at.close(); }
  };
  /** `meanwhile` runs once login waits for the lock of the space catalog, which is then released. */
  const whileWaiting = async (name: string, meanwhile: (home: string, idp: string) => void) => {
    const at = await provider(200), home = homeOf(name);
    const lock = acquireLock(join(home, "space-catalogs.lock"), { label: "space catalog sync" });
    let waited = false;
    try {
      const login = await signIn(home, at.idp, (err) => {
        if (waited || !err.includes("waiting for another cotal command")) return;
        waited = true;
        meanwhile(home, at.idp);
        lock.release();
      });
      return { ...login, waited };
    } finally { lock.release(); at.close(); }
  };
  const changed = async () => {
    const out = await whileWaiting("signed-out", (home, idp) => { deleteIdpSession(home, idp); });
    check("a sign-in that was signed out while login waited fails with that reason", out.waited && out.status === 2 && !out.err.includes(saved) && out.err.includes("AUTH_REQUIRED"), out);
    const broken = await whileWaiting("unreadable", (home) => writeFileSync(join(home, "space-catalogs.json"), "{ torn"));
    check("a refresh refused for a damaged file keeps the words that name the file and its remedy", broken.waited && broken.status === 4
      && broken.err.includes(`${saved}: the local space catalog cache (space-catalogs.json) could not be read`) && broken.err.includes("inspect and restore the catalog cache") && !broken.err.includes("cotal sync"), broken);
  };
  await Promise.all([failing(), rejected(), held(), changed()]);
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
