import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:https";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { registry, type Command } from "@cotal-ai/core";
import { homeCotalDir, readMesh, spaceSegment, userAuthStateDir } from "@cotal-ai/workspace";
import { importAccountComputerSpace } from "../../cli/src/commands/sync.js";
import { saveIdpSession } from "../src/login.js";
import "../src/commands.js";

function checkMovedCatalogCleanup(cleanEnv: NodeJS.ProcessEnv): void {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "moved-catalog-"));
  const preload = join(home, "provider.mjs");
  const subject = "catalog-person";
  try {
    // The child runs the built CLI and writes real custody files. Only provider transport is replaced.
    writeFileSync(preload, `
      const { FIXTURE_ISSUER: issuer, FIXTURE_DESTINATION: destination, FIXTURE_SUBJECT: sub } = process.env;
      const part = v => Buffer.from(JSON.stringify(v)).toString("base64url");
      globalThis.fetch = async input => {
        const url = new URL(input), origin = url.origin, idpUrl = origin + "/api/auth";
        if (origin !== issuer && origin !== destination) throw new Error("unexpected provider " + origin);
        const registration = { space: "alpha", server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: "fixture-sentinel", userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "mesh" }, endpoints: { url: origin + "/exchange" } } };
        if (url.pathname === "/.well-known/cotal-mesh") return Response.json(origin === issuer ? { ...registration, nativeMigration: { version: 1, origin: destination } } : registration);
        if (url.pathname === "/api/auth/device/code") return Response.json({ device_code: "fixture", user_code: "FIXTURE", verification_uri: origin + "/approve", verification_uri_complete: origin + "/approve", expires_in: 60, interval: 1 });
        if (url.pathname === "/api/auth/device/token") return Response.json({ access_token: "fixture-session-" + sub, expires_in: 600 });
        if (url.pathname === "/api/auth/token") return Response.json({ token: part({ alg: "none" }) + "." + part({ iss: issuer, aud: "mesh", sub }) + ".fixture" }, { headers: { link: '<' + origin + '/spaces>; rel="https://cotal.ai/relations/space-catalog"' } });
        if (url.pathname === "/api/auth/sign-out") return Response.json({ ok: true });
        if (url.pathname === "/spaces") return Response.json({ v: 1, account: { idpUrl, issuer, sub }, spaces: sub === ${JSON.stringify(subject)} ? [{ id: "stable-alpha", slug: "alpha", name: "Alpha", kind: "personal", role: "member", registration }] : [] });
        throw new Error("unexpected fixture request " + url.pathname);
      };
    `);
    for (const [move, issuer, destination] of [
      ["migrate", "https://old.example", "https://new.example"],
      ["fold", "https://cloud.cotal.ai", "https://cotal.cloud"],
    ] as const) {
      const key = (origin: string) => createHash("sha256").update(`${origin}\0${subject}`).digest("hex");
      const oldUrl = `${issuer}/api/auth`, nextUrl = `${destination}/api/auth`;
      const actions = ["logout", "switch"];
      if (move === "migrate" && process.platform !== "win32") actions.push("linked-catalog", "linked-prior-key", "warn");
      for (const action of actions) {
        const dir = mkdtempSync(join(home, `${move}-${action}-`));
        if (action === "linked-catalog") symlinkSync(mkdtempSync(join(home, "catalog-target-")), join(dir, "catalog"));
        const run = (sub: string, ...args: string[]) => {
          // The runtime folder is the fixture's own, so no command asks a Cotal service that runs on this computer.
          const child = spawnSync(process.execPath, ["--import", pathToFileURL(preload).href, "bin/dist/cotal.js", ...args], {
            env: { ...cleanEnv, HOME: dir, COTAL_HOME: dir, XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: home, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_ALLOW_CHECKOUT_SEED: "1", FIXTURE_ISSUER: issuer, FIXTURE_DESTINATION: destination, FIXTURE_SUBJECT: sub },
            encoding: "utf8", timeout: 30_000,
          });
          assert.ifError(child.error);
          assert.equal(child.status, 0, `${move} ${action}: ${child.stderr}\n${child.stdout}`);
          return child;
        };
        const record = join(dir, "meshes", `${spaceSegment("alpha")}.json`);
        const sentinel = (origin: string) => join(userAuthStateDir(join(dir, "catalog", key(origin), "alpha"), "alpha", { readOnly: true }), "sentinel.creds");
        run(subject, "login", "--idp", oldUrl, "--no-browser", "--plain");
        assert.ok(existsSync(sentinel(issuer)), "initial login saves the original sentinel");
        if (action !== "linked-catalog") {
          run(subject, "login", ...(move === "migrate" ? ["--migrate-from", oldUrl] : ["--idp", nextUrl]), "--no-browser", "--plain");
          assert.equal(JSON.parse(readFileSync(record, "utf8")).catalogOwner, key(destination));
        }
        if (action === "linked-prior-key") {
          const account = join(dir, "catalog", key(issuer));
          const physical = join(dir, "original-owner");
          renameSync(account, physical);
          symlinkSync(physical, account);
        }
        if (action === "warn") {
          const path = sentinel(issuer), physical = join(dir, "sentinel-target");
          renameSync(path, physical);
          symlinkSync(physical, path);
          const { stdout, stderr } = run(subject, "logout", "--idp", nextUrl, "--json");
          const result = JSON.parse(stdout);
          assert.equal(result.outcome, "ok");
          assert.ok(result.warnings.some((warning: { code: string; message: string }) =>
            warning.code === "OPERATION_PARTIAL" && warning.message.includes(path) && warning.message.includes("it is a symbolic link")));
          assert.doesNotMatch(stderr, /could not delete the sentinel credential/);
          assert.equal(existsSync(record), false);
          assert.ok(existsSync(path) && existsSync(physical), "the sentinel link and its target stay");
          console.log("Built CLI logout reports a kept sentinel only in the JSON envelope and exits 0");
          continue;
        }
        if (action === "logout") run(subject, "logout", "--idp", nextUrl, "--plain");
        else run("replacement-person", "login", "--idp", action === "linked-catalog" ? oldUrl : nextUrl, "--no-browser", "--plain");
        assert.equal(existsSync(record), false);
        assert.equal(existsSync(sentinel(issuer)), false, `${move} ${action} removes the original sentinel`);
        assert.equal(existsSync(sentinel(destination)), false, `${move} ${action} leaves no replacement sentinel`);
        console.log(`Built CLI ${move} then ${action} removes its catalog sentinel`);
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

if (process.argv[2] === "child") {
  const oldUrl = process.argv[3]!;
  const login = registry.all<Command>("command").find(command => command.name === "login")!;
  const args = { values: { ...(process.argv[4] === "ordinary" ? { idp: oldUrl } : { "migrate-from": oldUrl }), "no-browser": true, plain: true }, positionals: [], raw: [] };
  login.validate?.(args);
  await login.run(args);
} else {
  const home = mkdtempSync("/var/tmp/mretry-");
  chmodSync(home, 0o700);
  const key = join(home, "key.pem"), cert = join(home, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" });
  let mode = "deadline";
  let oldUrl = "", nextUrl = "", issuer = "";
  const requests: string[] = [];
  const bundle = (url: string) => ({ space: "alpha", server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: "fixture", userAuth: { provider: "cotal", idp: { url, issuer, audience: "mesh" }, endpoints: { url: `${new URL(url).origin}/exchange` } } });
  const server = (old: boolean) => createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
    requests.push(`${old ? "old" : "new"}:${req.url}`);
    res.setHeader("content-type", "application/json");
    if (req.url === "/.well-known/cotal-mesh") res.end(JSON.stringify({ ...bundle(old ? oldUrl : nextUrl), ...(old ? { nativeMigration: { version: 1, origin: new URL(nextUrl).origin } } : {}) }));
    else if (req.url === "/api/auth/device/code") res.end(JSON.stringify({ device_code: "local-device", user_code: "LOCAL", verification_uri: `${issuer}/approve`, verification_uri_complete: `${issuer}/approve`, expires_in: mode === "deadline" ? 1 : 5, interval: mode === "deadline" ? 60 : 1 }));
    else if (req.url === "/api/auth/device/token") { res.statusCode = 400; res.end(JSON.stringify({ error: "expired_token" })); }
    else { res.statusCode = 404; res.end("{}"); }
  });
  const oldServer = server(true), nextServer = server(false);
  for (const instance of [oldServer, nextServer]) await new Promise<void>(resolve => instance.listen(0, "127.0.0.1", resolve));
  issuer = `https://127.0.0.1:${(oldServer.address() as { port: number }).port}`;
  oldUrl = `${issuer}/api/auth`;
  nextUrl = `https://127.0.0.1:${(nextServer.address() as { port: number }).port}/api/auth`;
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.startsWith("XDG_") && key !== "HOME"));
  process.env.COTAL_HOME = join(home, "cotal");
  const ownerKey = createHash("sha256").update(`${issuer}\0person`).digest("hex");
  saveIdpSession(homeCotalDir(), oldUrl, { token: "old-local-canary", sub: "person", expiresAt: Date.now() / 1000 + 600 });
  writeFileSync(join(homeCotalDir(), "space-catalogs.json"), JSON.stringify({ ver: 1, accounts: { [ownerKey]: { idpUrl: oldUrl, issuer, sub: "person", ownerKey, advertised: true } } }));
  importAccountComputerSpace({ idpUrl: oldUrl, issuer, sub: "person", ownerKey }, { id: "stable-alpha", slug: "alpha", name: "Alpha", kind: "team", role: "member", registration: bundle(oldUrl) });
  const before = readMesh("alpha");
  const sessions = readFileSync(join(homeCotalDir(), "idp-sessions.json"), "utf8");
  try {
    for (const cell of ["deadline", "provider", "cancel", "ordinary"]) {
      mode = cell;
      requests.length = 0;
      let output = "", cancelled = false;
      const child = spawn(process.execPath, ["--import", "tsx", import.meta.filename, "child", oldUrl, cell], { env: { ...cleanEnv, HOME: home, COTAL_HOME: process.env.COTAL_HOME, XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"), XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"), XDG_RUNTIME_DIR: home, NODE_EXTRA_CA_CERTS: cert }, stdio: ["ignore", "pipe", "pipe"] });
      const capture = (chunk: Buffer) => {
        output += chunk.toString();
        if (cell === "cancel" && output.includes("Approval code:") && !cancelled) { cancelled = true; child.kill("SIGINT"); }
      };
      child.stdout.on("data", capture); child.stderr.on("data", capture);
      const timer = setTimeout(() => child.kill("SIGKILL"), 15_000);
      const result = await new Promise<{ code: number | null; signal: string | null }>(resolve => child.on("close", (code, signal) => resolve({ code, signal })));
      clearTimeout(timer);
      console.log(JSON.stringify({ cell, ...result, requests, output }));
      assert.deepEqual(readMesh("alpha"), before);
      assert.equal(readFileSync(join(homeCotalDir(), "idp-sessions.json"), "utf8"), sessions);
      assert.ok(!output.includes("old-local-canary"));
      assert.ok(requests.includes(`${cell === "ordinary" ? "old" : "new"}:/api/auth/device/code`));
      assert.equal(requests.some(request => request.endsWith("/device/token")), cell === "provider" || cell === "ordinary");
      if (cell === "cancel") { assert.equal(result.signal, "SIGINT"); assert.doesNotMatch(output, /run `cotal login` again/); }
      else {
        assert.equal(result.code, 1);
        assert.match(output, /device code expired/);
        assert.ok(output.includes(cell === "ordinary" ? "repeat your original login command with the same provider and options" : `run \`cotal login --migrate-from ${oldUrl}\` again`), output);
        if (cell === "ordinary") assert.doesNotMatch(output, /run `cotal login` again/);
      }
    }
  } finally {
    for (const instance of [oldServer, nextServer]) { instance.closeAllConnections(); await new Promise<void>(resolve => instance.close(() => resolve())); }
  }
  console.log("Live registered migration retry smoke passed");
  checkMovedCatalogCleanup(cleanEnv);
}
