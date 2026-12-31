/**
 * `cotal login` saves the sign-in before it refreshes the account's spaces. When only that refresh
 * fails, login says that the sign-in was saved, gives the refresh's own reason and remedy and ends
 * partial (exit 4). `cotal sync` then finishes the work without another device approval. A sign-in
 * that was rejected or signed out meanwhile fails with that reason. Files of a previous account that
 * login could not delete are named also when the refresh fails, and a sync goes on past an account
 * that is signed out while it runs. A sign-in of another account says what that changes for MCP servers
 * from Cloud. Runs the real command against a loopback provider; broker-free.
 *
 * Run: pnpm smoke:login-spaces-not-refreshed
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { deleteIdpSession, loadIdpSession } from "../src/index.js";

const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-login-spaces-"));
const jwtOf = (sub: string) => `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ iss: "http://127.0.0.1", sub, email: "human@example.test" })).toString("base64url")}.`;

/** A provider that approves every sign-in at once, as `sub`. `spaces` is the status its space catalog answers, and `onSpaces` runs before that answer. */
async function provider(spaces: number) {
  const state = { spaces, approvals: 0, origin: "", sub: "spaces-user", onSpaces: undefined as (() => void) | undefined };
  const server = createServer((req, res) => {
    const answer = (body: unknown, headers: Record<string, string> = {}) => res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
    if (req.url === "/api/auth/device/code") {
      state.approvals++;
      return void answer({ device_code: "device", user_code: "CODE", verification_uri: `${state.origin}/device`, verification_uri_complete: `${state.origin}/device?code=CODE`, expires_in: 60, interval: 1 });
    }
    if (req.url === "/api/auth/device/token") return void answer({ access_token: "opaque-session", expires_in: 3600 });
    if (req.url === "/api/auth/token") return void answer({ token: jwtOf(state.sub) }, { link: `<${state.origin}/spaces>; rel="https://cotal.ai/relations/space-catalog"` });
    if (req.url === "/spaces") state.onSpaces?.();
    if (req.url !== "/spaces" || state.spaces !== 200) return void res.writeHead(req.url === "/spaces" ? state.spaces : 404).end();
    const idp = { url: `${state.origin}/api/auth`, issuer: "http://127.0.0.1", audience: "catalog" };
    const spaces = ["alpha", "beta"].map((space) => ({ id: space, slug: space, name: space, kind: "team", role: "owner",
      registration: { space, server: "nats://127.0.0.1:1", tlsRequired: false, userAuth: { provider: "cotal", idp, endpoints: { url: `${state.origin}/exchange` } }, sentinelCreds: `sentinel-${space}` } }));
    answer({ v: 1, account: { idpUrl: idp.url, issuer: idp.issuer, sub: state.sub }, spaces });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  state.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { state, idp: `${state.origin}/api/auth`, close: () => { server.closeAllConnections(); server.close(); } };
}

/** The registrations in `home`, read from their files. */
const registrations = (home: string) => readdirSync(join(home, "meshes")).filter((file) => file.endsWith(".json")).map((file) => JSON.parse(readFileSync(join(home, "meshes", file), "utf8")) as { space: string; userAuth: { idp: { url: string }; sentinelCredsPath: string } });
const loadedSpaces = (home: string) => registrations(home).map(({ space }) => space).sort();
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
  const switched = async () => {
    const at = await provider(200), home = homeOf("switched");
    try {
      await signIn(home, at.idp);
      // Cotal deletes no credential through a symbolic link.
      const link = registrations(home)[0]!.userAuth.sentinelCredsPath;
      renameSync(link, `${link}.moved`); symlinkSync(`${link}.moved`, link);
      Object.assign(at.state, { sub: "other-user", spaces: 503 });
      const login = await signIn(home, at.idp);
      check("a switch of accounts whose refresh fails still names the previous account's file that login could not delete",
        existsSync(link) && login.status === 4 && login.err.includes(saved) && login.err.includes(link) && login.err.includes("delete each file named"), login);
      check("  and still says what the replaced sign-in changes for MCP servers from Cloud", /replaced another account's\. .* don't accept MCP servers from Cloud/.test(login.err.replace(/\s+/g, " ")), login);
    } finally { at.close(); }
  };
  const signedOutDuringSync = async () => {
    const both = [await provider(200), await provider(200)].sort((a, b) => a.idp < b.idp ? -1 : 1), home = homeOf("two-accounts");
    const [first, second] = both as [typeof both[0], typeof both[0]];
    try {
      for (const { state } of both) state.spaces = 503;
      for (const { idp } of both) await signIn(home, idp);
      first.state.spaces = 200;
      first.state.onSpaces = () => { deleteIdpSession(home, second.idp); };
      const sync = await cotal(home, ["sync", "--plain"]);
      check("a sync of two accounts refreshes the first one when the second is signed out meanwhile",
        sync.status === 0 && !loadIdpSession(home, second.idp) && loadedSpaces(home).join() === "alpha,beta" && !sync.err.includes("undefined"), sync);
    } finally { for (const at of both) at.close(); }
  };
  const mcpNote = async () => {
    const at = await provider(200), elsewhere = await provider(200), home = homeOf("mcp-note");
    try {
      const first = await signIn(home, at.idp), again = await signIn(home, at.idp);
      check("a first sign-in, and the same account again, say nothing about MCP servers from Cloud", [first, again].every((login) => login.status === 0 && !login.out.includes("MCP servers from Cloud")), { first, again });
      at.state.sub = "other-user";
      const replaced = await signIn(home, at.idp);
      check("a sign-in that replaces another account's says what it changes for them", replaced.status === 0 && /replaced another account's\. .* don't accept MCP servers from Cloud/.test(replaced.out), replaced);
      const second = await signIn(home, elsewhere.idp);
      check("and so does a second account at another server", second.status === 0 && /More than one account is signed in .* don't accept MCP servers from Cloud/.test(second.out), second);
    } finally { at.close(); elsewhere.close(); }
  };
  await Promise.all([failing(), rejected(), held(), changed(), switched(), signedOutDuringSync(), mcpNote()]);
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
