/** Signal cancellation through the built CLI, a foreground daemon and a loopback device provider. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { saveIdpSession } from "@cotal-ai/auth";
import { acquireLock, CommandFailure, recordMesh, userAuthStateDir } from "@cotal-ai/workspace";
import { emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { withServiceChange } from "../daemon/agent-app-admission.js";
import { daemonPathsFor, EndpointRefusal } from "../daemon/endpoint.js";
import { readReceipt } from "../daemon/install-receipt.js";
import { sourceEditFile } from "../daemon/install-source-edit.js";
import { runAccountSetup, runSetup } from "../daemon/setup.js";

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
for (const name of ["systemctl", "systemd-run", "loginctl", "launchctl", "schtasks"]) {
  writeFileSync(join(native, name), `#!${process.execPath}\n${name === "systemctl" ? `if (process.argv.slice(2).join(' ') === '--user show-environment') { console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)}); process.exit(0); }` : ""}\nprocess.exit(99);\n`, { mode: 0o700 });
}

// This service manager accepts an install. A start asks the suite to run the daemon and waits for it.
const working = join(root, "working");
mkdirSync(working, { mode: 0o700 });

let polls = 0, approved = false, holdPrompt = false;
/** Runs when the working service manager starts the service. */
let startService: (() => Promise<void>) | undefined;
let sessionEnded = false;
let releasePrompt: (() => void) | undefined;
let codeRequests = 0, spaceChecks = 0;
const token = "signal-smoke-session-marker";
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
  if (route === "/start-service") {
    await startService?.();
    return void send(startService ? 200 : 500, {});
  }
  if (route === "/api/auth/token") {
    if (sessionEnded) return void send(401, {});
    // The daemon looks at the shape and the end of this token. Only a space would check its signature.
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return void send(200, { token: `${part({ alg: "EdDSA" })}.${part({ sub: "signal-smoke-user", exp: Math.floor(Date.now() / 1000) + 3600 })}.${part("signature")}` });
  }
  // The auth service of the registered space. It hosts no computers, which ends the connection check without a broker.
  if (route === "/space/service-endpoint-authority") spaceChecks++;
  send(404, {});
});
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${(idp.address() as AddressInfo).port}/api/auth`;
writeFileSync(join(working, "loginctl"), `#!${process.execPath}\nif (process.argv[2] === "show-user") console.log("Linger=yes");\n`, { mode: 0o700 });
writeFileSync(join(working, "systemctl"), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("show-environment")) console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});
else if (args.includes("--property=UnitFileState")) console.log("enabled");
else if (args.includes("start")) fetch(${JSON.stringify(new URL("/start-service", url).href)}).then(reply => { process.exitCode = reply.ok ? 0 : 1; }, () => { process.exitCode = 1; });
`, { mode: 0o700 });
const children = new Set<ChildProcess>();
function run(args: string[], home = daemonHome, services = native) {
  const child = spawn(process.execPath, [cli, "daemon", ...args, "--daemon-home", home], { cwd: root, env: { ...smokeTelemetryEnv(env), PATH: env.PATH!.replace(native, services) }, stdio: ["ignore", "pipe", "pipe"] });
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
async function until(predicate: () => boolean, label: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!predicate()) { assert.ok(Date.now() < end, `timed out: ${label}`); await sleep(20); }
}
let failures = 0, passed = 0;
async function cell(name: string, body: () => Promise<void>) {
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures++; console.error(`FAIL ${name}: ${String(error)}`); }
}

const unit = `cotal-daemon-${createHash("sha256").update(daemonHome).digest("hex").slice(0, 16)}.service`;
const unitDir = join(config, "systemd/user");
mkdirSync(unitDir, { recursive: true, mode: 0o700 });
const unitPath = join(unitDir, unit);
const unitBytes = `[Unit]\nDescription=Cotal machine daemon\n\n[Service]\nType=simple\nExecStart="${process.execPath}" "${cli}" daemon serve --daemon-home "${daemonHome}"\nRestart=always\n\n[Install]\nWantedBy=default.target\n`;
writeFileSync(unitPath, unitBytes, { mode: 0o600 });
writeFileSync(join(daemonHome, "service-unit.json"), JSON.stringify({ v: 1, unit, unitPath, daemonHome,
  unitSha256: createHash("sha256").update(unitBytes).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
// Only the service-only setup path needs a registered space. No broker is needed before sign-in.
function register(space: string, provider: string): void {
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = cotal;
  try {
    recordMesh({ space, server: "nats://127.0.0.1:1", root, mode: "user", ts: new Date().toISOString(),
      userAuth: { provider: "cotal", idp: { url: provider, issuer: provider, audience: provider }, endpoints: { url: new URL("/space", url).href }, remote: true,
        sentinelCredsPath: join(userAuthStateDir(root, space, { readOnly: true }), "sentinel.creds") } });
  } finally {
    if (previousHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previousHome;
  }
}
register("signal-smoke", url);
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
  const fresh = [
    { name: "setup account with no service", args: ["setup", "--idp", url] },
    { name: "setup of a space to discover with no service", args: ["setup", "--space", "discovery-smoke", "--idp", url] },
    { name: "setup of a registered space with no service", args: ["setup", "--space", "signal-smoke", "--idp", url] },
  ].map(command => ({ ...command, home: freshHome }));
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
      assert.doesNotMatch(result.err, /^service:/m);
      assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
      assert.equal(existsSync(join(home, "idp-sessions.json")), false);
    });
  }
  // This fixture refuses every native service effect, so an install ends at linger.
  const reachesInstall = (result: { out: string; err: string }) => assert.match(JSON.parse(result.out).error.message, /linger could not be enabled/, result.out + result.err);
  await cell("setup of a space with no service goes on to the install after the approval", async () => {
    const home = join(root, "approved"), before = codeRequests;
    mkdirSync(home, { mode: 0o700 });
    const waiting = polls, units = readdirSync(unitDir).join(), attempt = run(["setup", "--space", "signal-smoke", "--idp", url, "--json"], home);
    await until(() => polls > waiting || attempt.child.exitCode !== null, "the provider poll");
    assert.equal(attempt.child.exitCode, null, "the approval is asked for");
    assert.deepEqual([readdirSync(unitDir).join(), existsSync(join(home, "service-unit.json"))], [units, false], "no service while the approval waits");
    approved = true;
    const result = await attempt.done.finally(() => { approved = false; });
    reachesInstall(result);
    assert.notEqual(readdirSync(unitDir).join(), units, "the service is written after the approval");
    assert.equal(codeRequests, before + 1, "one approval was asked for");
    assert.match(result.err, /sign-in: signed in as/);
    assert.ok(existsSync(join(home, "idp-sessions.json")), "the sign-in is saved");
  });
  // The service checks the new sign-in too. When that ends first, a second approval would again leave a service behind if it is declined.
  // `late-smoke` is registered with another provider when the service starts. `odd-smoke` records an address no sign-in accepts.
  register("odd-smoke", "http://provider.example/api/auth");
  for (const { name, space, ends, code, message, checks, remedy = "", approvals = 1 } of [
    { name: "asks once, installs and checks the space", space: "signal-smoke", ends: false, code: "LIFECYCLE_BLOCKED", message: /could not confirm an answering Manager/, checks: true },
    { name: "asks once, also when the provider ends the new sign-in", space: "signal-smoke", ends: true, code: "AUTH_REQUIRED", message: /background service is installed and running.*no second approval was requested/, checks: false },
    { name: "names the space's own provider when that turns out to be another one", space: "late-smoke", ends: false, code: "USAGE_INVALID", message: /^--idp does not match the space's pinned sign-in provider; nothing was registered$/, checks: false, remedy: url.replace("/api/auth", "/other/auth") },
    { name: "refuses when the space records an address no sign-in accepts", space: "odd-smoke", ends: false, code: "USAGE_INVALID", message: /^--idp does not match the space's pinned sign-in provider; no sign-in was started and nothing was registered$/, checks: false, approvals: 0, remedy: `cotal space add --root ${root} --force --file <bundle.json>` },
  ]) {
    await cell(`setup of a space with no service ${name}`, async () => {
      const home = mkdtempSync(join(root, "installed-")), before = codeRequests, checked = spaceChecks;
      let service: ReturnType<typeof run> | undefined;
      startService = async () => {
        sessionEnded = ends;
        if (space === "late-smoke") register(space, url.replace("/api/auth", "/other/auth"));
        service = run(["serve"], home);
        await until(() => service!.stdout().includes("daemon ready at "), "the installed service answers");
      };
      approved = true;
      try {
        const attempt = run(["setup", "--space", space, "--idp", url, "--json"], home, working);
        await until(() => codeRequests > before + approvals || attempt.child.exitCode !== null, "setup to end", 18_000);
        assert.equal(codeRequests, before + approvals, "approvals asked for");
        const result = await attempt.done, { error } = JSON.parse(result.out);
        assert.ok(service, `the service was started: ${result.out}`);
        assert.equal(/sign-in: signed in as/.test(result.err), approvals > 0, result.err);
        assert.doesNotMatch(result.err, /already signed in/);
        assert.equal(error.code, code, result.out);
        assert.match(error.message, message, result.out);
        assert.ok(`${error.remedy}`.includes(remedy), `the next step fits: ${result.out}`);
        assert.equal(spaceChecks > checked, checks, "the space's auth service is asked when the sign-in is usable there");
      } finally {
        approved = false; sessionEnded = false; startService = undefined;
        service?.child.kill("SIGTERM");
        await service?.done;
      }
    });
  }
  // The service still comes first where it may need no approval, where one cannot help, and with --no-manager.
  for (const { name, args, expiresIn, space = "signal-smoke", savedAt = url } of [
    { name: "a saved sign-in", args: ["--idp", url], expiresIn: 3600 },
    { name: "a saved sign-in past its recorded expiry", args: ["--idp", url], expiresIn: -60 },
    { name: "a sign-in at another provider, which can list a space this computer does not know,", args: ["--idp", url], expiresIn: 3600, space: "discovery-smoke", savedAt: url.replace("/api/auth", "/other/auth") },
    { name: "a space recorded with another provider", args: ["--idp", url.replace("/api/auth", "/other/auth")] },
    { name: "--no-manager", args: ["--idp", url, "--no-manager", "--wait", "0"] },
  ]) {
    await cell(`setup of a space with no service and ${name} asks for no approval before the install`, async () => {
      const home = mkdtempSync(join(root, "later-")), before = codeRequests;
      if (expiresIn !== undefined) saveIdpSession(home, savedAt, { token, expiresAt: Math.floor(Date.now() / 1000) + expiresIn, sub: "signal-smoke-user" });
      reachesInstall(await run(["setup", "--space", space, ...args, "--json"], home).done);
      assert.equal(codeRequests, before);
    });
  }
  // The desktop app calls setup in its own process, with a signal for its stop button. Resolves to the refusal.
  const setupHere = async ({ program = cli, space, ...opts }: Pick<Parameters<typeof runSetup>[0], "onPrompt" | "signal"> & { daemonHome: string; space?: string; program?: string }): Promise<CommandFailure> => {
    const saved = { ...process.env }, entry = process.argv[1]!, flags = process.execArgv;
    for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
    Object.assign(process.env, env);
    // The service it would install runs this entry, without the loader of this suite.
    process.argv[1] = program;
    process.execArgv = [];
    try {
      const all = { ...opts, paths: daemonPathsFor(opts.daemonHome), idp: url, report: () => {} };
      const refusal = await (space === undefined ? runAccountSetup(all) : runSetup({ ...all, space, waitSeconds: 0 })).then(() => undefined, (error: unknown) => error);
      if (refusal instanceof EndpointRefusal) throw refusal;
      assert.ok(refusal instanceof CommandFailure, String(refusal));
      return refusal;
    } finally {
      process.argv[1] = entry;
      process.execArgv = flags;
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  };
  for (const when of ["after the prompt", "before the prompt", "before the setup"] as const) {
    await cell(`the desktop app's stop ${when} of a setup with no service installs nothing`, async () => {
      const units = readdirSync(unitDir).join(), stop = new AbortController(), before = codeRequests;
      let prompts = 0;
      holdPrompt = when === "before the prompt";
      if (when === "before the setup") stop.abort();
      try {
        let ended: CommandFailure | undefined;
        const setup = setupHere({ daemonHome: freshHome, space: "signal-smoke", signal: stop.signal, onPrompt: () => { prompts++; } }).then(refusal => ended = refusal);
        await until(() => (when === "before the prompt" ? codeRequests > before : prompts > 0) || ended !== undefined, "the sign-in to wait");
        if (when !== "before the setup") assert.equal(ended, undefined, "the approval is asked for");
        stop.abort();
        const refusal = await setup;
        assert.equal(refusal.native?.code, when === "before the prompt" ? "ABANDONED" : "CANCELLED", refusal.message);
        assert.equal(codeRequests - before, when === "before the setup" ? 0 : 1);
        const atEnd = polls;
        await sleep(1100);
        assert.equal(polls, atEnd, "provider polling stopped before the answer");
        assert.equal(existsSync(join(freshHome, "idp-sessions.json")), false, "no session saved");
        assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
      } finally { stop.abort(); holdPrompt = false; releasePrompt?.(); releasePrompt = undefined; }
    });
  }
  // macOS runs a copy of the app that was not moved to Applications from a folder like this one.
  const temporary = join(root, "AppTranslocation", "C0FFEE", "d", "runtime");
  mkdirSync(join(temporary, "dist"), { recursive: true });
  writeFileSync(join(temporary, "desktop-runtime.json"), "{}");
  writeFileSync(join(temporary, "dist/cotal.js"), "");
  copyFileSync(join(dirname(cli), "../package.json"), join(temporary, "package.json"));
  for (const space of ["signal-smoke", undefined]) {
    await cell(`setup of ${space ? "a space" : "an account"} from a temporary copy of the app refuses before it asks for an approval`, async () => {
      const before = codeRequests, stop = new AbortController();
      const refusal = await setupHere({ daemonHome: freshHome, program: join(temporary, "dist/cotal.js"), space, signal: stop.signal, onPrompt: () => stop.abort() });
      assert.equal(refusal.native?.code, "TRANSIENT_LOCATION", refusal.message);
      assert.equal(codeRequests, before, "no device request");
      assert.equal(existsSync(join(freshHome, "idp-sessions.json")), false);
    });
  }
  for (const target of [["--space", "signal-smoke"], []]) {
    await cell(`setup of ${target.length ? "a space" : "an account"} with an unreadable sign-in cache refuses before it asks for an approval`, async () => {
      const home = mkdtempSync(join(root, "unreadable-")), before = codeRequests, units = readdirSync(unitDir).join();
      writeFileSync(join(home, "idp-sessions.json"), "{", { mode: 0o600 });
      const result = await run(["setup", ...target, "--idp", url, "--json"], home).done, { error } = JSON.parse(result.out);
      assert.equal(error.cause?.code, "LOCAL-STATE-ERROR", result.out);
      assert.equal(codeRequests, before, "no device request");
      assert.doesNotMatch(result.err, /approve this machine/i);
      assert.equal(readdirSync(unitDir).join(), units, "no service was installed");
    });
  }
  for (const target of [["--space", "signal-smoke"], []]) {
    await cell(`setup of ${target.length ? "a space" : "an account"} with a client id the service would refuse asks for no approval`, async () => {
      const before = codeRequests;
      const result = await run(["setup", ...target, "--idp", url, "--client-id", "x".repeat(129), "--json"], mkdtempSync(join(root, "client-"))).done;
      assert.equal(JSON.parse(result.out).error.code, "USAGE_INVALID", result.out);
      assert.equal(codeRequests, before, "no device request");
    });
  }
  await cell("setup of a space with a state folder others can read refuses before it asks for an approval", async () => {
    const home = mkdtempSync(join(root, "readable-")), before = codeRequests, stop = new AbortController();
    chmodSync(home, 0o755);
    await assert.rejects(setupHere({ daemonHome: home, space: "signal-smoke", signal: stop.signal, onPrompt: () => stop.abort() }), (error: unknown) => error instanceof EndpointRefusal && error.code === "DIR_WRONG_MODE");
    assert.equal(codeRequests, before, "no device request");
  });
  await cell("setup of a space waits for a service change of another process, then goes on to the sign-in", async () => {
    const before = codeRequests;
    let attempt!: ReturnType<typeof run>;
    await withServiceChange(daemonPathsFor(daemonHome), async () => {
      const repair = acquireLock(join(daemonHome, "service-repair.lock"), { label: "service-restart" });
      try {
        attempt = run(["setup", "--space", "signal-smoke", "--idp", url, "--json"]);
        for (const end = Date.now() + 5000; Date.now() < end && attempt.child.exitCode === null;) await sleep(50);
      } finally { repair.release(); }
    });
    await until(() => codeRequests > before || attempt.child.exitCode !== null, "the sign-in to be asked for", 15_000);
    attempt.child.kill("SIGINT");
    const result = await attempt.done;
    assert.equal(JSON.parse(result.out).error.cause?.code, "CANCELLED", result.out);
  });
  // The app has no resume of the CLI's, so setup finishes a saved service change before it looks for the service.
  await cell("setup of a space finishes an interrupted service change and goes on to the sign-in", async () => {
    const edit = { v: 1, receipt: readReceipt(daemonPathsFor(daemonHome)), previousSource: unitBytes, nextSource: unitBytes.replace("Restart=always", "Restart=always\nEnvironment=PATH=/usr/bin") };
    writeFileSync(sourceEditFile(daemonHome), JSON.stringify(edit), { mode: 0o600 });
    const stop = new AbortController();
    try {
      const refusal = await setupHere({ daemonHome, space: "discovery-smoke", signal: stop.signal, onPrompt: () => stop.abort() });
      assert.equal(refusal.native?.code, "CANCELLED", refusal.message);
      assert.equal(existsSync(sourceEditFile(daemonHome)), false, "the saved change is finished");
    } finally { rmSync(sourceEditFile(daemonHome), { force: true }); }
  });
  // `--no-input` never waits for a person, so it refuses where the command would ask for an approval.
  for (const { name, args, home } of [...commands.map(command => ({ ...command, home: daemonHome })),
    { name: "setup account", args: ["setup", "--idp", url], home: daemonHome }, ...fresh]) {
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
      assert.equal(existsSync(join(home, "idp-sessions.json")), false);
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
