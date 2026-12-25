/** Signal cancellation through the built CLI, a foreground daemon and a loopback device provider. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { saveIdpSession } from "@cotal-ai/auth";
import { CommandFailure, recordMesh } from "@cotal-ai/workspace";
import { emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { readReceipt } from "../daemon/install-receipt.js";
import { sourceEditFile } from "../daemon/install-source-edit.js";
import { runSetup } from "../daemon/setup.js";

if (process.platform !== "linux") skipSuite("daemon-login-signals smoke: Linux only");
const keep = process.env.COTAL_DAEMON_SMOKE_KEEP === "1";
const root = mkdtempSync(join(process.env.COTAL_DAEMON_SMOKE_TMP ?? tmpdir(), "dls-"));
const cli = join(dirname(fileURLToPath(import.meta.url)), "../dist/cotal.js");
assert.ok(existsSync(cli), "build the CLI before running this suite");
const home = join(root, "home"), config = join(root, "config"), runtime = join(root, "rt");
const cotal = join(root, "cotal"), daemonHome = join(root, "daemon"), native = join(root, "native");
for (const dir of [home, config, runtime, cotal, daemonHome, native]) mkdirSync(dir, { mode: 0o700 });
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
Object.assign(env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, COTAL_HOME: cotal,
  COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1", PATH: `${native}:${env.PATH}` });
// Only the fixture's directory discovery is allowed. Every native service effect is refused.
for (const name of ["systemctl", "loginctl", "launchctl", "schtasks"]) {
  writeFileSync(join(native, name), `#!${process.execPath}\n${name === "systemctl" ? `if (process.argv.slice(2).join(' ') === '--user show-environment') { console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)}); process.exit(0); }` : ""}\nprocess.exit(99);\n`, { mode: 0o700 });
}

let polls = 0, approved = false, holdPrompt = false;
let releasePrompt: (() => void) | undefined;
let codeRequests = 0, endedStatus = 401, computerStatus = 404, computerAsked = 0;
/** While set, the account host has received the computer's question and not answered it. */
let computerHeld: Promise<void> | undefined;
const token = "signal-smoke-session-marker", endedToken = "signal-smoke-ended-session";
const idp = createServer(async (req, res) => {
  const route = new URL(req.url!, "http://127.0.0.1").pathname;
  const send = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (route.endsWith("/device/code")) {
    codeRequests++;
    if (holdPrompt) await new Promise<void>((resolve) => { releasePrompt = resolve; });
    return void send(200, { device_code: "signal-smoke-device", user_code: "SIGNAL", verification_uri: "http://127.0.0.1/approve",
      verification_uri_complete: "http://127.0.0.1/approve?code=SIGNAL", expires_in: 60, interval: 1 });
  }
  if (route.endsWith("/device/token")) {
    polls++;
    return void (approved ? send(200, { access_token: token, expires_in: 3600 }) : send(400, { error: "authorization_pending" }));
  }
  if (route === "/api/auth/token") {
    if (req.headers.authorization === `Bearer ${endedToken}`) return void send(endedStatus, {});
    const jwt = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from('{"sub":"signal-smoke-user"}').toString("base64url")}.sig`;
    return void send(200, { token: jwt });
  }
  if (route.startsWith("/api/cli/machines/") && req.method === "PUT") {
    computerAsked++;
    await computerHeld;
    return void send(computerStatus, computerStatus === 200 ? { v: 1, machine: { id: route.split("/").at(-1), lastSeenAt: new Date().toISOString() } } : {});
  }
  send(404, {});
});
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`;
const children = new Set<ChildProcess>();
function run(args: string[], home = daemonHome, node: string[] = []) {
  const child = spawn(process.execPath, [...node, cli, "daemon", ...args, "--daemon-home", home], { cwd: root, env: smokeTelemetryEnv(env), stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let out = "", err = "";
  child.stdout.on("data", (b) => { out += String(b); });
  child.stderr.on("data", (b) => { err += String(b); });
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; out: string; err: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => { children.delete(child); resolve({ code, signal, out, err }); });
  });
  const timer = args[0] === "serve" ? undefined : setTimeout(() => child.kill("SIGKILL"), 20_000);
  void done.finally(() => { if (timer) clearTimeout(timer); });
  return { child, done, stderr: () => err, stdout: () => out };
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean, label: string) {
  const end = Date.now() + 10_000;
  while (!predicate()) { assert.ok(Date.now() < end, `timed out: ${label}`); await sleep(20); }
}
let failures = 0, passed = 0;
async function cell(name: string, body: () => Promise<void>) {
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures++; console.error(`FAIL ${name}: ${String(error)}`); }
}

const unitDir = join(config, "systemd/user");
mkdirSync(unitDir, { recursive: true, mode: 0o700 });
/** Record an installed service for this home and return its unit's text. */
function installService(home: string): string {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const unit = `cotal-daemon-${createHash("sha256").update(home).digest("hex").slice(0, 16)}.service`;
  const unitPath = join(unitDir, unit);
  const unitBytes = `[Unit]\nDescription=Cotal machine daemon\n\n[Service]\nType=simple\nExecStart="${process.execPath}" "${cli}" daemon serve --daemon-home "${home}"\nRestart=always\n\n[Install]\nWantedBy=default.target\n`;
  writeFileSync(unitPath, unitBytes, { mode: 0o600 });
  const receipt = { v: 1, unit, unitPath, daemonHome: home, unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString() };
  writeFileSync(join(home, "service-unit.json"), JSON.stringify(receipt), { mode: 0o600 });
  return unitBytes;
}
const unitBytes = installService(daemonHome);
// Only the service-only setup path needs a registered space. No broker is needed before sign-in.
const recordSpace = (space: string, provider: string): void => {
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = cotal;
  try {
    recordMesh({ space, server: "nats://127.0.0.1:1", root, mode: "user", ts: new Date().toISOString(),
      userAuth: { provider: "cotal", idp: { url: provider, issuer: provider, audience: provider } } });
  } finally {
    if (previousHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previousHome;
  }
};
recordSpace("signal-smoke", url);
const commands = [
  { name: "login", args: ["login", "--idp", url], prompt: "Approve sign-in" },
  { name: "setup discovery", args: ["setup", "--space", "discovery-smoke", "--idp", url], prompt: "Approve this machine" },
  { name: "setup service-only", args: ["setup", "--no-manager", "--space", "signal-smoke", "--idp", url, "--wait", "0"], prompt: "Approve this machine" },
];
const sessionFile = join(daemonHome, "idp-sessions.json");
const daemon = run(["serve"]);
// The daemon stays up longer than an individual CLI call.
try {
  await until(() => daemon.stdout().includes("daemon ready at "), "foreground daemon ready");
  for (const command of commands) {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const presentation of ["rich", "plain", "json"] as const) {
        await cell(`${command.name} ${signal} ${presentation}`, async () => {
          const before = polls;
          const attempt = run([...command.args, ...(presentation === "rich" ? [] : [`--${presentation}`])]);
          await until(() => attempt.stderr().includes(command.prompt) && polls > before, "prompt and provider poll");
          attempt.child.kill(signal);
          const result = await attempt.done;
          const atExit = polls;
          await sleep(1100);
          console.log(JSON.stringify({ command: command.name, signal, presentation, code: result.code, exitSignal: result.signal,
            hasCancellation: /cancelled/.test(result.err + result.out), hasHelp: /Usage\n/.test(result.err), pollsAtExit: atExit, pollsAfter: polls }));
          assert.equal(polls, atExit, "provider polling stopped before CLI exit");
          assert.equal(existsSync(sessionFile), false, "no session saved");
          assert.equal(result.code, 1);
          assert.equal(result.signal, null);
          if (presentation === "json") {
            const doc = JSON.parse(result.out);
            assert.equal(doc.outcome, "refused");
            assert.equal(doc.error.code, "USAGE_INVALID");
            assert.equal(doc.error.cause.code, "CANCELLED");
          } else {
            assert.match(result.err, /cancelled/);
            assert.doesNotMatch(result.err, /Usage\n|Examples\n|Options\n/);
          }
          const status = await run(["status", "--json"]).done;
          assert.equal(status.code, 0);
          assert.equal(JSON.parse(status.out).result.state, "ready");
        });
      }
    }
  }
  // Before the prompt there is no attempt ID to cancel. Closing the socket is the safe boundary.
  for (const command of commands) for (const signal of ["SIGINT", "SIGTERM"] as const) {
    await cell(`${command.name} ${signal} before prompt`, async () => {
      holdPrompt = true;
      const before = codeRequests;
      const attempt = run([...command.args, "--json"]);
      try {
        await until(() => codeRequests > before, "provider device request");
        attempt.child.kill(signal);
        const result = await attempt.done;
        console.log(JSON.stringify({ command: command.name, signal, beforePrompt: true, code: result.code, exitSignal: result.signal }));
        assert.equal(result.code, 1);
        const doc = JSON.parse(result.out);
        assert.equal(doc.error.code, "USAGE_INVALID");
        assert.equal(doc.error.cause.code, "ABANDONED");
        assert.equal(existsSync(sessionFile), false);
      } finally { holdPrompt = false; releasePrompt?.(); releasePrompt = undefined; }
    });
  }
  // The desktop app stops the same sign-in with a line on its bridge's input.
  for (const when of ["after", "before"] as const) {
    await cell(`the desktop app's stop ${when} the prompt`, async () => {
      holdPrompt = when === "before";
      const before = { codeRequests, polls };
      const child = spawn(process.execPath, [cli, "daemon", "desktop", "--daemon-home", daemonHome], { cwd: root, env: smokeTelemetryEnv(env), stdio: ["pipe", "pipe", "ignore"] });
      children.add(child);
      let out = "";
      child.stdout.on("data", (b) => { out += String(b); });
      const done = new Promise<void>((resolve) => child.once("close", () => { children.delete(child); resolve(); }));
      try {
        child.stdin.write(`${JSON.stringify({ op: "login", idp: url })}\n`);
        await until(() => when === "before" ? codeRequests > before.codeRequests : out.includes("login-prompt") && polls > before.polls, "the sign-in to wait");
        child.stdin.write('{"cancel":true}\n');
        await done;
        const atEnd = polls;
        const end = JSON.parse(out.trim().split("\n").at(-1)!);
        console.log(JSON.stringify({ desktop: when, code: end.error?.code, native: end.error?.native?.code, pollsAtEnd: atEnd }));
        assert.equal(end.ok, false);
        assert.equal(end.error.code, "USAGE_INVALID");
        assert.equal(end.error.native.code, "CANCELLED");
        await sleep(1100);
        assert.equal(polls, atEnd, "provider polling stopped before the answer");
        assert.equal(existsSync(sessionFile), false, "no session saved");
      } finally { holdPrompt = false; releasePrompt?.(); releasePrompt = undefined; }
    });
  }
  // With no service yet, the approval comes first, so a person who cancels it is left without a service.
  const freshHome = join(root, "fresh");
  mkdirSync(freshHome, { mode: 0o700 });
  const fresh = [{ name: "setup account", args: ["setup", "--idp", url] }, ...commands.slice(1)].map(command => ({ ...command, name: `${command.name} with no service`, home: freshHome }));
  for (const { name, args, home } of fresh) {
    await cell(`${name}: a cancelled approval installs nothing`, async () => {
      const before = polls, units = readdirSync(unitDir).join();
      const attempt = run([...args, "--json"], home);
      await until(() => (attempt.stderr().includes("Approve this machine") && polls > before) || attempt.child.exitCode !== null, "prompt and provider poll");
      assert.equal(attempt.child.exitCode, null, `the approval is asked for: ${attempt.stderr() + attempt.stdout()}`);
      attempt.child.kill("SIGINT");
      const result = await attempt.done;
      assert.equal(result.code, 1);
      assert.equal(JSON.parse(result.out).error.cause.code, "CANCELLED");
      assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
      assert.equal(existsSync(join(home, "idp-sessions.json")), false);
    });
  }
  // The saved sign-in looks valid here, and only the provider knows that it has ended.
  const endedHome = join(root, "ended");
  mkdirSync(endedHome, { mode: 0o700 });
  saveIdpSession(endedHome, url, { token: endedToken, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
  for (const { name, args } of fresh) {
    await cell(`${name} and a sign-in the provider has ended: a cancelled approval installs nothing`, async () => {
      const before = polls, units = readdirSync(unitDir).join();
      const attempt = run([...args, "--json"], endedHome);
      await until(() => (attempt.stderr().includes("Approve this machine") && polls > before) || attempt.child.exitCode !== null, "prompt and provider poll");
      assert.equal(attempt.child.exitCode, null, `the approval is asked for: ${attempt.stderr() + attempt.stdout()}`);
      attempt.child.kill("SIGINT");
      assert.equal(JSON.parse((await attempt.done).out).error.cause.code, "CANCELLED");
      assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
    });
  }
  // A 403 says neither that the sign-in ended nor that it works.
  for (const { name, args } of fresh) for (const input of [[], ["--no-input"]]) {
    await cell(`${[name, ...input].join(" ")} and a provider that answers 403: no approval, no service, and the sign-in is kept`, async () => {
      endedStatus = 403;
      const before = codeRequests, units = readdirSync(unitDir).join(), saved = readFileSync(join(endedHome, "idp-sessions.json"));
      const { code, out } = await run([...args, ...input, "--json"], endedHome).done.finally(() => { endedStatus = 401; });
      const { error } = JSON.parse(out);
      assert.deepEqual([code, error.code], [2, "PERMISSION_DENIED"], out);
      assert.match(error.message, /HTTP 403/);
      assert.equal(codeRequests, before, "no approval was requested");
      assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
      assert.deepEqual(readFileSync(join(endedHome, "idp-sessions.json")), saved, "the saved sign-in is unchanged");
    });
  }
  await cell("setup --no-manager with no service refuses an unregistered space before it asks for an approval", async () => {
    const before = codeRequests, units = readdirSync(unitDir).join();
    const result = await run(["setup", "--no-manager", "--space", "not-registered-here", "--idp", url, "--json"], freshHome).done;
    assert.equal(JSON.parse(result.out).error.code, "TARGET_NOT_FOUND", result.out);
    assert.equal(codeRequests, before);
    assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
  });
  // A service that just started answers setup before the account host has answered it. The host holds its answer
  // back until setup has asked the service eight times. A host that answered at once takes four or five.
  const asks = join(root, "asks.mjs");
  writeFileSync(asks, `import { Socket } from "node:net";
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  if ([args[0]].flat()[0]?.path) process.stderr.write("asks the service\\n");
  return connect.apply(this, args);
};\n`);
  for (const { status, code, message } of [
    { status: 404, code: undefined, message: /./ },
    { status: 200, code: "UNSUPPORTED", message: /an account manages this computer's spaces/ },
    { status: 503, code: "DEPENDENCY_UNAVAILABLE", message: /has not confirmed whether it manages this computer/ },
  ]) {
    await cell(`setup --no-manager waits for an account host that answers ${status}`, async () => {
      const home = join(root, `host-${status}`);
      installService(home);
      saveIdpSession(home, url, { token, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "signal-smoke-user" });
      computerStatus = status;
      let answer = () => {};
      computerHeld = new Promise((resolve) => { answer = resolve; });
      const before = computerAsked;
      const service = run(["serve"], home);
      try {
        await until(() => service.stdout().includes("daemon ready at ") && computerAsked > before, "the service answers and has asked the account host");
        const setup = run(["setup", "--no-manager", "--space", "signal-smoke", "--idp", url, "--wait", "0", "--json"], home, [`--import=${asks}`]);
        const asked = () => setup.stderr().split("asks the service").length - 1;
        await until(() => asked() >= 8 || setup.child.exitCode !== null, "setup asks the service again");
        assert.equal(setup.child.exitCode, null, `setup waits while the account host has not answered: ${setup.stdout()}`);
        answer();
        const result = await setup.done;
        const { error } = JSON.parse(result.out);
        if (code) assert.equal(error.code, code, result.out);
        else assert.doesNotMatch(error.message, /account host|an account manages/, "a host without account computers is not refused as one");
        assert.match(error.message, message, result.out);
      } finally { answer(); computerStatus = 404; computerHeld = undefined; service.child.kill("SIGTERM"); await service.done; }
    });
  }
  // A discovery document may spell its provider address with a final slash. A saved sign-in is kept without it.
  await cell("setup --space with a discovery name uses the saved sign-in of an address with a final slash", async () => {
    const home = join(root, "named"), preload = join(root, "named.mjs");
    mkdirSync(home, { mode: 0o700 });
    saveIdpSession(home, "https://product.example/api/auth", { token, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "signal-smoke-user" });
    writeFileSync(preload, `const real = globalThis.fetch, name = "https://product.example";
globalThis.fetch = async (input, init) => String(input) === name + "/.well-known/cotal-mesh"
  ? new Response(JSON.stringify({ userAuth: { idp: { url: name + "/api/auth/", issuer: name, audience: "product" } } }))
  : real(String(input).replace(name + "/api/auth", ${JSON.stringify(url)}), init);\n`);
    const before = codeRequests;
    const result = await run(["setup", "--space", "signal-named", "--idp", "product.example", "--no-input", "--json"], home, [`--import=${preload}`]).done;
    // This fixture refuses every native service effect, so the install is as far as setup gets.
    assert.match(JSON.parse(result.out).error.message, /linger could not be enabled/, result.out);
    assert.equal(codeRequests, before, "no approval was asked for");
  });
  // The desktop app calls setup in its own process, with a signal for its stop button. Resolves to the refusal.
  const setupHere = async (opts: Pick<Parameters<typeof runSetup>[0], "space" | "noManager" | "onPrompt" | "signal"> & { daemonHome: string }): Promise<CommandFailure> => {
    const saved = { ...process.env }, entry = process.argv[1]!, flags = process.execArgv;
    Object.assign(process.env, env);
    // The service it would install runs this entry, without the loader of this suite.
    process.argv[1] = cli;
    process.execArgv = [];
    try {
      const refusal = await runSetup({ ...opts, paths: daemonPathsFor(opts.daemonHome), idp: url, waitSeconds: 0, report: () => {} }).then(() => undefined, (error: unknown) => error);
      assert.ok(refusal instanceof CommandFailure, String(refusal));
      return refusal;
    } finally {
      process.argv[1] = entry;
      process.execArgv = flags;
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  };
  // It has no resume of the CLI's either, so setup has to finish a saved service change itself.
  await cell("setup --space finishes an interrupted service change before it looks for the service", async () => {
    writeFileSync(sourceEditFile(daemonHome), JSON.stringify({ v: 1, receipt: readReceipt(daemonPathsFor(daemonHome)), previousSource: unitBytes, nextSource: unitBytes.replace("Restart=always", "Restart=always\nEnvironment=PATH=/usr/bin") }), { mode: 0o600 });
    try {
      const refusal = await setupHere({ daemonHome, noManager: true, space: "not-registered-here", onPrompt: () => assert.fail("no approval is needed") });
      assert.equal(refusal.code, "TARGET_NOT_FOUND", refusal.message);
      assert.equal(existsSync(sourceEditFile(daemonHome)), false, "the saved change is finished");
    } finally { rmSync(sourceEditFile(daemonHome), { force: true }); }
  });
  for (const when of ["after", "before"] as const) {
    await cell(`the desktop app's stop of a setup with no service ${when} the prompt installs nothing`, async () => {
      const units = readdirSync(unitDir).join(), stop = new AbortController(), before = codeRequests;
      let prompts = 0;
      holdPrompt = when === "before";
      try {
        let ended: CommandFailure | undefined;
        const setup = setupHere({ daemonHome: freshHome, space: "signal-smoke", signal: stop.signal, onPrompt: () => { prompts++; } }).then(refusal => ended = refusal);
        await until(() => (when === "before" ? codeRequests > before : prompts > 0) || ended !== undefined, "the sign-in to wait");
        assert.equal(ended, undefined, "the approval is asked for");
        stop.abort();
        const refusal = await setup;
        assert.equal(refusal.native?.code, when === "before" ? "ABANDONED" : "CANCELLED", refusal.message);
        const atEnd = polls;
        await sleep(1100);
        assert.equal(polls, atEnd, "provider polling stopped before the answer");
        assert.equal(existsSync(join(freshHome, "idp-sessions.json")), false, "no session saved");
        assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
      } finally { stop.abort(); holdPrompt = false; releasePrompt?.(); releasePrompt = undefined; }
    });
  }
  await cell("setup --space with no service refuses another provider before it asks for an approval", async () => {
    const before = codeRequests, units = readdirSync(unitDir).join();
    const result = await run(["setup", "--space", "signal-smoke", "--idp", url.replace("/api/auth", "/other/auth"), "--json"], freshHome).done;
    assert.equal(JSON.parse(result.out).error.cause?.code, "IDP_MISMATCH", result.out);
    assert.equal(codeRequests, before);
    assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
  });
  // `cotal register` takes the provider address of a remote space's bundle as it is written there.
  await cell("setup --space with no service refuses a provider when the recorded one is not a usable address", async () => {
    const before = codeRequests, units = readdirSync(unitDir).join();
    for (const recorded of ["not a url", "http://192.0.2.1/api/auth"]) {
      recordSpace("unusable-provider", recorded);
      const result = await run(["setup", "--space", "unusable-provider", "--idp", url, "--json"], freshHome).done;
      const { error } = JSON.parse(result.out);
      assert.equal(error.code, "USAGE_INVALID", result.out);
      assert.equal(error.cause?.code, "IDP_MISMATCH", result.out);
      assert.match(error.remedy ?? "", /register the space again/, result.out);
    }
    assert.equal(codeRequests, before);
    assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
  });
  // `--no-input` never waits for a person, so it refuses where the command would ask for an approval.
  for (const { name, args, home } of [...commands.map(command => ({ ...command, home: daemonHome })),
    { name: "setup account", args: ["setup", "--idp", url], home: daemonHome }, ...fresh,
    ...fresh.map(command => ({ ...command, name: `${command.name} and a sign-in the provider has ended`, home: endedHome }))]) {
    await cell(`${name} --no-input refuses before the provider is asked`, async () => {
      const before = codeRequests, units = readdirSync(unitDir).join();
      const result = await run([...args, "--no-input", "--json"], home).done;
      const doc = JSON.parse(result.out);
      assert.equal(result.code, 2);
      assert.equal(doc.error.code, "AUTH_REQUIRED");
      assert.match(doc.error.message, /--no-input/);
      assert.match(doc.error.remedy, /without --no-input/);
      assert.equal(codeRequests, before, "no device request");
      assert.doesNotMatch(result.err, /approve this machine/i);
      assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
      assert.equal(existsSync(join(home, "idp-sessions.json")), home === endedHome);
    });
  }
  await cell("bare setup on a signed-out service names both ways to sign in", async () => {
    const before = codeRequests;
    const result = await run(["setup", "--json"]).done;
    const { error } = JSON.parse(result.out);
    assert.equal(result.code, 2);
    assert.equal(error.code, "AUTH_REQUIRED");
    assert.match(error.message, /not signed in.*--cloud.*--idp <url>/);
    assert.equal(codeRequests, before);
  });
  await cell("unknown login flag still prints usage", async () => {
    const result = await run(["login", "--signal-smoke-unknown"]).done;
    assert.equal(result.code, 1);
    assert.match(result.err, /signal-smoke-unknown/);
    assert.match(result.err, /Usage\n/);
  });
  await cell("a second Ctrl-C exits while the daemon cannot acknowledge cancellation", async () => {
    const attempt = run(["login", "--idp", url, "--json"]);
    try {
      await until(() => attempt.stderr().includes("Approval code"), "device prompt");
      assert.ok(daemon.child.kill("SIGSTOP"));
      assert.ok(attempt.child.kill("SIGINT"));
      await sleep(250);
      assert.equal(attempt.child.exitCode, null);
      assert.equal(attempt.child.signalCode, null, "the first interrupt waits for cancellation");
      assert.ok(attempt.child.kill("SIGINT"));
      const result = await attempt.done;
      assert.equal(result.signal, "SIGINT");
      assert.equal(existsSync(sessionFile), false);
    } finally {
      daemon.child.kill("SIGCONT");
    }
  });
  await cell("approval still signs in and saves a session", async () => {
    const ready = await run(["status", "--json"]).done;
    assert.equal(ready.code, 0);
    assert.equal(JSON.parse(ready.out).result.state, "ready");
    approved = true;
    const result = await run(["login", "--idp", url]).done;
    assert.equal(result.code, 0);
    assert.match(result.out, /Signed in/);
    assert.ok(existsSync(sessionFile));
    assert.doesNotMatch(result.out + result.err, new RegExp(token));
  });
  await cell("a saved sign-in needs no approval, so --no-input goes on", async () => {
    const before = codeRequests;
    const result = await run(["setup", "--idp", url, "--no-input", "--json"]).done;
    assert.notEqual(JSON.parse(result.out).error?.code, "AUTH_REQUIRED");
    assert.match(result.err, /already signed in; no approval was needed/);
    assert.equal(codeRequests, before);
  });
} finally {
  releasePrompt?.();
  for (const child of children) child.kill("SIGTERM");
  await Promise.all([...children].map((child) => new Promise<void>((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.once("close", () => { clearTimeout(timer); resolve(); });
  })));
  await new Promise<void>((resolve) => idp.close(() => resolve()));
  console.log(`signal smoke root: ${root}`);
  if (!keep) rmSync(root, { recursive: true, force: true });
}
assert.equal(failures, 0, `${failures} signal cells failed`);
emitSentinel({ passed, failed: failures });
