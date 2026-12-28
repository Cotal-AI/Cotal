/**
 * `cotal meshes add | rm` and the record-origin rule they rest on.
 *
 * The registry used to be written only by `cotal up`, which meant (a) a mesh running on another
 * machine could not be registered at all, and (b) the liveness sweep deleted records nothing on
 * this machine could write back — a sleeping laptop silently unregistered a healthy remote mesh.
 * So the load-bearing assertions here are the ones about ORIGIN:
 *
 *  • an `up` record whose broker is dead is KEPT and reported `offline`, same as a `manual` one,
 *    on that sweep and on every later one; a pre-origin record is `up` and is kept the same way.
 *    (REVERSAL of the previous origin split: redness of "sweep prunes a dead mesh this machine
 *    started" / "absent origin = `up`" is expected and intended.)
 *  • `add` verifies against the real broker before recording, and records nothing when that fails,
 *    over TLS too: a host name whose broker requires TLS registers through the handshake, and the
 *    guided form on a terminal names a certificate this machine does not trust as that;
 *  • `--force` is the explicit record-without-verifying / replace escape;
 *  • `add` refuses a space name `space create` refuses, and `rm` still removes one an earlier
 *    release registered;
 *  • `rm` drops records, releases the `current` pointer, and refuses a mesh running here, saying
 *    that on its pidfile root `cotal down` drops the record.
 *
 * Needs `nats-server` on PATH (as the rest of smoke:ci does) for the live-broker probes, and
 * `openssl` for the test certificates.
 *
 * KNOWN LIMIT: the live verification broker is open, so the AUTH admission path is
 * covered only by its refusals (a broker that enforces nothing, a root whose trust does not
 * compose). A positive auth registration against a provisioned mesh belongs with the provisioning
 * smokes (`multi-space`), not here — this file must not be read as proving that path works.
 * Run: pnpm smoke:meshes-registry
 */
import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { connect as netConnect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock } from "node:test";
import { jetstreamManager } from "@nats-io/jetstream";
import { SMOKE_BROKER_TOKEN, freePort, listenOn, onFreePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { clean, cotalPty, screen } from "./_console-pty.js";

// Sandbox the machine-home BEFORE anything reads the registry — homeCotalDir() reads COTAL_HOME per
// call, so the real ~/.cotal is never touched.
const home = mkdtempSync(join(tmpdir(), "cotal-meshes-home-"));
process.env.COTAL_HOME = home;

// The local-process lifecycle descriptors (nats/manager/delivery pidfiles) are registered by the
// CLI composition root, and `rm`'s "is this mesh running here" check reads them — import it first,
// exactly as the real binary does, or the check silently has nothing to look at.
await import("../src/index.js");
const { chatStream, createSpaceAuth, dialerFor, isReachable, registry, spacePrefix } = await import("@cotal-ai/core");
const { acquireMaintenanceLock, authDir, beginMaintenanceCut, clearCurrent, findMesh, findPreparedSpace, getCurrent, isCommandFailure, loadMeshes, loadSpaceAuth, meshesDir, pruneMesh, pruneStaleMeshes, recordMesh, recordPreparedSpace, releaseMaintenanceLock, removeMesh, removePreparedSpace, resolveNativeServiceTarget, saveSpaceAuth, setCurrent, writeMaintenanceResumeDocument } = await import("@cotal-ai/workspace");
const { meshes, meshesComplete } = await import("../src/commands/meshes.js");

let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

async function capture(work: () => Promise<void>): Promise<{ out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = (...a: unknown[]) => void out.push(a.join(" "));
  console.error = (...a: unknown[]) => void err.push(a.join(" "));
  try {
    await work();
  } finally {
    console.log = log;
    console.error = error;
  }
  return { out: out.join("\n"), err: err.join("\n") };
}

/** Run the command, capturing stdout/stderr and turning its `process.exit` into a code. */
async function run(positionals: string[], values: Record<string, string | boolean> = {}): Promise<{ out: string; code: number }> {
  const lines: string[] = [];
  const log = console.log;
  const err = console.error;
  const exit = process.exit;
  let code = 0;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  console.error = (...a: unknown[]) => void lines.push(a.join(" "));
  // The command exits through process.exit on every failure path; a throw unwinds to us the same
  // way the real process would stop, so the assertions below see the exact code the operator gets.
  process.exit = ((c?: number) => {
    code = c ?? 0;
    throw new ExitSignal();
  }) as never;
  try {
    await meshes({ positionals, values, raw: [] });
  } catch (e) {
    // A typed refusal is what the binary prints with exit 2: its message, then its remedy.
    if (isCommandFailure(e)) {
      code = 2;
      lines.push(e.message, e.remedy ?? "");
    } else if (!(e instanceof ExitSignal)) throw e;
  } finally {
    console.log = log;
    console.error = err;
    process.exit = exit;
  }
  return { out: lines.join("\n"), code };
}
class ExitSignal extends Error {}

/** The runner's environment for a child that trusts `ca` from startup (Node reads
 *  NODE_EXTRA_CA_CERTS only then), without session credentials or instrument knobs. */
function trustingChildEnv(ca: string): NodeJS.ProcessEnv {
  // NO SESSION CREDENTIALS AND NO INSTRUMENT KNOBS IN ANY CHILD.
  //
  // Spreading the runner's whole environment handed a child a live managed session's credential and
  // broker URL, and no child here needs any of it: the downgrade fixture inlines its key, cert and
  // redirect target into its source, and a registration child is handed its sandbox home explicitly.
  // Not "reviewed safe" — that would claim inheritance was measured harmless; these children simply
  // have no business holding connection material.
  //
  // The named knobs go too, and NODE_TLS_REJECT_UNAUTHORIZED is the one that matters: an ambient
  // `0` would switch off exactly the certificate verification these children exercise, and a cell
  // would then pass for a reason that has nothing to do with the policy under test.
  // A deny-list rather than a whitelist on purpose — a whitelist breaks the child the first time it
  // legitimately needs a new variable, and the repair for that is always to widen it back to
  // everything.
  const DENIED_KNOBS = /^(NODE_OPTIONS|NODE_TLS_REJECT_UNAUTHORIZED|SSL_CERT_FILE|SSL_CERT_DIR|(HTTP|HTTPS|ALL|NO)_PROXY)$/i;
  const childEnv: NodeJS.ProcessEnv = { NODE_EXTRA_CA_CERTS: ca };
  for (const [k, v] of Object.entries(process.env)) {
    // The `startsWith("COTAL_")` test is written out rather than folded into DENIED_KNOBS because
    // the census matches that exact spelling (its `startsWith("COTAL_")` patterns in
    // `suite-ambient-env.smoke.ts`). Folding it into one
    // regex is a STRICTER filter that the census reads as NO filter at all — measured: the combined
    // form failed the census naming this file. One more way that instrument grades a spelling
    // rather than the property, noted here because the next person to tidy this loop will hit it.
    if (k.startsWith("COTAL_") || DENIED_KNOBS.test(k)) continue;
    childEnv[k] ??= v;
  }
  return childEnv;
}

/**
 * Run the REAL pinned-fetch policy against an `https://` source whose 302 points at plaintext,
 * out of process so the self-signed CA can be trusted at startup (Node reads NODE_EXTRA_CA_CERTS
 * only then). Returns the policy's verdict, or `ok: false` with a reason — never a silent skip.
 */
// A SUITE THAT SPAWNS A CHILD IS NOT COVERED BY ITS OWN SUITE RUN. `pnpm smoke:meshes-registry`
// passed on an env spread that `pnpm smoke:ci` (the sharded aggregate CI reads) refuses — the census
// that catches it is a SEPARATE suite, so a lane running only the suites it owns is green by
// construction while the gate is red. Run `pnpm smoke:ci` before pushing anything that spawns.
//
// BUT A GREEN CENSUS IS NOT EVIDENCE A SPAWN IS CLEAN, and this is the more important half.
// `bin/smoke/suite-ambient-env.smoke.ts` matches the literal text `...process.env` (its `SPREAD`
// pattern) and SKIPS any file that does not contain it. So it covers EXPLICIT spreads only. A spawn that omits
// `env:` entirely inherits the parent environment in full — measured: with no `env:` the child reads
// a COTAL_ value, with an explicit env it does not — and passes the census by construction. The
// census therefore detects a SPELLING where the hazard is a PROPERTY: what the child inherited.
// Reason about the child's actual environment; do not read a passing census as an answer. Teaching
// the census to ask the property question is an upstream repair, tracked separately.
async function httpsDowngradeFixture(
  plaintextTarget: string,
): Promise<{ ok: true; refused: boolean; message: string } | { ok: false; why: string }> {
  const dir = mkdtempSync(join(tmpdir(), "cotal-dgfix-"));
  roots.push(dir);
  const key = join(dir, "k.pem");
  const cert = join(dir, "c.pem");
  const gen = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ], { stdio: "ignore" });
  if (gen.status !== 0 || !existsSync(cert)) return { ok: false, why: "openssl unavailable" };

  const childEnv = trustingChildEnv(cert);
  const serverJs = join(dir, "server.mjs");
  writeFileSync(serverJs, `import { createServer } from "node:https";\nimport { readFileSync } from "node:fs";\nconst s = createServer({ key: readFileSync(${JSON.stringify(key)}), cert: readFileSync(${JSON.stringify(cert)}) }, (_q, res) => { res.statusCode = 302; res.setHeader("location", ${JSON.stringify(`${plaintextTarget}/health`)}); res.end(); });\ns.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: s.address().port })));\n`);
  const server = spawn(process.execPath, [serverJs], { stdio: ["ignore", "pipe", "ignore"], env: childEnv });
  const port = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), 10_000);
    server.stdout.on("data", (b: Buffer) => {
      const m = b.toString().match(/"port":(\d+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  if (!port) { server.kill(); return { ok: false, why: "https fixture did not start" }; }

  // The child calls the SHIPPED policy, not a re-implementation of it.
  const probeJs = join(dir, "probe.mjs");
  const addMod = new URL("../src/commands/meshes-add.ts", import.meta.url).pathname;
  writeFileSync(probeJs, `const { pinnedFetchProbe } = await import(${JSON.stringify(addMod)});\nconsole.log(JSON.stringify(await pinnedFetchProbe(process.argv[2])));\n`);
  const run = spawnSync(process.execPath, ["--import", "tsx", probeJs, `https://127.0.0.1:${port}/health`], {
    encoding: "utf8",
    env: childEnv,
  });
  server.kill();
  const line = (run.stdout || "").trim().split("\n").pop() ?? "";
  try {
    const v = JSON.parse(line) as { refused: boolean; message: string };
    return { ok: true, refused: v.refused, message: v.message };
  } catch {
    return { ok: false, why: `probe produced no verdict (${(run.stderr || "").trim().split("\n").pop() ?? "no stderr"})` };
  }
}

const roots: string[] = [];


/** A project root that looks like a mesh checkout (a `.cotal/`, no trust material). */
function projectRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `cotal-${label}-`));
  mkdirSync(join(root, ".cotal"), { recursive: true });
  roots.push(root);
  return root;
}

// Nothing listens there. Every listener this process opens takes its port through the smoke kit,
// which never hands this one out again.
const DEAD = `nats://127.0.0.1:${await freePort()}`;
const brokerPort = await freePort();
const LIVE = `nats://127.0.0.1:${brokerPort}`;
async function serveSpaces(server: string, spaces: string[], tls?: { caFile: string }): Promise<void> {
  const nc = await dialerFor(server)({ servers: server, ...(tls ? { tls } : {}) });
  try {
    const js = await jetstreamManager(nc);
    for (const space of spaces) await js.streams.add({ name: chatStream(space), subjects: [`${spacePrefix(space)}.chat.>`] });
  } finally {
    await nc.close();
  }
}
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(brokerPort), "-sd", mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN))], { stdio: "ignore" });
teardownOnSignal(broker);
// A second broker that actually ENFORCES something, so the guided flow's auth branches (the
// "this folder holds no credentials" recovery) are reachable at all. Password auth is enough:
// probeEnforcement only asks whether a bare connect is refused.
const authPort = await freePort();
const AUTH_LIVE = `nats://127.0.0.1:${authPort}`;
const authBroker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(authPort), "--user", "u", "--pass", "p", "-sd", mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN))], { stdio: "ignore" });
teardownOnSignal(authBroker);
broker.on("error", () => {
  console.error("needs nats-server on PATH");
  process.exit(1);
});
for (let i = 0; i < 50 && !(await isReachable(LIVE)); i++) await new Promise((r) => setTimeout(r, 100));
// THE AUTH BROKER NEEDS THE SAME WAIT. Without it a startup race lets the user-arm cells see
// "unreachable" where they mean to see "auth-required" — the right outcome for the wrong reason,
// and intermittently, which is the worst kind. A refused bare connect IS reachability here, so
// probe for either answer rather than for success.
{
  const { probeEnforcement } = await import("../src/commands/meshes-add.js");
  for (let i = 0; i < 50; i++) {
    if ((await probeEnforcement(AUTH_LIVE)) === "auth") break;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const cwd = process.cwd();
try {
  assert.ok(await isReachable(LIVE), "the test broker never came up");
  // Asserted, not assumed: the auth broker must be answering AND enforcing before any user-arm
  // cell reads its refusal as evidence.
  {
    const { probeEnforcement } = await import("../src/commands/meshes-add.js");
    const enforces = await probeEnforcement(AUTH_LIVE);
    assert.equal(enforces, "auth", `the auth broker never came up enforcing (probe said "${enforces}")`);
  }
  // A reset after an auth greeting is only an inferred auth-required. It read no refusal, so it does
  // not verify that the broker enforces auth.
  {
    const { createServer } = await import("node:net");
    const srv = createServer((sock) => {
      sock.on("error", () => { /* the probe tears its own sockets down */ });
      sock.write('INFO {"server_id":"reset","version":"2.12.12","proto":1,"max_payload":1048576,"auth_required":true}\r\n');
      sock.once("data", () => sock.resetAndDestroy());
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const { probeEnforcement } = await import("../src/commands/meshes-add.js");
    const enforces = await probeEnforcement(`nats://127.0.0.1:${(srv.address() as { port: number }).port}`);
    await new Promise<void>((r) => srv.close(() => r()));
    check("an auth greeting followed by a reset does not verify enforcement", enforces === "unreachable", enforces);
  }
  const root = projectRoot("remote");

  // ── add: verified registration of a mesh this machine did not start ────────────────────────────
  await serveSpaces(LIVE, ["beta"]);
  const added = await run(["add", "beta"], { server: LIVE, root });
  check("add records a verified mesh", added.code === 0 && findMesh("beta")?.server === LIVE, added.out);
  check("add records it as operator-registered", findMesh("beta")?.origin === "manual", findMesh("beta"));
  check("add infers open mode from a root with no trust material", findMesh("beta")?.mode === "open", findMesh("beta"));
  check("add adopts the default when there is no usable current", getCurrent() === "beta", getCurrent());
  check("add says what it registered", added.out.includes("registered") && added.out.includes(LIVE), added.out);

  const unserved = await run(["add", "nonexistent"], { server: LIVE, root, mode: "open" });
  check("add refuses an open name the live broker does not serve without writing or changing current",
    unserved.code === 1 && unserved.out.includes('serves no space named "nonexistent"; it serves "beta"') &&
      findMesh("nonexistent") === undefined && getCurrent() === "beta", unserved.out);
  const unchecked = await run(["add", "nonexistent"], { server: LIVE, root, mode: "open", force: true });
  check("add --force records an unserved open name as unchecked", unchecked.code === 0 && findMesh("nonexistent")?.unchecked === true, unchecked.out);
  removeMesh("nonexistent");

  // ── add: a failed verification records NOTHING ────────────────────────────────────────────────
  const dead = await run(["add", "ghost"], { server: DEAD, root });
  check("add against a dead address exits non-zero", dead.code === 1, dead);
  check("add against a dead address records nothing", findMesh("ghost") === undefined, loadMeshes());
  check("add says nothing was registered, and how to override", dead.out.includes("nothing was registered") && dead.out.includes("--force"), dead.out);

  const forced = await run(["add", "ghost"], { server: DEAD, root, force: true });
  check("add --force registers a mesh that is currently down", forced.code === 0 && findMesh("ghost")?.origin === "manual", forced.out);
  check("add --force says the record was written without verifying", forced.out.includes("without verifying"), forced.out);
  check("add --force does NOT steal a usable current", getCurrent() === "beta", getCurrent());

  // ── add: guards ───────────────────────────────────────────────────────────────────────────────
  const dup = await run(["add", "beta"], { server: LIVE, root });
  check("add refuses a space that is already registered", dup.code === 1 && dup.out.includes("already registered"), dup.out);
  const savedUnchecked = await run(["add", "beta"], { server: LIVE, root, force: true });
  const beforeVerification = findMesh("beta");
  check("rig: save the live mesh unchecked", savedUnchecked.code === 0 && beforeVerification?.unchecked === true, savedUnchecked.out);
  const differentTls = await run(["add", "beta"], { server: LIVE, root, tls: true });
  check("add does not verify an unchecked record with different TLS intent",
    differentTls.code === 1 && differentTls.out.includes("already registered") && findMesh("beta")?.unchecked === true, differentTls.out);
  const verifiedInPlace = await run(["add", "beta"], { server: `${LIVE}/`, root });
  check("add verifies an unchanged unchecked record in place and keeps its selection and recorded address",
    verifiedInPlace.code === 0 && verifiedInPlace.out.includes('verified "beta"') && findMesh("beta")?.unchecked === undefined &&
      findMesh("beta")?.server === LIVE && findMesh("beta")?.ts === beforeVerification?.ts && getCurrent() === "beta", verifiedInPlace.out);
  const offlineCheck = await run(["add", "ghost"], { server: DEAD, root });
  check("failed verification keeps the record unchecked and preserves the selection",
    offlineCheck.code === 1 && offlineCheck.out.includes("the unchecked registration was kept") && findMesh("ghost")?.unchecked === true && getCurrent() === "beta", offlineCheck.out);
  const replaced = await run(["add", "beta"], { server: DEAD, root, force: true });
  check("add --force replaces an existing record", replaced.code === 0 && findMesh("beta")?.server === DEAD, findMesh("beta"));
  // A registration this machine started is how `cotal down` finds that stack. Replacing it, as
  // `--force` once did, left a running stack that no command could stop, so `meshes add` refuses it
  // the way `space add` does, with or without `--force`.
  const startedHere = { space: "started-here", server: LIVE, root, mode: "open" as const, origin: "up" as const, ts: new Date(0).toISOString() };
  recordMesh(startedHere);
  const overStarted = await run(["add", "started-here"], { server: DEAD, root, force: true });
  check("add --force refuses a space this machine started (exit 2)", overStarted.code === 2 && overStarted.out.includes("a space this machine started, so --force does not replace it"), overStarted.out);
  check("…naming `space show` as the next step", overStarted.out.includes("cotal space show started-here"), overStarted.out);
  check("…and the registration is unchanged", findMesh("started-here")?.server === LIVE && findMesh("started-here")?.origin === "up", findMesh("started-here"));
  const besideStarted = await run(["add", "started-here"], { server: DEAD, root });
  check("add without --force refuses it without offering --force", besideStarted.code === 2 && besideStarted.out.includes("it is a space this machine started") && !besideStarted.out.includes("--force"), besideStarted.out);
  // A service whose root or broker disagrees with the registration is refused, and the refusal says
  // which one disagrees and where to look. It used to name neither and carry no next step.
  const targetRefusal = (work: () => unknown): Error | undefined => {
    try { work(); } catch (e) { return e as Error; }
    return undefined;
  };
  const otherBroker = targetRefusal(() => resolveNativeServiceTarget(root, "started-here", DEAD));
  check("a service broker that disagrees with the registration is refused CONFLICT, naming both addresses",
    isCommandFailure(otherBroker) && otherBroker.code === "CONFLICT" && !otherBroker.message.includes(LIVE) && (otherBroker.remedy ?? "").includes(`"started-here" is registered at ${LIVE}, not ${DEAD}`), otherBroker?.message);
  check("…with a next step", isCommandFailure(otherBroker) && (otherBroker.remedy ?? "").includes("cotal space show started-here"), isCommandFailure(otherBroker) ? otherBroker.remedy : otherBroker);
  const otherRoot = projectRoot("other-service-root");
  const elsewhere = targetRefusal(() => resolveNativeServiceTarget(otherRoot, "started-here"));
  check("a service root that disagrees with the registration is refused, naming both folders",
    isCommandFailure(elsewhere) && elsewhere.code === "CONFLICT" && !elsewhere.message.includes(otherRoot) && (elsewhere.remedy ?? "").includes(`"started-here" is registered for ${root}, not ${otherRoot}`), elsewhere?.message);
  removeMesh("started-here");
  recordPreparedSpace({ space: "prepared-here", root, ts: new Date(0).toISOString() });
  const overPrepared = await run(["add", "prepared-here"], { server: DEAD, root, force: true });
  check("add --force refuses a space prepared on this machine", overPrepared.code === 2 && overPrepared.out.includes("a space prepared on this machine") && findMesh("prepared-here") === undefined, overPrepared.out);
  const rmPrepared = await run(["rm", "prepared-here"]);
  check("rm gives the local-only forget command for a prepared name and keeps the record",
    rmPrepared.code === 1 && rmPrepared.out.includes("`cotal space forget prepared-here`") && !rmPrepared.out.includes("`cotal meshes`") &&
      findPreparedSpace("prepared-here")?.root === root, rmPrepared.out);
  removePreparedSpace("prepared-here");
  const noServer = await run(["add", "nowhere"], { root });
  check("add without --server fails loud", noServer.code === 1 && noServer.out.includes("--server"), noServer.out);
  const authless = await run(["add", "needs-auth"], { server: LIVE, root, mode: "auth" });
  check("add --mode auth without that space's trust material fails loud", authless.code === 1 && authless.out.includes("trust material"), authless.out);
  check("add --mode auth recorded nothing", findMesh("needs-auth") === undefined, loadMeshes());
  // The pins-must-be-supplied rule remains the user arm's first trust gate: enabling remote
  // consumption does not permit a user-auth record whose IdP and exchange pins were guessed.
  const userMode = await run(["add", "hosted"], { server: LIVE, root, mode: "user" });
  check("add --mode user WITHOUT pinned trust is refused (pins must be supplied, not guessed)",
    userMode.code === 1 && userMode.out.includes("--user-auth-file") && userMode.out.includes("--from"), userMode.out);
  const badMode = await run(["add", "hosted"], { server: LIVE, root, mode: "sideways" });
  check("add --mode with a junk value fails loud", badMode.code === 1 && badMode.out.includes("auth, open or user"), badMode.out);
  const badUsage = await run(["add"], { server: LIVE, root });
  check("add without a space name prints usage", badUsage.code === 1 && badUsage.out.includes("usage:"), badUsage.out);
  // A name that starts with - reads as an option, so `use`, `--space` and the stack's own children could not take it.
  const dashed = await run(["add", "-x"], { server: DEAD, root, force: true });
  check("add refuses a space name that starts with -, even with --force, naming the rule, and records nothing",
    dashed.code === 1 && dashed.out.includes('the space name "-x" starts with "-", so it cannot be passed as a flag value') &&
      dashed.out.includes("choose a name that starts with a letter, digit or underscore") && findMesh("-x") === undefined, dashed.out);
  // A name `space create` refuses cannot be registered either. One an earlier release registered is
  // still removed by rm.
  const starred = await run(["add", "a*b"], { server: DEAD, root, force: true });
  check("add refuses a space name space create refuses, even with --force, naming the rule, and records nothing",
    starred.code === 1 && starred.out.includes("a space name is 1 to 64 letters, digits, underscores or hyphens") && findMesh("a*b") === undefined, starred.out);
  recordMesh({ space: "a*b", server: DEAD, root, mode: "open", origin: "manual", ts: new Date().toISOString() });
  const oddRemoved = await run(["rm", "a*b"]);
  check("  rm still removes a registration an earlier release made under such a name", oddRemoved.code === 0 && findMesh("a*b") === undefined, oddRemoved.out);

  // MODE HONESTY. A NATS broker with no auth configured accepts a credential-bearing CONNECT and
  // ignores it, so "the creds were accepted" is not evidence of enforcement. Registering `auth`
  // against an open broker would promise JWT/ACL protection that does not exist.
  //
  // This needs REAL composed trust, not a marker file: with nothing usable on disk the compose
  // guard fires first and the mode probe is never reached — the assertion would then pass with the
  // whole mode-verification branch deleted, which is the circular-test trap this file is meant to
  // avoid. So mint an actual space auth and save it the way `cotal up` does.
  const trustRoot = projectRoot("trust");
  saveSpaceAuth(authDir(trustRoot), await createSpaceAuth("openbroker"));
  const fakeAuth = await run(["add", "openbroker"], { server: LIVE, root: trustRoot, mode: "auth" });
  check("add --mode auth is refused against a broker that enforces nothing",
    fakeAuth.code === 1 && findMesh("openbroker") === undefined, fakeAuth.out);
  check("…for the RIGHT reason: the broker accepts unauthenticated connections",
    fakeAuth.out.includes("accepts unauthenticated connections"), fakeAuth.out);
  check("…and the trust it was given really does compose (so the probe was reached)",
    loadSpaceAuth(authDir(trustRoot), "openbroker") !== undefined);
  // The compose guard is its own case: an account record with no usable trust behind it.
  const accountOnly = projectRoot("account-only");
  saveSpaceAuth(authDir(accountOnly), await createSpaceAuth("halfspace"));
  rmSync(join(authDir(accountOnly), "broker.json"), { force: true }); // account survives, trust cannot compose
  const halfTrust = await run(["add", "halfspace"], { server: LIVE, root: accountOnly, mode: "auth" });
  check("add --mode auth is refused when the root's trust does not compose",
    halfTrust.code === 1 && findMesh("halfspace") === undefined, halfTrust.out);
  check("…naming the missing half rather than a connection problem",
    halfTrust.out.includes("does not compose") || halfTrust.out.includes("trust material"), halfTrust.out);

  // CREDENTIALS IN THE URL. The record is written to disk and echoed back by add + list, so an
  // inline password would be copied into both. Refuse it without repeating the secret.
  const creddy = await run(["add", "leaky"], { server: "nats://alice:swordfish@127.0.0.1:1", root });
  check("add refuses a --server with embedded credentials", creddy.code === 1 && findMesh("leaky") === undefined, creddy.out);
  check("…and does not echo the password back", !creddy.out.includes("swordfish"), creddy.out);
  // One sentence and next step for every broker-URL credential refusal, a value with no scheme included.
  check("…in the words and next step every broker-URL credential refusal uses",
    creddy.out.includes("--server must not embed credentials") && creddy.out.includes("name the broker URL without user:password@ and retry") && !creddy.out.includes("--creds"), creddy.out);
  const schemeless = await run(["add", "leaky"], { server: "alice:swordfish@127.0.0.1:1", root });
  check("a --server with no scheme and a user name is refused the same way, with no part of it echoed",
    schemeless.code === 1 && schemeless.out.includes("--server must not embed credentials") && !schemeless.out.includes("alice") && !schemeless.out.includes("swordfish") && findMesh("leaky") === undefined, schemeless.out);
  for (const [label, url] of [["a non-broker scheme", "http://127.0.0.1:4222"], ["junk", "not-a-url"]] as const) {
    const bad = await run(["add", "badurl"], { server: url, root });
    check(`add refuses ${label} in --server`, bad.code === 1 && findMesh("badurl") === undefined, bad.out);
  }

  // ── add: TLS intent — typed, sourced, ENFORCED ──────────────────────────────────────────────
  // A tls:// scheme is cosmetic at the client (nats.js connects plaintext to tls://host with
  // empty options), so the record converts that typed intent into enforcement: the scheme sets
  // tlsRequired=true, the candidate target carries it, and preflight then REQUIRES the handshake
  // rather than tolerating plaintext.
  const tlsTyped = await run(["add", "tls-typed"], { server: LIVE.replace("nats://", "tls://"), root });
  check("add tls:// against a plaintext broker is REFUSED — typed intent is enforced, not cosmetic",
    tlsTyped.code === 1 && findMesh("tls-typed") === undefined, tlsTyped.out);
  const tlsForced = await run(["add", "tls-typed"], { server: LIVE.replace("nats://", "tls://"), root, force: true });
  check("add tls:// --force records the TLS requirement on the entry",
    tlsForced.code === 0 && findMesh("tls-typed")?.tlsRequired === true, findMesh("tls-typed"));
  removeMesh("tls-typed");
  const tlsFlagged = await run(["add", "tls-flagged"], { server: DEAD, root, tls: true, force: true });
  check("add --tls records the TLS requirement without the scheme",
    tlsFlagged.code === 0 && findMesh("tls-flagged")?.tlsRequired === true, findMesh("tls-flagged"));
  removeMesh("tls-flagged");
  check("a plain nats:// registration records no TLS requirement",
    findMesh("ghost")?.tlsRequired === undefined, findMesh("ghost"));
  // The dial policy reads the SAME source: a hostname is registrable IFF the dial will require TLS.
  const hostNoTls = await run(["add", "hosty"], { server: "nats://broker.example.com:4222", root, force: true });
  check("add a hostname without TLS intent stays refused (--force does not waive the dial policy)",
    hostNoTls.code === 1 && findMesh("hosty") === undefined, hostNoTls.out);
  const hostTls = await run(["add", "hosty"], { server: "tls://broker.example.com:4222", root, force: true });
  check("add a hostname WITH tls:// is permitted and recorded with the requirement",
    hostTls.code === 0 && findMesh("hosty")?.tlsRequired === true, findMesh("hosty"));
  removeMesh("hosty");
  const cafeTls = await run(["add", "cafe"], { server: "tls://192.168.1.10:4222", root, tls: true, force: true });
  check("RFC1918 stays refused even with TLS intent (a cafe LAN is private too)",
    cafeTls.code === 1 && findMesh("cafe") === undefined, cafeTls.out);

  // The production shape, verified rather than forced: a broker that requires TLS, whose certificate
  // names only a host name, registered by that name through the probe and the trust check. The CLI
  // runs in a child that trusts the test CA from startup.
  {
    const pki = mkdtempSync(join(tmpdir(), "cotal-tlshost-"));
    roots.push(pki);
    const openssl = (...args: string[]) => assert.equal(spawnSync("openssl", args, { stdio: "ignore" }).status, 0, `openssl ${args.join(" ")}`);
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(pki, "ca.key"), "-out", join(pki, "ca.pem"), "-days", "1", "-subj", "/CN=meshes-registry test CA");
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-keyout", join(pki, "leaf.key"), "-out", join(pki, "leaf.csr"), "-subj", "/CN=localhost");
    writeFileSync(join(pki, "leaf.ext"), "subjectAltName=DNS:localhost\n");
    openssl("x509", "-req", "-in", join(pki, "leaf.csr"), "-CA", join(pki, "ca.pem"), "-CAkey", join(pki, "ca.key"), "-CAcreateserial", "-out", join(pki, "leaf.pem"), "-days", "1", "-extfile", join(pki, "leaf.ext"));
    const tlsPort = await freePort();
    const tlsBroker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(tlsPort), "--tls", "--tlscert", join(pki, "leaf.pem"), "--tlskey", join(pki, "leaf.key"), "-sd", mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN))], { stdio: "ignore" });
    teardownOnSignal(tlsBroker);
    try {
      const accepts = () => new Promise<boolean>((done) => { const s = netConnect(tlsPort, "127.0.0.1", () => { s.destroy(); done(true); }); s.on("error", () => done(false)); });
      for (let i = 0; i < 50 && !(await accepts()); i++) await new Promise((r) => setTimeout(r, 100));
      await serveSpaces(`nats://localhost:${tlsPort}`, ["tls-host-live", "tls-guided-live"], { caFile: join(pki, "ca.pem") });
      const bin = new URL("../../../bin/cotal.ts", import.meta.url).pathname;
      const env = { ...trustingChildEnv(join(pki, "ca.pem")), COTAL_HOME: home, COTAL_NO_PROMPT: "1", COTAL_SKIP_CONNECTOR_SEED: "1" };
      const add = (server: string, flags: string[], extra: NodeJS.ProcessEnv = {}) =>
        spawnSync(process.execPath, ["--import", "tsx", bin, "meshes", "add", "tls-host-live", "--server", server, "--root", root, ...flags], { encoding: "utf8", env: { ...env, ...extra }, timeout: 60_000 });
      // The trust check runs: without the CA the handshake fails and nothing is recorded.
      const untrusted = add(`tls://localhost:${tlsPort}`, [], { NODE_EXTRA_CA_CERTS: "" });
      check("add tls://<host name> without the issuing CA is refused at the handshake",
        untrusted.status === 1 && untrusted.stderr.includes("could not complete the handshake") && findMesh("tls-host-live") === undefined, untrusted.stdout + untrusted.stderr);
      const byScheme = add(`tls://localhost:${tlsPort}`, []);
      check("add tls://<host name> registers a TLS broker through the probe, recording the requirement",
        byScheme.status === 0 && findMesh("tls-host-live")?.tlsRequired === true, { out: byScheme.stdout + byScheme.stderr, entry: findMesh("tls-host-live") });
      removeMesh("tls-host-live");
      const byFlag = add(`nats://localhost:${tlsPort}`, ["--tls"]);
      check("add nats://<host name> --tls registers the same broker the same way",
        byFlag.status === 0 && findMesh("tls-host-live")?.tlsRequired === true, { out: byFlag.stdout + byFlag.stderr, entry: findMesh("tls-host-live") });
      removeMesh("tls-host-live");

      // The guided form on an 80-column terminal. Without the CA the broker still answers, so the
      // guided form gives the flag form's handshake failure and its NODE_EXTRA_CA_CERTS step, with
      // Cancel first, instead of the choices for an address where no broker answered. With the CA it
      // registers. Each run answers its prompts in order and keeps the screen as each was asked.
      const guided = async (args: string[], ca: string, answers: [prompt: string, keys: string][]) => {
        const ptyEnv: Record<string, string> = { TERM: "xterm-256color" };
        for (const [k, v] of Object.entries({ ...env, NODE_EXTRA_CA_CERTS: ca })) if (v !== undefined && k !== "COTAL_NO_PROMPT") ptyEnv[k] = v;
        const pty = cotalPty(["meshes", "add", ...args, "--root", root], { cwd: root, env: ptyEnv, cols: 80, rows: 60 });
        let raw = "";
        let exitCode: number | undefined;
        pty.onData((d) => { raw += d; });
        pty.onExit((e) => { exitCode = e.exitCode; });
        const until = async (done: () => boolean) => {
          for (const t0 = Date.now(); !done() && exitCode === undefined && Date.now() - t0 < 30_000;) await new Promise((r) => setTimeout(r, 50));
          return done();
        };
        const asked: string[] = [];
        let from = 0;
        for (const [prompt, keys] of answers) {
          if (!(await until(() => clean(raw).includes(prompt, from)))) break;
          from = clean(raw).indexOf(prompt, from) + prompt.length;
          asked.push(await screen(raw, 80, 60));
          pty.write(keys);
        }
        if (!(await until(() => exitCode !== undefined))) pty.kill();
        return { exitCode, asked, raw };
      };
      const fits = (shown: string) => shown.split("\n").every((line) => [...line].length <= 80);
      const untrustedGuided = await guided(["--server", `nats://localhost:${tlsPort}`, "--tls", "--no-color"], "", [["Register it anyway", "\r"]]);
      // A wrapped line continues under clack's bar, so the text is read with those breaks joined.
      const trustAsk = (untrustedGuided.asked[0] ?? "").replace(/\n│ {2}/g, " ");
      check("guided add of a TLS broker whose CA is not trusted gives the handshake failure and NODE_EXTRA_CA_CERTS, fitting 80 columns",
        trustAsk.includes("could not complete the handshake") && trustAsk.includes("`NODE_EXTRA_CA_CERTS`") && trustAsk.includes("This machine does not trust that broker's certificate.") &&
          !trustAsk.includes("did not answer") && !trustAsk.includes("No broker answered there") && fits(untrustedGuided.asked[0] ?? ""),
        untrustedGuided.asked[0]);
      check("…offers Cancel first, which Enter takes, recording nothing", /● Cancel/.test(trustAsk) && untrustedGuided.exitCode === 0 && !loadMeshes().some((m) => m.server.endsWith(`:${tlsPort}`)),
        { exitCode: untrustedGuided.exitCode, trustAsk });
      check("…with no ANSI color under --no-color", !/\x1b\[[0-9;]*m/.test(untrustedGuided.raw), JSON.stringify(untrustedGuided.raw.slice(0, 300)));
      const trustedGuided = await guided(["tls-guided-live"], join(pki, "ca.pem"), [["Broker URL of the mesh", `tls://localhost:${tlsPort}\r`], ["Register this mesh?", "\r"]]);
      check("guided add of the same broker with its CA trusted registers it with the TLS requirement",
        trustedGuided.exitCode === 0 && trustedGuided.asked.length === 2 && findMesh("tls-guided-live")?.tlsRequired === true && fits(trustedGuided.asked[1] ?? ""),
        { asked: trustedGuided.asked.at(-1), entry: findMesh("tls-guided-live") });
      removeMesh("tls-guided-live");
    } finally {
      tlsBroker.kill("SIGKILL");
    }
  }

  // ── add: --mode user with SUPPLIED pinned trust ────────────────────────────────────────────────────
  // The old refusal's reasoning — IdP pins must be established, not guessed — is satisfied by
  // SUPPLYING them: a bundle carries the pins, the exchange must answer /health + /jwks with the
  // pinned issuer, and the credless broker probe reporting auth-required is the PASS.
  const { statSync: statSentinel } = await import("node:fs");
  const { createServer: createHttpServer } = await import("node:http");
  const ISSUER = "https://idp.example.test/";
  // The probe pins the exchange's OWN issuer, derived from the bundle's space — NOT the IdP's
  // (the daemon's /health answers `urn:cotal:auth:<space>`). Derive it with the same function
  // registration uses, so this fixture can never drift from the pin again.
  const { userExchangeIssuer } = await import("../src/commands/meshes-add.js");
  const EXCHANGE_ISSUER = userExchangeIssuer("hosted");
  // A stand-in exchange: answers /health with its own issuer and /jwks with a key set.
  let policyRefreshHits = 0;
  let policyRefreshFails = false;
  let delayRefresh = false;
  const rollingReads: string[] = [];
  const exchange = createHttpServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.startsWith("/rolling/")) {
      rollingReads.push(req.url);
      if (req.url === "/rolling/jwks") return void res.end(JSON.stringify({ keys: [{ kty: "OKP" }] }));
      setTimeout(() => res.end(JSON.stringify({ ok: true, issuer: EXCHANGE_ISSUER })), 5_500);
      return;
    }
    if (req.url === "/health") return void res.end(JSON.stringify({ ok: true, issuer: EXCHANGE_ISSUER }));
    if (req.url === "/jwks") return void res.end(JSON.stringify({ keys: [{ kty: "OKP" }] }));
    if (req.url === "/.well-known/cotal-mesh") {
      policyRefreshHits++;
      if (delayRefresh) {
        setTimeout(() => res.end(JSON.stringify(bundleFor())), 5_500);
        return;
      }
      if (policyRefreshFails) { res.statusCode = 503; return void res.end("unavailable"); }
      return void res.end(JSON.stringify(bundleFor()));
    }
    res.statusCode = 404;
    res.end("{}");
  });
  const exchangeUrl = `http://127.0.0.1:${await onFreePort((port) => listenOn(exchange, port))}`;
  // VALID JWKS ON PURPOSE. With an empty key set this fixture refuses for TWO reasons at once, and
  // the issuer cell then passes even with the issuer comparison deleted — it was pinning the empty
  // JWKS, not the foreign issuer. A non-empty key set makes the foreign issuer the ONLY thing
  // wrong, so the cell can only pass if the issuer really is compared.
  const wrongExchange = createHttpServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/health") return void res.end(JSON.stringify({ ok: true, issuer: "https://someone-else.test/" }));
    if (req.url === "/jwks") return void res.end(JSON.stringify({ keys: [{ kid: "k1", kty: "RSA" }] }));
    res.statusCode = 404;
    res.end("{}");
  });
  const wrongExchangeUrl = `http://127.0.0.1:${await onFreePort((port) => listenOn(wrongExchange, port))}`;
  const SENTINEL_BLOB = "-----BEGIN NATS USER JWT-----\nsentinel-secret-material-o7\n------END NATS USER JWT------";
  const bundleFor = (over: Record<string, unknown> = {}) => ({
    space: "hosted",
    server: AUTH_LIVE, // the broker that actually refuses a bare connect — the user-arm PASS
    tlsRequired: false, // loopback in this smoke; a real remote bundle says true
    userAuth: { provider: "cotal", idp: { url: ISSUER, issuer: ISSUER, audience: "cotal-mesh" }, endpoints: { url: exchangeUrl } },
    policy: { events: "required" },
    sentinelCreds: SENTINEL_BLOB,
    ...over,
  });
  const bundlePath = join(root, "bundle.json");
  writeFileSync(bundlePath, JSON.stringify(bundleFor()));
  const hostedRoot = projectRoot("hosted");
  const dashedPath = join(root, "dashed-bundle.json");
  writeFileSync(dashedPath, JSON.stringify(bundleFor({ space: "-hosted" })));
  const dashedUser = await run(["add"], { mode: "user", "user-auth-file": dashedPath, root: hostedRoot });
  check("a user-auth bundle for a space whose name starts with - is refused, and records nothing",
    dashedUser.code === 1 && dashedUser.out.includes("cannot be passed as a flag value") && findMesh("-hosted") === undefined, dashedUser.out);
  const creddyPath = join(root, "creddy-bundle.json");
  writeFileSync(creddyPath, JSON.stringify(bundleFor({ server: "nats://alice:swordfish@127.0.0.1:1" })));
  const creddyUser = await run(["add"], { mode: "user", "user-auth-file": creddyPath, root: hostedRoot });
  check("a bundle whose server carries credentials is refused in the shared words and next step, naming the bundle's server",
    creddyUser.code === 1 && creddyUser.out.includes("the bundle's server must not embed credentials") && creddyUser.out.includes("name the broker URL without user:password@") && !creddyUser.out.includes("swordfish") && findMesh("hosted") === undefined, creddyUser.out);

  // ── REMOTE CONSUMER IS LIVE ───────────────────────────────────────────────────────────────────
  // The remote bearer client consumes the pinned exchange and sentinel carried by this entry, so
  // registration is now enabled with NO development hatch. Keep these as the inverse of the old
  // fail-closed cells: the same real registration must succeed, record, and tell the operator so.
  const userAdd = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
  check("remote user-auth registration succeeds without a development hatch",
    userAdd.code === 0, userAdd.out);
  check("…the success names the registered remote user-auth mesh",
    userAdd.out.includes("registered") && userAdd.out.includes("hosted"), userAdd.out);
  check("…and it records the user-mode entry",
    findMesh("hosted")?.mode === "user", loadMeshes());
  check("…without any obsolete sequencing refusal",
    !userAdd.out.includes("not yet supported") && !userAdd.out.includes("remote-exchange clients"), userAdd.out);
  // `--from` still owns its independent HTTPS + consent gates. Prove it now reaches those gates,
  // rather than the deleted sequencing fence, while a plain-http discovery address remains inert.
  let discoHits = 0;
  const countingDisco = createHttpServer((_req, res) => { discoHits++; res.statusCode = 404; res.end("{}"); });
  const discoUrl = `http://127.0.0.1:${await onFreePort((port) => listenOn(countingDisco, port))}`;
  removeMesh("hosted");
  const fromHttpGate = await run(["add", "hosted"], { mode: "user", from: `${discoUrl}/.well-known/cotal-mesh`, root: hostedRoot });
  check("--from reaches its HTTPS trust gate, not an obsolete consumer fence",
    fromHttpGate.code === 1 && fromHttpGate.out.includes("must be an https:// URL") && discoHits === 0
      && findMesh("hosted") === undefined, { out: fromHttpGate.out, discoHits });
  countingDisco.close();

  const userAddAgain = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
  check("the pinned bundle remains registrable after the independent --from refusal",
    userAddAgain.code === 0 && findMesh("hosted")?.mode === "user", userAddAgain.out);
  check("add --mode user with a pinned bundle records a remote entry",
    userAddAgain.code === 0 && findMesh("hosted")?.mode === "user", userAddAgain.out);
  const hostedEntry = findMesh("hosted");
  check("…marked remote, with the pinned exchange as a stated trust position",
    hostedEntry?.userAuth?.remote === true && hostedEntry?.userAuth?.endpoints?.url === exchangeUrl, hostedEntry);
  check("…and preserves the required-events registration policy",
    hostedEntry?.policy?.events === "required", hostedEntry);
  check("…and the record carries the sentinel PATH, never the blob",
    typeof hostedEntry?.userAuth?.sentinelCredsPath === "string" &&
      !JSON.stringify(hostedEntry).includes("sentinel-secret-material"), hostedEntry);
  const sentinelStat = statSentinel(hostedEntry!.userAuth!.sentinelCredsPath!);
  check("the sentinel lands 0600", (sentinelStat.mode & 0o777) === 0o600, sentinelStat.mode.toString(8));
  // ASSERT THE VALUE, not merely that a 0600 file exists. Presence+mode alone is satisfied by any
  // nonempty decoy, so this cell passed without the bundle's actual creds ever being written — the
  // same false-green shape as an issuer check that only asks whether a string is nonempty.
  check("…carrying the bundle's ACTUAL sentinel creds, byte for byte",
    readFileSync(hostedEntry!.userAuth!.sentinelCredsPath!, "utf8") === SENTINEL_BLOB,
    { path: hostedEntry!.userAuth!.sentinelCredsPath });
  // Round-trip: the recorded entry resolves to a usable user-mode target.
  const { targetFromEntry } = await import("@cotal-ai/workspace");
  const hostedTarget = targetFromEntry(hostedEntry!, hostedEntry!.server, "registry");
  check("the remote entry round-trips through targetFromEntry",
    hostedTarget.mode === "user" && hostedTarget.userAuth?.remote === true && hostedTarget.server.startsWith("nats://127.0.0.1"), hostedTarget);
  recordMesh({ ...hostedEntry!, policy: undefined, ts: new Date(0).toISOString() });
  // The refresh runs where a launch, a join, or a manager start consumes the policy, never as a
  // dispatcher pre-step: `status` and `meshes` stay read-only, and a launch site calls it after its
  // own local refusals. The shipped function takes the resolved target.
  const { refreshRegistrationPolicy } = await import("@cotal-ai/workspace");
  const refreshHosted = () => refreshRegistrationPolicy({ space: "hosted" });
  await refreshHosted();
  const refreshedManual = findMesh("hosted");
  check("trusted refresh adds policy to a pre-existing manual registration without replacing it",
    policyRefreshHits === 1 && refreshedManual?.origin === "manual" && refreshedManual.root === hostedEntry?.root && refreshedManual.policy?.events === "required", { policyRefreshHits, refreshedManual });
  await refreshHosted();
  check("the trusted manual policy refresh warm path makes zero requests", policyRefreshHits === 1, policyRefreshHits);
  const hostedList = await run([]);
  check("`cotal meshes` stays registry-local for a manual required-policy entry",
    policyRefreshHits === 1, policyRefreshHits);
  check("`cotal meshes` output shows the required-events policy without exposing the sentinel",
    hostedList.out.includes("events: required") && !hostedList.out.includes("sentinel-secret-material"), hostedList.out.slice(0, 300));
  policyRefreshFails = true;
  recordMesh({ ...refreshedManual!, policy: undefined, policyCheckedAt: new Date(0).toISOString() });
  let expiredRefreshError = "";
  try {
    await refreshHosted();
  } catch (error) {
    expiredRefreshError = (error as Error).message;
  } finally {
    policyRefreshFails = false;
  }
  check("an expired manual policy refresh failure names the pinned exchange and refuses",
    expiredRefreshError.includes(exchangeUrl) && expiredRefreshError.includes("HTTP 503") && findMesh("hosted")?.policy === undefined,
    { expiredRefreshError, entry: findMesh("hosted") });
  // A read-only command never pays for the refresh: `meshes` lists the expired entry with the
  // exchange still refusing, and makes no request doing so.
  policyRefreshFails = true;
  const hitsBeforeList = policyRefreshHits;
  const expiredList = await run([]);
  policyRefreshFails = false;
  check("`cotal meshes` lists a pre-policy manual entry without refreshing it, even when its exchange refuses",
    expiredList.code === 0 && expiredList.out.includes("hosted") && policyRefreshHits === hitsBeforeList,
    { code: expiredList.code, hits: policyRefreshHits - hitsBeforeList });

  // Hold all four reads past the ordinary five-second budget. Only registration waits.
  const { verifyUserExchange, assertPinnedFetchUrl, pinnedFetch } = await import("../src/commands/meshes-add.js");
  const refreshBefore = policyRefreshHits;
  delayRefresh = true;
  const [registered, spawnCheck, timedOut, refreshTimedOut] = await Promise.all([
    verifyUserExchange(`${exchangeUrl}/rolling`, EXCHANGE_ISSUER, "registration"),
    verifyUserExchange(`${exchangeUrl}/rolling/spawn`, EXCHANGE_ISSUER, "spawn-enrollment"),
    pinnedFetch(`${exchangeUrl}/rolling/ordinary`, "ordinary read").then(() => false, (e) => e.name === "TimeoutError"),
    refreshHosted().then(() => false, (e) => e.name === "TimeoutError"),
  ]);
  delayRefresh = false;
  check("registration waits through a restart without retrying health or skipping the key set", registered.ok &&
    rollingReads.sort().join(",") === "/rolling/health,/rolling/jwks,/rolling/ordinary,/rolling/spawn/health", rollingReads);
  check("the ordinary pinned read still times out", timedOut);
  check("spawn enrollment keeps the short exchange deadline", !spawnCheck.ok && spawnCheck.code === "TARGET_UNAVAILABLE");
  check("an expired policy refresh times out once and does not record a policy", refreshTimedOut &&
    policyRefreshHits === refreshBefore + 1 && findMesh("hosted")?.policy === undefined);
  removeMesh("hosted");
  // A bundle missing ANY pin refuses — each of the trust fields, not just one.
  for (const strip of ["idp-url", "issuer", "audience", "endpoints", "sentinel"] as const) {
    const broke = bundleFor();
    if (strip === "idp-url") (broke.userAuth.idp as { url?: string }).url = undefined as never;
    if (strip === "issuer") (broke.userAuth.idp as { issuer?: string }).issuer = undefined as never;
    if (strip === "audience") (broke.userAuth.idp as { audience?: string }).audience = undefined as never;
    if (strip === "endpoints") (broke.userAuth as { endpoints?: unknown }).endpoints = undefined;
    if (strip === "sentinel") (broke as { sentinelCreds?: string }).sentinelCreds = undefined;
    writeFileSync(bundlePath, JSON.stringify(broke));
    const refusedPin = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
    check(`a bundle missing ${strip} refuses`, refusedPin.code === 1 && findMesh("hosted") === undefined, refusedPin.out);
  }
  // The exchange must answer with the PINNED issuer — a different issuer is a different authority.
  writeFileSync(bundlePath, JSON.stringify(bundleFor({ userAuth: { provider: "cotal", idp: { url: ISSUER, issuer: ISSUER, audience: "cotal-mesh" }, endpoints: { url: wrongExchangeUrl } } })));
  const wrongIss = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
  check("an exchange answering with a foreign issuer refuses", wrongIss.code === 1 && findMesh("hosted") === undefined, wrongIss.out);
  // The user arm's enforcement check: an OPEN broker cannot be a user-auth mesh.
  writeFileSync(bundlePath, JSON.stringify(bundleFor({ server: LIVE })));
  const openUser = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
  // ASSERT THE REASON, NOT JUST THE REFUSAL. Exit 1 + no record is also what a DEAD SOCKET
  // produces, so this cell passed when pointed at an unreachable address — "it refused" is not
  // "it refused because the broker accepts unauthenticated connections". Match the open-broker
  // sentence, and prove the dead-socket path is a DIFFERENT sentence (below).
  check("add --mode user against an OPEN broker refuses (auth-required is the pass)",
    openUser.code === 1 && findMesh("hosted") === undefined
      && /accepts unauthenticated connections/.test(openUser.out), openUser.out);
  // The discriminating control: an UNREACHABLE broker must refuse with its own reason, never with
  // the open-broker one. Without this, the cell above cannot tell the two apart.
  writeFileSync(bundlePath, JSON.stringify(bundleFor({ server: DEAD })));
  const deadUser = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
  check("…and an UNREACHABLE broker refuses for a different, named reason",
    deadUser.code === 1 && findMesh("hosted") === undefined
      && /no broker answered/.test(deadUser.out)
      && !/accepts unauthenticated connections/.test(deadUser.out), deadUser.out);
  // The dial-policy fence is NOT waived for user mode: a hostname without TLS intent stays refused.
  writeFileSync(bundlePath, JSON.stringify(bundleFor({ server: "nats://hosted.example.com:4222" })));
  const userHostNoTls = await run(["add", "hosted"], { mode: "user", "user-auth-file": bundlePath, root: hostedRoot });
  check("user-mode registration still goes THROUGH the dial-policy fence",
    userHostNoTls.code === 1 && findMesh("hosted") === undefined, userHostNoTls.out);
  // --from is HTTPS-only: handing the pins to a plaintext fetch would let the network choose them.
  const fromHttp = await run(["add", "hosted"], { mode: "user", from: `${exchangeUrl}/.well-known/cotal-mesh`, root: hostedRoot });
  check("--from refuses a plain-http discovery URL", fromHttp.code === 1 && findMesh("hosted") === undefined, fromHttp.out);

  // ── NO DOWNGRADE, NO REDIRECT, NO PRE-CONSENT I/O ──────────────────────────────────────
  // `fetch` follows redirects by default and will follow https→http, so a 302 from anyone on the
  // path turns a pinned encrypted fetch into a plaintext one — and the document IS the trust.
  // Verified against the real defect: before the fix, the exchange probe accepted a plain-http
  // base and a 302 was followed silently.
  let exchangeHits = 0;
  const downgrade = createHttpServer((req, res) => {
    exchangeHits++;
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ok: true, issuer: ISSUER }));
    if (req.url?.endsWith("/jwks")) return void res.end(JSON.stringify({ keys: [{ kid: "k" }] }));
    res.statusCode = 404; res.end("{}");
  });
  const downgradeUrl = `http://127.0.0.1:${await onFreePort((port) => listenOn(downgrade, port))}`;
  const redirector = createHttpServer((_req, res) => {
    res.statusCode = 302;
    res.setHeader("location", `${downgradeUrl}/health`);
    res.end();
  });
  const redirectorUrl = `http://127.0.0.1:${await onFreePort((port) => listenOn(redirector, port))}`;

  // A non-loopback plain-http exchange base is refused outright: the pin cannot ride plaintext.
  check("a plain-http (non-loopback) exchange base is refused by the pinned-fetch policy",
    assertPinnedFetchUrl(new URL("http://exchange.example.com"), "x") !== undefined,
    assertPinnedFetchUrl(new URL("http://exchange.example.com"), "x"));
  check("…and a file:// exchange base is refused too",
    assertPinnedFetchUrl(new URL("file:///etc/passwd"), "x") !== undefined);
  check("…while https is accepted", assertPinnedFetchUrl(new URL("https://exchange.example.com"), "x") === undefined);

  // THE LOOPBACK EXCEPTION IS AN ADDRESS DECISION, NOT A STRING ONE. It was written `/^127\./`,
  // which is a prefix match on a NAME: `127.evil.com`, `127.0.0.1.nip.io` and `127.com` are all
  // registrable by anyone and were all granted the plain-http exception (the probe really did
  // fetch public `127.com` over http). The same string test also MISSED genuine loopback
  // spellings. The host is now parsed and canonicalized instead, so both directions are pinned.
  for (const name of ["http://127.evil.com", "http://127.0.0.1.nip.io", "http://127.com", "http://127x.example.com", "http://localhost"]) {
    check(`a NAME gets no loopback exception: ${name}`,
      assertPinnedFetchUrl(new URL(name), "x") !== undefined, name);
  }
  // …and the exception still works for real loopback literals, in every spelling the canonicalizer
  // knows — without these the fix could "pass" by deleting the exception the suites depend on.
  for (const lit of ["http://127.0.0.1:8080", "http://127.9.9.9", "http://[::1]:9", "http://0177.0.0.1", "http://2130706433", "http://[::ffff:127.0.0.1]"]) {
    check(`a real loopback literal keeps the exception: ${lit}`,
      assertPinnedFetchUrl(new URL(lit), "x") === undefined, lit);
  }
  // A 302 is REFUSED, not followed — asserted against a live redirector.
  exchangeHits = 0;
  const redirected = await verifyUserExchange(redirectorUrl, ISSUER, "registration");
  check("the exchange probe refuses a 302 instead of following it",
    !redirected.ok && /redirect/i.test(redirected.ok ? "" : redirected.message), redirected);
  check("…and the redirect target is never contacted", exchangeHits === 0, { exchangeHits });

  // THE ACTUAL ATTACK: an HTTPS→HTTP DOWNGRADE, exercised from a REAL https SOURCE.
  //
  // An in-process fixture cannot do this. A self-signed TLS server fails certificate verification
  // before the redirect is reached, so the cell greens on the wrong reason; NODE_EXTRA_CA_CERTS is
  // read only at process start, so setting it here does nothing; and rejectUnauthorized:false would
  // delete the very verification whose failure was masking the result. An http→http redirector is
  // no substitute either: it proves "a 302 is refused", not that an https SOURCE cannot be walked
  // down to plaintext, so a rule that followed https redirects while refusing http ones passes it.
  //
  // So run the real code path in a CHILD spawned with the CA trusted at startup, which does trust
  // it (measured: with the CA the child sees the 302; without it, DEPTH_ZERO_SELF_SIGNED_CERT).
  const dg = await httpsDowngradeFixture(downgradeUrl);
  if (dg.ok) {
    check("an HTTPS-source downgrade to plaintext is refused, naming the redirect",
      dg.refused && /redirect/i.test(dg.message) && dg.message.includes(downgradeUrl), dg);
    check("…and the plaintext downgrade target is never contacted", exchangeHits === 0, { exchangeHits });
  } else {
    check(`an HTTPS-source downgrade to plaintext is refused (NOT RUN: ${dg.why})`, false);
  }
  redirector.close();
  downgrade.close();

  // `--from` must not touch the network before the operator consents to the address. On a pipe
  // there is no way to consent, so it must refuse WITHOUT reaching out.
  //
  // This counts TCP CONNECTIONS, not HTTP requests, against an `https://` URL. Both matter:
  // an `http://` URL is rejected by the scheme rule before any fetch, so it would pass this cell
  // no matter where the consent gate sat (it did — the first version of this assertion survived
  // the ordering mutation); and TLS never completes against a bare socket, so the request never
  // becomes an HTTP hit even though the process did dial out. A connection here is the network
  // I/O the gate exists to prevent.
  let fromConnects = 0;
  const fromSocket = createServer((s) => { fromConnects++; s.destroy(); });
  const fromPort = await onFreePort((port) => listenOn(fromSocket, port));
  const fromNoTty = await run(["add", "hosted"], { mode: "user", from: `https://127.0.0.1:${fromPort}/.well-known/cotal-mesh`, root: hostedRoot });
  check("--from performs NO network I/O before the consent gate",
    fromNoTty.code === 1 && fromConnects === 0 && findMesh("hosted") === undefined, { out: fromNoTty.out, fromConnects });
  fromSocket.close();

  exchange.close();
  wrongExchange.close();

  // ROOT INFERENCE. `findCotalRoot` returns its starting directory when it finds no `.cotal`
  // up-tree, so the "outside a project" guard has to check the directory really is one — without
  // that, running this from `/` recorded `root: "/"`.
  //
  // The walk goes UP, through ancestors this test does not own: CI runners really do carry a
  // `/tmp/.cotal` (an earlier smoke in the same shard leaves one), and a machine-dependent
  // assertion here is worse than no assertion — it fails the gate for an ambient reason on one box
  // and passes vacuously on another. So assert the RULE, which holds either way: use the nearest
  // genuine project, and demand `--root` only when there isn't one.
  const bare = mkdtempSync(join(tmpdir(), "cotal-noproject-"));
  roots.push(bare);
  const prevCwd2 = process.cwd();
  process.chdir(bare);
  // Walk the path `add` actually walks. `process.cwd()` after chdir is the realpath,
  // and TMPDIR on this harness is a symlink into $HOME, so a lexical walk of `bare`
  // finds `/tmp/.cotal` while `findCotalRoot` finds `$HOME`. Skip the machine-home
  // `.cotal` the same way `checkRoot` does.
  let ancestorProject: string | undefined;
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    const marker = join(dir, ".cotal");
    if (existsSync(marker) && resolve(marker) !== resolve(home)) {
      ancestorProject = dir;
      break;
    }
    if (dirname(dir) === dir) break;
  }
  await serveSpaces(LIVE, ["rootless"]);
  const rootless = await run(["add", "rootless"], { server: LIVE });
  process.chdir(prevCwd2);
  // ONE cell either way, so the TOTAL COUNT IS THE SAME ON EVERY BOX. The two arms used to run a
  // different NUMBER of checks (2 when no ancestor project, 1 when one existed), which made the
  // suite total ambient-dependent — 152 under a `/tmp/.cotal` left by another run, 153 without —
  // so a number quoted from one machine was a property of the box, not of the commit. The RULE is
  // still asserted from whichever side the environment presents; only the arity is now fixed.
  // Compared canonically: the walk resolves through symlinks (macOS /var → /private/var), so a raw
  // string compare would fail on the spelling rather than the behaviour.
  const canon = (p: string) => { try { return realpathSync.native(p); } catch { return p; } };
  check(
    ancestorProject === undefined
      ? "add outside any project requires --root, and names --root as the fix"
      : `add uses the nearest genuine project up-tree (${ancestorProject}), never the cwd`,
    ancestorProject === undefined
      ? rootless.code === 1 && findMesh("rootless") === undefined && rootless.out.includes("--root")
      : rootless.code === 0 && canon(findMesh("rootless")?.root ?? "") === canon(ancestorProject),
    { out: rootless.out, entry: findMesh("rootless"), ancestorProject },
  );
  if (ancestorProject !== undefined) removeMesh("rootless");

  // An EXPLICIT --root is not exempt from being a real directory.
  const notADir = join(bare, "a-file");
  writeFileSync(notADir, "x");
  const fileRoot = await run(["add", "filey"], { server: LIVE, root: notADir });
  check("add refuses a --root that is not a directory", fileRoot.code === 1 && findMesh("filey") === undefined, fileRoot.out);
  const missingRoot = await run(["add", "missy"], { server: LIVE, root: join(bare, "nope", "nope") });
  check("add refuses a --root that does not exist", missingRoot.code === 1 && findMesh("missy") === undefined, missingRoot.out);
  // …and the URL contract it claims: a nats:// broker URL has no path (ws/wss may carry one - the
  // websocket route - which the user-bundle smoke pins on the accepting side).
  const pathy = await run(["add", "pathy"], { server: `${LIVE}/subject`, root });
  check("add refuses a --server with a path", pathy.code === 1 && findMesh("pathy") === undefined, pathy.out);

  // ── THE INVARIANT: a sweep keeps a dead `up` record the same way it keeps a manual one ─────────
  // REVERSAL of the previous origin split (before e3f2d21af): a dead `up` record
  // and a dead pre-origin record used to be deleted. Their redness is expected and intended.
  rmSync(join(home, "meshes"), { recursive: true, force: true });
  const localRoot = projectRoot("local");
  recordMesh({ space: "local-dead", server: DEAD, root: localRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  recordMesh({ space: "legacy-dead", server: DEAD, root: localRoot, mode: "open", ts: new Date(0).toISOString() });
  recordMesh({ space: "remote-dead", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const sweep = await pruneStaleMeshes();
  check("sweep KEEPS a dead mesh this machine started", findMesh("local-dead")?.space === "local-dead", loadMeshes());
  check("sweep KEEPS a dead pre-origin record (absent origin = `up`)", findMesh("legacy-dead")?.space === "legacy-dead", loadMeshes());
  check("sweep KEEPS a dead operator-registered mesh", findMesh("remote-dead")?.space === "remote-dead", loadMeshes());
  check("sweep reports every dead record as offline", sweep.offline.includes("remote-dead") && sweep.offline.includes("local-dead") && sweep.offline.includes("legacy-dead"), sweep);
  const sweep2 = await pruneStaleMeshes();
  check("a second sweep still keeps them (not a one-time reprieve)", findMesh("remote-dead") !== undefined && findMesh("local-dead") !== undefined && sweep2.offline.includes("remote-dead") && sweep2.offline.includes("local-dead"), sweep2);
  // The keep invariant is proven. Drop the local `up` fixtures so later `rm` emptiness
  // checks (written when a liveness miss deleted them) still see only the records they plant.
  removeMesh("local-dead");
  removeMesh("legacy-dead");

  // …and the same rule for the paths that delete by ROOT rather than by liveness. `add` defaults
  // --root to the project you run it in, so a hand-registered remote mesh routinely shares a root
  // with the local one; `cotal down` / `cotal clean all` there must not take the remote with it.
  const { removeMeshesByRoot, localMeshesForRoot } = await import("@cotal-ai/workspace");
  const shared = projectRoot("shared");
  recordMesh({ space: "here", server: LIVE, root: shared, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  recordMesh({ space: "elsewhere", server: LIVE, root: shared, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const byRoot = removeMeshesByRoot(shared);
  check("a root teardown drops this project's own record", byRoot.includes("here") && findMesh("here") === undefined, byRoot);
  check("a root teardown KEEPS a co-rooted registered mesh", findMesh("elsewhere") !== undefined, loadMeshes());
  check("…and does not claim it removed it", !byRoot.includes("elsewhere"), byRoot);
  // `clean`'s "is this root's mesh still live" guard asks the same question: a reachable REMOTE
  // broker is not the operator's to stop, so it must not block a local wipe forever.
  check("the local-liveness guard ignores a co-rooted registered mesh",
    localMeshesForRoot(shared).every((m) => m.space !== "elsewhere"), localMeshesForRoot(shared));
  removeMesh("elsewhere");

  // Catalog-owned records are the same non-local ownership class, but account-scoped. Local
  // teardown, liveness pruning and a different account must never remove or overwrite them.
  recordMesh({ space: "catalog_one", server: LIVE, root: shared, mode: "user", origin: "catalog", catalogOwner: "acct-a", catalogSlug: "catalog_one", catalogName: "Catalog one", ts: new Date(0).toISOString() });
  recordMesh({ space: "catalog_two", server: LIVE, root: shared, mode: "user", origin: "catalog", catalogOwner: "acct-b", catalogSlug: "catalog_two", catalogName: "Catalog two", ts: new Date(0).toISOString() });
  check("a mismatch prune never removes a discovered entry",
    pruneMesh("catalog_one") === false && findMesh("catalog_one") !== undefined, findMesh("catalog_one"));
  check("a root teardown keeps discovered entries", removeMeshesByRoot(shared).length === 0 && findMesh("catalog_one") !== undefined, loadMeshes());
  const { removeCatalogMeshes } = await import("@cotal-ai/workspace");
  check("account cleanup removes only that account's discovered entries",
    removeCatalogMeshes("acct-a").join(",") === "catalog_one" && findMesh("catalog_one") === undefined && findMesh("catalog_two") !== undefined && findMesh("Catalog two") === undefined,
    loadMeshes());
  removeMesh("catalog_two");

  let catalogBrokerAttempts = 0;
  const catalogSink = createServer((socket) => { catalogBrokerAttempts++; socket.destroy(); });
  const catalogServer = `nats://127.0.0.1:${await onFreePort((port) => listenOn(catalogSink, port))}`;
  for (let i = 0; i < 8; i++)
    recordMesh({ space: `catalog_${i}`, server: catalogServer, root: shared, mode: "user", origin: "catalog", catalogOwner: "acct-fanout", catalogSlug: `catalog_${i}`, catalogName: `Catalog ${i}`, ts: new Date(0).toISOString() });
  const discoveredList = await run([]);
  check("meshes lists discovered entries without probing any catalog broker", discoveredList.code === 0 && catalogBrokerAttempts === 0, { catalogBrokerAttempts, out: discoveredList.out });
  const { use } = await import("../src/commands/use.js");
  await use({ positionals: ["catalog_3"], values: {}, raw: [] });
  check("use selects a discovered slug without probing any catalog broker", getCurrent() === "catalog_3" && catalogBrokerAttempts === 0, catalogBrokerAttempts);
  for (let i = 0; i < 8; i++) removeMesh(`catalog_${i}`);
  if (getCurrent() === "catalog_3") setCurrent("remote-dead");
  catalogSink.close();

  // Lazy catalog preparation belongs to every target-resolving command, not only commands whose
  // selected target came from a catalog. A process-wide provider stub makes the requested account
  // scope and every returned account state observable without reaching a network.
  const liveIdp = "https://live.example/api/auth";
  const deadIdp = "https://dead.example/api/auth";
  const catalogCalls: Array<string | undefined> = [];
  const account = (idpUrl: string, ownerKey: string) => ({ idpUrl, issuer: new URL(idpUrl).origin, sub: ownerKey, ownerKey, catalogUrl: `${new URL(idpUrl).origin}/spaces` });
  const liveResult = { account: account(liveIdp, "live-owner"), state: "not-modified" as const, fetchedAt: new Date().toISOString(), snapshot: { v: 1, account: { idpUrl: liveIdp, issuer: "https://live.example", sub: "live-owner" }, spaces: [] } };
  const deadResult = { account: account(deadIdp, "dead-owner"), state: "failed" as const, snapshot: {} as unknown, error: `idp request to ${deadIdp}/spaces failed: fetch failed` };
  let unscopedResults = [liveResult, deadResult];
  registry.register({
    kind: "auth-provider",
    name: "catalog-smoke",
    async prepareSpaceCatalogs(opts: { idpUrl?: string }) {
      catalogCalls.push(opts.idpUrl);
      if (opts.idpUrl === "https://none.example/api/auth") return [];
      return opts.idpUrl === liveIdp ? [liveResult] : opts.idpUrl === deadIdp ? [deadResult] : unscopedResults;
    },
    // Status reads the selected discovered space's login state: no session here.
    async userStatus() {
      return { idpUrl: liveIdp };
    },
  } as unknown as import("@cotal-ai/core").AuthProvider);
  const { prepareCatalogCommand } = await import("../src/commands/sync.js");
  const { status } = await import("../src/commands/status.js");

  recordMesh({ space: "local-selected", server: DEAD, root: shared, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  setCurrent("local-selected");
  catalogCalls.length = 0;
  let localRefreshError: Error | undefined;
  const localRefresh = await capture(() => prepareCatalogCommand({ positionals: [], values: {}, raw: [] }).catch((e: Error) => void (localRefreshError = e)));
  check("a non-catalog selection asks no account and keeps the selection",
    localRefreshError === undefined && catalogCalls.length === 0 && getCurrent() === "local-selected" && localRefresh.err === "",
    { catalogCalls, current: getCurrent(), err: localRefresh.err, thrown: localRefreshError?.message });
  const namedLocal = await capture(() => prepareCatalogCommand({ positionals: [], values: { space: "local-selected" }, raw: [] }));
  check("--space naming a non-catalog mesh asks no account", catalogCalls.length === 0 && namedLocal.err === "", { catalogCalls, err: namedLocal.err });
  // `use` still refreshes every account, so the outage warnings are read there.
  const useRefresh = await capture(() => prepareCatalogCommand({ positionals: [], values: {}, raw: [] }, false, "use"));
  check("use refreshes every account", catalogCalls.length === 1 && catalogCalls[0] === undefined, catalogCalls);
  check("a dead account transport error never recommends cotal login",
    useRefresh.err.includes(deadIdp) && useRefresh.err.includes("fetch failed") && !useRefresh.err.includes("cotal login"),
    useRefresh.err);
  // A failure that continues an outage is warned about once, and a target in that account still refuses.
  Object.assign(deadResult, { ongoing: true });
  const quietRefresh = await capture(() => prepareCatalogCommand({ positionals: [], values: {}, raw: [] }, false, "use"));
  check("a failure that continues an outage is not warned about again", !quietRefresh.err.includes(deadIdp), quietRefresh.err);
  recordMesh({
    space: "dead-selected", server: DEAD, root: shared, mode: "user", origin: "catalog", catalogOwner: "dead-owner",
    userAuth: { provider: "cotal", idp: { url: deadIdp, issuer: "https://dead.example", audience: "catalog" }, remote: true, sentinelCredsPath: join(shared, "sentinel.creds") },
    ts: new Date(0).toISOString(),
  });
  let deadTargetError: Error | undefined;
  await prepareCatalogCommand({ positionals: [], values: { space: "dead-selected" }, raw: [] }).catch((e: Error) => void (deadTargetError = e));
  check("a target in that account still refuses while its outage continues",
    deadTargetError?.name === "CatalogPreparationError" && deadTargetError.message.includes(deadIdp), deadTargetError?.message);
  removeMesh("dead-selected");
  delete (deadResult as { ongoing?: boolean }).ongoing;

  recordMesh({
    space: "catalog-selected", server: catalogServer, root: shared, mode: "user", origin: "catalog", catalogOwner: "live-owner",
    userAuth: { provider: "cotal", idp: { url: liveIdp, issuer: "https://live.example", audience: "catalog" }, remote: true, sentinelCredsPath: join(shared, "sentinel.creds") },
    ts: new Date(0).toISOString(),
  });
  setCurrent("catalog-selected");
  catalogCalls.length = 0;
  let catalogRefreshError: Error | undefined;
  await prepareCatalogCommand({ positionals: [], values: {}, raw: [] }).catch((e: Error) => void (catalogRefreshError = e));
  check("catalog selection scopes refresh to its account and ignores a dead sibling",
    catalogRefreshError === undefined && catalogCalls.length === 1 && catalogCalls[0] === liveIdp && getCurrent() === "catalog-selected",
    { catalogCalls, current: getCurrent(), thrown: catalogRefreshError?.message });

  catalogCalls.length = 0;
  process.exitCode = undefined;
  await prepareCatalogCommand({ positionals: [], values: {}, raw: [] }, true);
  // The default report names a failed account under Spaces, by the ACCOUNT whose catalog failed
  // rather than by its token URL; `--verbose` lists every account with its IdP. A terminal-width
  // wrap or a color code is not a different line.
  const flat = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  const diagnostic = await capture(() => status({ positionals: [], values: {}, raw: [] }));
  const detailed = await capture(() => status({ positionals: [], values: { verbose: true }, raw: [] }));
  check("status lists every catalog account including a dead sibling and exits zero",
    catalogCalls.length === 1 && catalogCalls[0] === undefined &&
      flat(diagnostic.out).includes(flat(`Space catalog for dead-owner could not be refreshed: ${deadResult.error}`)) &&
      !flat(diagnostic.out).includes(flat(`Space catalog for ${deadIdp}`)) &&
      flat(detailed.out).includes(flat(`${liveIdp}  not-modified`)) && flat(detailed.out).includes(flat(`${deadIdp}  failed: ${deadResult.error}`)) &&
      (process.exitCode === undefined || process.exitCode === 0),
    { catalogCalls, out: diagnostic.out, verbose: detailed.out, exitCode: process.exitCode });
  const provedWarning = `space catalog for ${deadIdp} failed: ${deadResult.error}; its last snapshot stays in use, and this warning is not repeated while it keeps failing`;
  check("an account with a stored list keeps the existing refresh warning", flat(useRefresh.err).includes(provedWarning), useRefresh.err);
  const provedSub = deadResult.account.sub, storedList = deadResult.snapshot;
  try {
    deadResult.snapshot = undefined;
    setCurrent("local-selected");
    const short = `space catalog for ${deadIdp} failed: ${deadResult.error}`;
    const noList = await capture(() => prepareCatalogCommand({ positionals: [], values: {}, raw: [] }, false, "use"));
    check("a proved account that never had a list names no snapshot and says that the warning is not repeated",
      flat(noList.err).trim() === `${short}; this warning is not repeated while it keeps failing`, noList.err);
    deadResult.account.sub = "";
    const warning = await capture(() => prepareCatalogCommand({ positionals: [], values: {}, raw: [] }, false, "use"));
    check("a sign-in without a proved account reports only its provider and error", flat(warning.err).trim() === short, warning.err);
    await prepareCatalogCommand({ positionals: [], values: {}, raw: [] }, true);
    const text = await capture(() => status({ positionals: [], values: {}, raw: [] }));
    const written: string[] = [], write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stdout.write;
    try { await status({ positionals: [], values: { json: true }, raw: [] }); }
    finally { process.stdout.write = write; }
    const catalog = JSON.parse(written.join("")).result.meshes.catalogs.find((row: { idp: string }) => row.idp === deadIdp);
    check("status uses the provider address when there is no proved account",
      flat(text.out).includes(`Space catalog for ${deadIdp} could not be refreshed:`) && catalog && !Object.hasOwn(catalog, "account"), { out: text.out, catalog });
  } finally {
    deadResult.account.sub = provedSub;
    deadResult.snapshot = storedList;
    setCurrent("catalog-selected");
  }
  // `cotal sync` on the envelope: each account's refresh, a failed account named in a warning with
  // the result partial, and a refusal when no account could be refreshed.
  const { sync } = await import("../src/commands/sync.js");
  const synced = async (values: Record<string, string | boolean>) => {
    const written: string[] = [];
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stdout.write;
    let thrown: { code?: string; outcome?: string } | undefined;
    process.exitCode = undefined;
    try {
      await sync({ positionals: [], values: { json: true, ...values }, raw: [] });
    } catch (e) {
      thrown = e as { code?: string; outcome?: string };
    } finally {
      process.stdout.write = write;
    }
    const exitCode = process.exitCode;
    process.exitCode = undefined;
    let env: Record<string, any> | undefined;
    try {
      env = JSON.parse(written.join(""));
    } catch {
      env = undefined;
    }
    return { env, thrown, exitCode };
  };
  const both = await synced({});
  check("sync --json reports every account, and a failed one makes it partial, exit 4",
    both.env?.outcome === "partial" && both.exitCode === 4 && both.env.result.kind === "sync" && both.env.result.accounts.length === 2 &&
      both.env.result.accounts.some((a: { idp: string; state: string; error: unknown }) => a.idp === liveIdp && a.state === "not-modified" && a.error === null),
    both);
  check("the failed account is named in a CATALOG_UNAVAILABLE warning and keeps its error",
    both.env?.warnings?.length === 1 && both.env.warnings[0].code === "CATALOG_UNAVAILABLE" && both.env.warnings[0].target.idp === deadIdp &&
      both.env.result.accounts.some((a: { idp: string; error: unknown }) => a.idp === deadIdp && a.error === deadResult.error),
    both.env?.warnings);
  const syncFailure = `space catalog for ${deadIdp} failed: ${deadResult.error}`;
  check("the sync warning of an account with a stored list says its last snapshot stays applied", both.env?.warnings?.[0]?.message === `${syncFailure}; its last snapshot stays applied`, both.env?.warnings);
  deadResult.snapshot = undefined;
  try {
    const noList = await synced({});
    check("the sync warning of a proved account that never had a list names no snapshot",
      noList.env?.outcome === "partial" && noList.env.warnings.length === 1 && noList.env.warnings[0].target.idp === deadIdp && noList.env.warnings[0].message === syncFailure,
      noList.env?.warnings);
    deadResult.account.sub = "";
    const unproved = await synced({});
    check("the sync warning of a sign-in without a proved account names no snapshot",
      unproved.env?.outcome === "partial" && unproved.env.warnings.length === 1 && unproved.env.warnings[0].target.idp === deadIdp && unproved.env.warnings[0].message === syncFailure,
      unproved.env?.warnings);
  } finally {
    deadResult.account.sub = provedSub;
    deadResult.snapshot = storedList;
  }
  const one = await synced({ idp: liveIdp });
  check("sync --idp refreshes that account alone: ok, exit 0, its IdP the target",
    one.env?.outcome === "ok" && (one.exitCode ?? 0) === 0 && one.env.target?.idp === liveIdp && one.env.result.accounts.length === 1, one);
  const allFailed = await synced({ idp: deadIdp });
  check("sync with no account refreshed is refused DEPENDENCY_UNAVAILABLE", allFailed.thrown?.code === "DEPENDENCY_UNAVAILABLE" && allFailed.env === undefined, allFailed);
  const { displayCmd } = await import("../src/lib/self-exec.js");
  const launcher = displayCmd({ fromAnyFolder: true });
  check("the scoped sync retry names only the selected provider", isCommandFailure(allFailed.thrown) && allFailed.thrown.remedy?.endsWith(`then run \`${launcher} sync --idp ${deadIdp} --json\` again`) === true, allFailed);
  unscopedResults = [deadResult];
  const unscoped = await synced({});
  check("an unscoped sync still suggests retrying all accounts", isCommandFailure(unscoped.thrown) && unscoped.thrown.remedy?.endsWith(`then run \`${launcher} sync --json\` again`) === true, unscoped);
  const none = await synced({ idp: "https://none.example/api/auth" });
  check("sync with no signed-in account reports none: ok, an empty list", none.env?.outcome === "ok" && none.env.result.accounts.length === 0, none);
  const human = await capture(() => sync({ positionals: [], values: { idp: liveIdp }, raw: [] }));
  process.exitCode = undefined;
  check("sync's human report titles each account and names its state", human.out.includes(liveIdp) && human.out.includes("not-modified"), human);

  registry.unregister("auth-provider", "catalog-smoke");
  removeMesh("local-selected");
  removeMesh("catalog-selected");

  // `cotal up --space <name>` reclaims a dead holder's name. It must not reclaim a REGISTERED one:
  // unreachable is not proof that mesh is gone, and the reclaim happens BEFORE the broker starts,
  // so an `up` that then fails would leave the operator with neither mesh and no way back.
  const { claimSpace } = await import("../src/commands/up.js");
  // Every claim refusal is typed as refused with its own code and remedy, which is what lets both
  // `up` routes show the reason and the next step with exit 2.
  const claimRefused = (e: Error | undefined, code: string) => isCommandFailure(e) && e.outcome === "refused" && e.code === code;
  const remedyOf = (e: Error | undefined) => (isCommandFailure(e) ? e.remedy ?? "" : "");
  const claimText = (e: Error | undefined) => `${e?.message ?? ""}\n${remedyOf(e)}`;
  recordMesh({ space: "claimed", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  let claimError: Error | undefined;
  await claimSpace("claimed", LIVE, localRoot).catch((e: Error) => void (claimError = e));
  check("`up` refuses to reclaim a registered space rather than deleting it", claimRefused(claimError, "CONFLICT"), claimText(claimError));
  check("…and the registration survives the refusal", findMesh("claimed") !== undefined, loadMeshes());
  check("…naming `cotal meshes rm` as the way through", remedyOf(claimError).includes("cotal meshes rm claimed"), claimText(claimError));
  check("…and a loopback registered server does not suggest `supervise`", claimError !== undefined && !claimText(claimError).includes("supervise"), claimText(claimError));
  // A LIVE registered holder must reach the SAME refusal. Deciding liveness first sent the operator
  // to `cotal down`, which cannot stop a mesh this machine does not run.
  recordMesh({ space: "claimed-live", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  let liveClaimError: Error | undefined;
  await claimSpace("claimed-live", DEAD, localRoot).catch((e: Error) => void (liveClaimError = e));
  check("a LIVE registered holder gets the same refusal, not `cotal down`",
    claimRefused(liveClaimError, "CONFLICT") && remedyOf(liveClaimError).includes("cotal meshes rm claimed-live") && !claimText(liveClaimError).includes("cotal down"),
    claimText(liveClaimError));
  check("…and it survives", findMesh("claimed-live") !== undefined, loadMeshes());
  recordMesh({ space: "claimed-catalog", server: DEAD, root, mode: "user", origin: "catalog", catalogOwner: "acct-a", ts: new Date(0).toISOString() });
  let catalogClaimError: Error | undefined;
  await claimSpace("claimed-catalog", LIVE, localRoot).catch((e: Error) => void (catalogClaimError = e));
  check("`up` refuses a discovered name collision and leaves the catalog record untouched",
    claimRefused(catalogClaimError, "CONFLICT") && catalogClaimError?.message.includes("owned by a signed-in space catalog") === true && remedyOf(catalogClaimError).includes("cotal sync") && findMesh("claimed-catalog")?.origin === "catalog",
    claimText(catalogClaimError));
  // A registered server that is NOT loopback names `cotal supervise`/`cotal deliver` against that
  // server, not `meshes rm` — dropping the record would break the route a live remote mesh is
  // addressed by, and a different `--space` would fork the identity.
  const remoteBrokerRoot = projectRoot("remote-broker");
  const REMOTE_BROKER = "nats://broker.example:4222";
  recordMesh({ space: "claimed-remote", server: REMOTE_BROKER, root: remoteBrokerRoot, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  let remoteClaimError: Error | undefined;
  await claimSpace("claimed-remote", LIVE, localRoot).catch((e: Error) => void (remoteClaimError = e));
  check("a non-loopback registered holder refuses, naming `cotal supervise`", claimRefused(remoteClaimError, "CONFLICT") && remedyOf(remoteClaimError).includes(`cotal supervise --space claimed-remote --server ${REMOTE_BROKER}`), claimText(remoteClaimError));
  check("…and names `cotal deliver`", remedyOf(remoteClaimError).includes("cotal deliver"), claimText(remoteClaimError));
  check("…and does not suggest `meshes rm`", remoteClaimError !== undefined && !claimText(remoteClaimError).includes("meshes rm"), claimText(remoteClaimError));
  check("…and does not suggest a different `--space`", remoteClaimError !== undefined && !claimText(remoteClaimError).includes("different `--space`"), claimText(remoteClaimError));
  check("…and the registration survives the refusal", findMesh("claimed-remote") !== undefined, loadMeshes());
  // A live `up` holder at another root is in use: refused as a conflict, its record unchanged.
  recordMesh({ space: "claimed-busy", server: LIVE, root, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const busyBefore = JSON.stringify(findMesh("claimed-busy"));
  let busyError: Error | undefined;
  await claimSpace("claimed-busy", DEAD, localRoot).catch((e: Error) => void (busyError = e));
  check("a live holder at another root is refused as in use, naming `cotal down`",
    claimRefused(busyError, "CONFLICT") && busyError?.message.includes(`already in use by a mesh at ${LIVE}`) === true && remedyOf(busyError).includes("cotal up --space <name>") && remedyOf(busyError).includes(`\`cotal down\` in ${root}`) && JSON.stringify(findMesh("claimed-busy")) === busyBefore,
    claimText(busyError));
  removeMesh("claimed-busy");
  recordMesh({ space: "reclaimable", server: DEAD, root: localRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  await claimSpace("reclaimable", LIVE, root);
  check("a dead `up` holder is still reclaimed (unchanged)", findMesh("reclaimable") === undefined, loadMeshes());
  // A dead holder whose root still holds a preserved cut keeps its name: a reclaim would cut that
  // root's recovery off from its space, as an `up` in a stray folder once did to the home stack.
  const heldRoot = projectRoot("held"), heldStore = join(heldRoot, ".cotal", "nats");
  mkdirSync(heldStore, { recursive: true });
  const heldLock = acquireMaintenanceLock(heldRoot);
  const heldResume = writeMaintenanceResumeDocument(heldLock, { version: 1, inventory: { agents: [] }, launch: { runtime: "pty" } });
  beginMaintenanceCut(heldLock, { attemptId: "cut-held", space: "held", mode: "open", sourcePath: heldStore, resume: heldResume, launch: { server: DEAD } });
  releaseMaintenanceLock(heldLock);
  recordMesh({ space: "held", server: DEAD, root: heldRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  let heldError: Error | undefined;
  await claimSpace("held", LIVE, localRoot).catch((e: Error) => void (heldError = e));
  check("a dead holder whose root holds a maintenance journal keeps its name", claimRefused(heldError, "LIFECYCLE_BLOCKED") && heldError?.message.includes("did not take the name") === true && remedyOf(heldError).includes(`finish that attempt from ${heldRoot}`) && findMesh("held")?.root === heldRoot, claimText(heldError));
  // Without a journal the reclaim still happens, and says whose name it took.
  const announcedRoot = projectRoot("announced");
  recordMesh({ space: "announced", server: DEAD, root: announcedRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const announced = await capture(() => claimSpace("announced", LIVE, localRoot));
  check("a reclaim from another root is announced with that root", findMesh("announced") === undefined && announced.err.includes(`registered to ${announcedRoot}`) && announced.err.includes("this up takes the name over"), announced);
  // A holder root that no longer exists holds no journal, so its dead registration is still reclaimed.
  const goneRoot = join(projectRoot("gone"), "removed");
  recordMesh({ space: "gone", server: DEAD, root: goneRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  let goneError: Error | undefined;
  await capture(() => claimSpace("gone", LIVE, localRoot)).catch((e: Error) => void (goneError = e));
  check("a dead holder whose root was deleted is reclaimed", goneError === undefined && findMesh("gone") === undefined, goneError?.message ?? loadMeshes());
  // A holder root that cannot be read is not proof it is gone: with search permission removed from its
  // parent, the root and any journal it holds are still there, so the name and its record stay.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const vault = projectRoot("vault"), vaultedRoot = join(vault, "a");
    mkdirSync(vaultedRoot);
    recordMesh({ space: "vaulted", server: DEAD, root: vaultedRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
    const vaultedBefore = JSON.stringify(findMesh("vaulted"));
    let vaultedError: Error | undefined;
    chmodSync(vault, 0o000);
    try { await claimSpace("vaulted", LIVE, localRoot).catch((e: Error) => void (vaultedError = e)); }
    finally { chmodSync(vault, 0o700); }
    check("a dead holder whose root cannot be read keeps its registration unchanged", JSON.stringify(findMesh("vaulted")) === vaultedBefore, loadMeshes());
    check("…and the refusal names that root and the error", claimRefused(vaultedError, "PERMISSION_DENIED") && vaultedError?.message.includes(`registered to ${vaultedRoot}, which could not be resolved (EACCES)`) === true && vaultedError.message.includes("did not take the name") && remedyOf(vaultedError).includes(`restore access to ${vaultedRoot}`), claimText(vaultedError));
    removeMesh("vaulted");
    // A recorded root spelled through a link and `..` resolves lexically to the claiming root once an
    // ancestor of the link's target cannot be read. That is no proof of the same root, so the name and
    // its record stay. The spelling is built by hand, because `join` would drop the `..`.
    const far = projectRoot("far"), farInner = join(far, "a", "inner"), near = realpathSync(projectRoot("near"));
    mkdirSync(farInner, { recursive: true });
    symlinkSync(farInner, join(near, "link"));
    const spelled = `${near}/link/..`;
    recordMesh({ space: "dotdot", server: DEAD, root: spelled, mode: "open", origin: "up", ts: new Date(0).toISOString() });
    const dotdotBefore = JSON.stringify(findMesh("dotdot"));
    let dotdotError: Error | undefined;
    chmodSync(far, 0o000);
    try { await claimSpace("dotdot", LIVE, near).catch((e: Error) => void (dotdotError = e)); }
    finally { chmodSync(far, 0o700); }
    check("a root spelled through a link and `..` under an unreadable ancestor keeps its registration", JSON.stringify(findMesh("dotdot")) === dotdotBefore, loadMeshes());
    check("…and the refusal names that spelling", claimRefused(dotdotError, "PERMISSION_DENIED") && dotdotError?.message.includes(`registered to ${spelled}, which could not be resolved (EACCES)`) === true && remedyOf(dotdotError).includes(`restore access to ${spelled}`), claimText(dotdotError));
    removeMesh("dotdot");
  } else console.log("  (skipped: the inaccessible-root cells need a non-root POSIX runner)");
  // A relative recorded root names no directory without the cwd, so it is never taken as this root.
  // From the new root, where "." resolves to it, with the recorded server and with another, and for a
  // relative root that resolves elsewhere: each keeps its registration and names its removal.
  const priorCwd = process.cwd();
  process.chdir(localRoot);
  try {
    for (const [space, recorded, claimed] of [["rel-same", ".", DEAD], ["rel-other", ".", LIVE], ["rel-elsewhere", "../elsewhere", DEAD]] as const) {
      recordMesh({ space, server: DEAD, root: recorded, mode: "open", origin: "up", ts: new Date(0).toISOString() });
      const before = JSON.stringify(findMesh(space));
      let relativeError: Error | undefined;
      await claimSpace(space, claimed, localRoot).catch((e: Error) => void (relativeError = e));
      check(`a relative recorded root "${recorded}" keeps its registration (${space})`, JSON.stringify(findMesh(space)) === before, loadMeshes());
      check(`…and the refusal names the record's removal (${space})`, claimRefused(relativeError, "CONFLICT") && relativeError?.message.includes(`registered to ${recorded}, which is not an absolute path`) === true && remedyOf(relativeError).includes(`cotal meshes rm ${space}`), claimText(relativeError));
      removeMesh(space);
    }
  } finally { process.chdir(priorCwd); }
  removeMesh("held");
  removeMesh("claimed");
  removeMesh("claimed-live");
  removeMesh("claimed-catalog");
  removeMesh("claimed-remote");

  // PROVENANCE IS NOT DOWNGRADED BY A REFRESH. Several `up` paths re-record a mesh they did not
  // start (the "a broker is already on this port" branch concludes it is up from reachability
  // alone). Restamping `origin: "up"` there would quietly make a record only the operator can
  // rebuild deletable by the next sweep.
  // …and the distinction is per CALL SITE, not blanket: the refresh branch starts nothing, so it
  // preserves; a branch that actually spawned the broker (or proved a listener it owns) must claim
  // the record, or `cotal down` would leave a stale record behind and `rm` would treat a mesh this
  // machine is running as someone else's.
  const { recordOurMeshForTest } = await import("../src/commands/up.js");
  recordMesh({ space: "refreshed", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  recordOurMeshForTest({ space: "refreshed", server: LIVE, root, mode: "open", ts: new Date().toISOString() }, "refresh");
  check("an `up` refresh keeps a hand-registered record's origin", findMesh("refreshed")?.origin === "manual", findMesh("refreshed"));
  recordMesh({ space: "started-over", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  recordOurMeshForTest({ space: "started-over", server: LIVE, root, mode: "open", ts: new Date().toISOString() }, "started");
  check("a launch that STARTED the broker claims the record, even over a manual one",
    findMesh("started-over")?.origin === "up", findMesh("started-over"));
  recordOurMeshForTest({ space: "ours-now", server: LIVE, root, mode: "open", ts: new Date().toISOString() }, "started");
  check("…and still stamps `up` on a record it created", findMesh("ours-now")?.origin === "up", findMesh("ours-now"));
  // The overlay ACCEPTANCE is the same class as origin and was not carried, so a no-op refresh
  // silently erased a consent the operator had given. It is asserted beside origin because the two
  // are the same rule: a refresh starts nothing, so it may not overwrite what only the operator
  // knows. A `started` takeover MAY replace it — that launch really is the mesh now.
  recordMesh({ space: "acked", server: LIVE, root, mode: "open", origin: "manual", unencryptedOverlay: true, ts: new Date(0).toISOString() });
  recordOurMeshForTest({ space: "acked", server: LIVE, root, mode: "open", ts: new Date().toISOString() }, "refresh");
  check("an `up` refresh keeps a recorded overlay acceptance", findMesh("acked")?.unencryptedOverlay === true, findMesh("acked"));
  recordMesh({ space: "acked-taken", server: LIVE, root, mode: "open", origin: "manual", unencryptedOverlay: true, ts: new Date(0).toISOString() });
  recordOurMeshForTest({ space: "acked-taken", server: LIVE, root, mode: "open", ts: new Date().toISOString() }, "started");
  check("…but a launch that STARTED the broker may replace it", findMesh("acked-taken")?.unencryptedOverlay === undefined, findMesh("acked-taken"));
  // The control for the pair above: a refresh must not INVENT an acceptance nobody gave.
  recordMesh({ space: "never-acked", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  recordOurMeshForTest({ space: "never-acked", server: LIVE, root, mode: "open", ts: new Date().toISOString() }, "refresh");
  check("…and a refresh never invents one", findMesh("never-acked")?.unencryptedOverlay === undefined, findMesh("never-acked"));
  removeMesh("refreshed");
  removeMesh("started-over");
  removeMesh("ours-now");
  removeMesh("acked");
  removeMesh("acked-taken");
  removeMesh("never-acked");

  const listed = await run([]);
  check("list shows the offline registered mesh", listed.out.includes("remote-dead") && listed.out.includes("offline"), listed.out);
  check("list tags it as registered", listed.out.includes("registered"), listed.out);
  check("`meshes list` is the same as bare `meshes`", (await run(["list"])).out === listed.out);
  // The table ran past a narrow terminal; it now gets one labeled record per mesh, as other tables do.
  setCurrent("remote-dead");
  const { isTTY, columns } = process.stdout;
  Object.assign(process.stdout, { isTTY: true, columns: 60 });
  const narrow = (await run([]).finally(() => Object.assign(process.stdout, { isTTY, columns }))).out.replace(/\x1b\[[0-9;]*m/g, "");
  check("a narrow terminal lists each mesh as a labeled record, the default marked after its name",
    /^space: +remote-dead \(default\)$/m.test(narrow) && /^notes: +registered (·|-) offline$/m.test(narrow) && !/^SPACE /m.test(narrow), narrow);

  // ── rm ────────────────────────────────────────────────────────────────────────────────────────
  const currentPointer = join(home, "current-mesh");
  const counted = async <T>(work: () => Promise<T>): Promise<{ value: T; listings: number; pointerReads: number }> => {
    const listing = mock.method(fs, "readdirSync");
    const reading = mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    try {
      const value = await work();
      return {
        value,
        listings: listing.mock.calls.filter((c) => String(c.arguments[0]) === meshesDir()).length,
        pointerReads: reading.mock.calls.filter((c) => String(c.arguments[0]) === currentPointer).length,
      };
    } finally {
      listing.mock.restore();
      reading.mock.restore();
      syncBuiltinESMExports();
    }
  };

  setCurrent("remote-dead");
  const removed = await counted(() => run(["rm", "remote-dead"]));
  check("rm drops the record", removed.value.code === 0 && findMesh("remote-dead") === undefined, loadMeshes());
  check("rm releases a current that pointed at it", getCurrent() === undefined, getCurrent());
  check("rm says the default is gone", removed.value.out.includes("no default mesh now"), removed.value.out);
  check("rm with one name lists the registry twice and reads the current pointer once",
    removed.listings === 2 && removed.pointerReads === 1, { listings: removed.listings, pointerReads: removed.pointerReads });

  const unknown = await counted(() => run(["rm", "never-existed"]));
  check("rm of an unknown mesh exits non-zero", unknown.value.code === 1 && unknown.value.out.includes("no mesh named"), unknown.value.out);
  check("rm with no accepted names skips the removal scan and pointer read",
    unknown.listings === 1 && unknown.pointerReads === 0, { listings: unknown.listings, pointerReads: unknown.pointerReads });

  recordMesh({ space: "a1", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  recordMesh({ space: "a2", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  writeFileSync(
    join(meshesDir(), "a3.json"),
    JSON.stringify({ space: "a3", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() }),
    { mode: 0o600 },
  );
  setCurrent("a2");
  const multi = await counted(() => run(["rm", "a1", "a2", "a3"]));
  check("rm takes several names at once, including a pre-hex record, and clears a matching current",
    multi.value.code === 0 && loadMeshes().length === 0 && getCurrent() === undefined && multi.value.out.includes("no default mesh now"),
    { out: multi.value.out, meshes: loadMeshes(), current: getCurrent() });
  check("rm with several names lists the registry twice and reads the current pointer once for the whole batch",
    multi.listings === 2 && multi.pointerReads === 1, { listings: multi.listings, pointerReads: multi.pointerReads });

  recordMesh({ space: "keep-selected", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  recordMesh({ space: "drop-twice", server: DEAD, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  setCurrent("keep-selected");
  const repeated = await counted(() => run(["rm", "drop-twice", "drop-twice"]));
  check("repeating a name unregisters it once without an error and keeps an unrelated current",
    repeated.value.code === 0 && findMesh("drop-twice") === undefined && getCurrent() === "keep-selected" &&
      repeated.value.out.split("\n").filter((line) => line.includes('✓ unregistered "drop-twice"')).length === 1 && !repeated.value.out.includes("no mesh named") &&
      !repeated.value.out.includes("no default mesh now") && repeated.listings === 2 && repeated.pointerReads === 1,
    { out: repeated.value.out, listings: repeated.listings, pointerReads: repeated.pointerReads, current: getCurrent() });
  clearCurrent();
  removeMesh("keep-selected");

  if (process.platform !== "win32") {
    // The second legacy record fits its original basename, but its canonical hex basename exceeds
    // the native component limit. This real removal failure must not hide the first completed one.
    const first = "removed-before-error";
    const long = "l".repeat(130);
    const legacy = join(meshesDir(), `${long}.json`);
    const entry = { space: first, server: DEAD, root, mode: "open" as const, origin: "manual" as const, ts: new Date(0).toISOString() };
    recordMesh(entry);
    writeFileSync(legacy, JSON.stringify({ ...entry, space: long }), { mode: 0o600 });
    setCurrent(first);
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
    const bin = new URL("../../../bin/cotal.ts", import.meta.url).pathname;
    const partial = spawnSync(process.execPath, ["--import", "tsx", bin, "meshes", "rm", first, long], {
      encoding: "utf8", timeout: 60_000,
      env: { ...env, HOME: home, COTAL_HOME: home, COTAL_NO_PROMPT: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
    });
    check("a later native removal failure still exits non-zero", partial.status === 1 && partial.stderr.includes("ENAMETOOLONG"), partial.stderr);
    check("the earlier removed record leaves no stale current pointer", findMesh(first) === undefined && getCurrent() === undefined);
    check("the earlier removal and cleared default are reported before the failure",
      partial.stdout.includes(`unregistered "${first}"`) && partial.stdout.includes("no default mesh now"), partial.stdout);
    check("the failing legacy record stays and is never reported removed", existsSync(legacy) && !partial.stdout.includes(`unregistered "${long}"`));
    rmSync(legacy);
  } else {
    console.log("  SKIP: native oversized-basename partial-removal control is POSIX-only");
  }

  // A mesh RUNNING here: `rm` is the wrong verb — it would leave a live broker with no record.
  // "Running here" must be LOCAL PROCESS OWNERSHIP, not a reachable address: any broker answers on
  // that port, including a reused one, and refusing on that basis prints a `cotal down` instruction
  // that would stop nothing. So the smoke gives it a real live pid, the way the mesh does.
  const ownedRoot = projectRoot("owned");
  const brokerStandIn = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], { stdio: "ignore" });
  writeFileSync(join(ownedRoot, ".cotal", "nats.pid"), String(brokerStandIn.pid), { mode: 0o600 });
  recordMesh({ space: "live-local", server: LIVE, root: ownedRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const refused = await run(["rm", "live-local"]);
  check("rm refuses a mesh this machine is running", refused.code === 1 && findMesh("live-local") !== undefined, refused.out);
  check("rm points at `cotal down` instead", refused.out.includes("cotal down"), refused.out);
  check("…and names the live process it means", /pid \d+/.test(refused.out), refused.out);
  // THE CO-ROOTED CASE this feature exists for: a registration for a remote mesh shares the root
  // with the local one (that is `add`'s default). Pidfiles are root-scoped, so the local mesh's live
  // pid is visible under that same root — and must not make `rm <remote>` claim the remote mesh is
  // running here. Safe because a mesh this machine really started is stamped `up` and does get
  // checked; only the hand-registered record skips.
  recordMesh({ space: "remote-corooted", server: DEAD, root: ownedRoot, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const corooted = await run(["rm", "remote-corooted"]);
  check("rm drops a co-rooted registration despite the local mesh's live pid",
    corooted.code === 0 && findMesh("remote-corooted") === undefined, corooted.out);
  check("…and the local mesh sharing that root is still protected",
    (await run(["rm", "live-local"])).code === 1 && findMesh("live-local") !== undefined, loadMeshes());

  // The same record with a reachable broker but NO local process is not this machine's to keep.
  recordMesh({ space: "not-ours", server: LIVE, root: localRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const foreign = await run(["rm", "not-ours"]);
  check("rm does not refuse merely because something answers on the address",
    foreign.code === 0 && findMesh("not-ours") === undefined, foreign.out);
  // …and a live process that is NOT the broker must not claim ownership: a manager (or a dashboard)
  // under this root can be watching a mesh that runs somewhere else entirely.
  const watcherRoot = projectRoot("watcher");
  const watcher = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120_000)"], { stdio: "ignore" });
  writeFileSync(join(watcherRoot, ".cotal", "manager.pid"), String(watcher.pid), { mode: 0o600 });
  recordMesh({ space: "watched", server: LIVE, root: watcherRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const watched = await run(["rm", "watched"]);
  check("rm is not blocked by a local process that isn't the broker",
    watched.code === 0 && findMesh("watched") === undefined, watched.out);
  watcher.kill("SIGKILL");

  // `--force` does not drop it either: `cotal down` finds the mesh by this record, and dropping it
  // once left a running stack that no command could stop.
  const forcedLive = await run(["rm", "live-local"], { force: true });
  check("rm --force refuses a mesh this machine is running, keeping its record", forcedLive.code === 1 && findMesh("live-local") !== undefined, forcedLive.out);
  check("…pointing at `cotal down` and saying why --force does not drop it",
    forcedLive.out.includes("`cotal down` there stops it") && forcedLive.out.includes("--force does not drop it while the mesh runs"), forcedLive.out);
  check("…and, on this pidfile root, that its down drops the record", forcedLive.out.includes("`cotal down` there stops it and drops the record"), forcedLive.out);
  removeMesh("live-local");
  // …and --force must not be defeated by a probe that cannot answer. The ownership probe reads
  // the root's local process state; on a root where that read fails, the probe throws, and the
  // override is what is left for a record nothing can check.
  const brokenRoot = projectRoot("broken");
  mkdirSync(join(brokenRoot, ".cotal", "nats.pid")); // a pidfile that cannot be read
  recordMesh({ space: "tenant-a", server: LIVE, root: brokenRoot, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const unforcedOnBroken = await run(["rm", "tenant-a"]).then(() => undefined, (e: Error) => e);
  check("rm without --force does not drop a record whose root cannot be checked",
    unforcedOnBroken !== undefined && findMesh("tenant-a") !== undefined, String(unforcedOnBroken));
  const forcedOnBroken = await run(["rm", "tenant-a"], { force: true });
  check("rm --force drops a record whose root cannot be checked",
    forcedOnBroken.code === 0 && findMesh("tenant-a") === undefined, forcedOnBroken.out);
  brokerStandIn.kill("SIGKILL");

  // A live mesh registered BY HAND is not this machine's to stop, so `rm` just drops it.
  recordMesh({ space: "live-remote", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const remoteRm = await run(["rm", "live-remote"]);
  check("rm drops a live operator-registered record without --force", remoteRm.code === 0 && findMesh("live-remote") === undefined, remoteRm.out);

  const noNames = await run(["rm"]);
  check("rm without a name prints usage", noNames.code === 1 && noNames.out.includes("usage:"), noNames.out);

  // ── the guided form ───────────────────────────────────────────────────────────────────────────
  // The wizard's PROMPTS need a terminal, but its decisions do not: those live in `meshes-add.ts`
  // so the two front ends cannot drift, and they are what a wrong answer would corrupt. Assert the
  // rules directly, plus the one guarantee scripts depend on — no TTY means no prompt, ever.
  const { checkServer, checkRoot, checkEnforcement, probeEnforcement, spacesAtRoot } =
    await import("../src/commands/meshes-add.js");
  const { canPrompt } = await import("../src/commands/meshes-wizard.js");

  check("a pipe is never prompted at (scripts and agents keep the fail-loud form)", canPrompt() === false);

  // The wizard's VALUE is its control flow, and every one of these was answered wrong at least once
  // before a reviewer caught it. Driving the real function with scripted answers is the only way a
  // suite can catch that: asserting the rules alone stayed green while `add <already-registered>`
  // silently overwrote a record and "point at a different folder" asked nothing.
  const { addWizard } = await import("../src/commands/meshes-wizard.js");
  interface Asked { kind: "text" | "select" | "confirm"; message: string; initialValue?: boolean; options?: unknown[] }
  /** A scripted terminal: answers in order, and records what it was asked. */
  const driver = (answers: unknown[]) => {
    const asked: Asked[] = [];
    let i = 0;
    // Running out of answers is a FAILURE, not a source of `undefined`: a wizard that loops asks
    // forever, and without this the suite hangs until the CI job times out instead of saying which
    // question it could not answer.
    const nextAnswer = (q: string) => {
      if (i >= answers.length) throw new Error(`wizard asked more than the script answers: "${q}" (after ${asked.length} prompts)`);
      return answers[i++];
    };
    return {
      asked,
      io: {
        intro() {}, outro() {}, note() {}, cancel() {},
        log: { info() {}, warn() {}, error() {} },
        spinner: () => ({ start() {}, stop() {} }),
        async text(o: { message: string }) { asked.push({ kind: "text", message: o.message }); return nextAnswer(o.message) as string; },
        async select<T>(o: { message: string; options?: { value: unknown }[] }) { asked.push({ kind: "select", message: o.message, options: o.options?.map((x) => x.value) }); return nextAnswer(o.message) as T; },
        async confirm(o: { message: string; initialValue?: boolean }) { asked.push({ kind: "confirm", message: o.message, initialValue: o.initialValue }); return nextAnswer(o.message) as boolean; },
      },
    };
  };

  // 0. THE GUIDED OVERLAY CONSENT. It shipped as dead code: both early paths validated the address
  // with acceptance withheld, so an overlay URL was refused before this question could be asked and
  // the operator could never say yes to something the validator had already rejected. These cases
  // exist because "the flag form works" is not the same claim as "the feature works", and this file
  // is the one that holds the two front ends to the same behaviour.
  const OVERLAY = "nats://100.64.0.1:4222"; // an overlay literal; nothing listens there
  const declined = driver([false]);
  // Declining sends the wizard back to the address prompt, which is correct behaviour and means the
  // script runs out. That exhaustion IS the terminator here, and it doubles as proof the decline
  // did not fall through into registration.
  let declineReprompted = false;
  try {
    await addWizard({ server: OVERLAY }, root, declined.io as never);
  } catch (e) {
    declineReprompted = /asked more than the script answers/.test((e as Error).message);
    if (!declineReprompted) throw e;
  }
  const consentAsk = declined.asked.find((a) => a.kind === "confirm" && /accepting that dependency/i.test(a.message));
  check("the wizard ASKS before registering an unencrypted overlay", consentAsk !== undefined, declined.asked);
  check("…and asks it DEFAULT-DENY, so Enter does not accept an unverifiable transport",
    consentAsk?.initialValue === false, consentAsk);
  check("…and declining returns to the address prompt rather than registering", declineReprompted, declined.asked);
  check("…and writes nothing", loadMeshes().every((m) => m.server !== OVERLAY), loadMeshes());

  // …and the ACCEPTING path, which is the half that proves consent is not printed and forgotten:
  // say yes, take the "register it anyway" exit (nothing listens on an overlay literal here), and
  // assert the WRITTEN record carries the acceptance. The wizard shipped asking a question whose
  // answer reached no record at all, so a test that stops at "it asked" would pass over that.
  const accepted = driver([
    true,        // yes, accept the tunnel dependency  (the transport consent)
    "anyway",    // no broker answered -> record it unverified
    "overlaid",  // space name on that broker
    true,        // register this mesh?
  ]);
  const acceptedOut = await addWizard({ server: OVERLAY, root }, root, accepted.io as never);
  check("accepting the dependency carries the wizard through to a record", acceptedOut === true, accepted.asked);
  check("…and the WRITTEN entry carries the acceptance, not just the prompt",
    findMesh("overlaid")?.unencryptedOverlay === true, findMesh("overlaid"));
  removeMesh("overlaid");

  // …and the NEGATIVE CONTROLS, which are what make the acceptance mean something. Consent is
  // evidence ABOUT A TARGET. A boolean that merely remembers the operator once said yes survives
  // "use a different address", so accepting an overlay and finishing on loopback would record a
  // consent nobody gave for the address actually written — and the field exists precisely to feed
  // a future use-time fence, which would read it as authorization.
  await serveSpaces(LIVE, ["openmesh", "seeded-safe", "taken"]);
  const switched = driver([
    true,        // accept the dependency for the OVERLAY
    "retype",    // …then change your mind and use a different address
    LIVE,        // a loopback broker that really answers
    null,        // choose to type a name
    "openmesh",  // space name
    true,        // register
  ]);
  const switchedOut = await addWizard({ server: OVERLAY, root }, root, switched.io as never);
  check("switching to a safe address after accepting still registers", switchedOut === true, switched.asked);
  check("…and the record carries NO acceptance, because the final target needed none",
    findMesh("openmesh") !== undefined && findMesh("openmesh")?.unencryptedOverlay === undefined, findMesh("openmesh"));
  removeMesh("openmesh");

  // …and the case the two cases above CANNOT reach: overlay A -> a DIFFERENT overlay B. Both cases
  // above end on an address that needs no consent (a loopback), so both are satisfied by a wizard
  // that merely CLEARS the acceptance when the address changes. Neither can tell that apart from a
  // wizard that RE-ASKS for the new target — and re-asking is the actual guarantee, because B needs
  // a consent of its own that only the operator can give. Mutating the binding
  // (`ackedFor !== server` -> `ackedFor === undefined`) left the suite 105/105 green with the marker
  // proving the weakened guard ran: the fixtures reached for the case the fix already handled, so
  // the guard shipped unfenced. This case is the fence. Assert on the RECORDED PROMPTS rather than
  // the outcome: under the weakened binding the second question is never asked, and an
  // outcome-only assertion cannot tell "asked and consented" from "never asked".
  const OVERLAY_B = "nats://100.64.0.2:4222"; // a DIFFERENT overlay literal, same unprotectable class
  const reacked = driver([
    true,        // accept the dependency for OVERLAY (A)
    "retype",    // …then change your mind
    OVERLAY_B,   // …to another address that ALSO cannot be protected
    true,        // and consent AGAIN, for B this time — the prompt the binding exists to force
    "anyway",    // nothing answers on an overlay literal -> record it unverified
    "reacked",   // space name
    true,        // register
  ]);
  // A wizard that skips B's question runs off the end of a script written for the correct flow, so
  // catch that and let the prompt-count checks below report it — a throw here is the mutation's
  // signature, not a reason to abort the file.
  let reackedOut: boolean | undefined;
  let reackedThrew: string | undefined;
  try {
    reackedOut = await addWizard({ server: OVERLAY, root }, root, reacked.io as never);
  } catch (e) {
    reackedThrew = (e as Error).message;
  }
  const consentAsks = reacked.asked.filter((a) => a.kind === "confirm" && /accepting that dependency/i.test(a.message));
  check("changing one unprotectable address for another RE-ASKS the consent (a consent for A is not a consent for B)",
    consentAsks.length === 2, { consentAsks: consentAsks.length, threw: reackedThrew, asked: reacked.asked });
  check("…and the second question is asked DEFAULT-DENY too, so Enter cannot carry A's yes onto B",
    consentAsks[1]?.initialValue === false, consentAsks[1]);
  check("…and the record written for B carries B's own acceptance",
    reackedOut === true && findMesh("reacked")?.unencryptedOverlay === true, { reackedOut, entry: findMesh("reacked"), threw: reackedThrew });
  removeMesh("reacked");

  // The same hole reached without any address change: a pre-seeded flag plus a loopback server.
  const seededSafe = driver(["seeded-safe", true]);
  const seededOut = await addWizard({ server: LIVE, root, allowUnencryptedOverlay: true } as never, root, seededSafe.io as never);
  check("a pre-seeded acceptance does not attach itself to a loopback registration",
    seededOut === true && findMesh("seeded-safe")?.unencryptedOverlay === undefined, findMesh("seeded-safe"));
  const newAsk = seededSafe.asked.find((a) => a.kind === "confirm");
  check("a new record's last question keeps its default", newAsk?.message === "Register this mesh?" && newAsk.initialValue === undefined, seededSafe.asked);
  removeMesh("seeded-safe");

  const guidedUnserved = driver(["cancel"]);
  const guidedUnservedOut = await addWizard({ space: "not-served", server: LIVE, root }, root, guidedUnserved.io as never);
  check("the guided form does not confirm an unserved name as verified",
    guidedUnservedOut === false && guidedUnserved.asked[0]?.message === "The check did not pass. What next?" && findMesh("not-served") === undefined, guidedUnserved.asked);

  // `--tls` holds in the guided form as it does in the flag form: the probe requires the handshake,
  // and a host name passes the address rule and is recorded with the requirement.
  const tlsPlain = driver(["tls-guided", "cancel"]);
  const tlsPlainOut = await addWizard({ server: LIVE, root, tls: true }, root, tlsPlain.io as never);
  check("guided --tls against a plaintext broker fails the check and writes nothing",
    tlsPlainOut === false && tlsPlain.asked.some((a) => a.message === "The check did not pass. What next?") && findMesh("tls-guided") === undefined, tlsPlain.asked);
  const tlsHost = driver(["anyway", "tls-host", true]);
  const tlsHostOut = await addWizard({ server: DEAD.replace("127.0.0.1", "localhost"), root, tls: true }, root, tlsHost.io as never);
  check("guided --tls registers a host name with the TLS requirement",
    tlsHostOut === true && findMesh("tls-host")?.tlsRequired === true, { asked: tlsHost.asked, entry: findMesh("tls-host") });
  check("…where nothing listens, it is offered as no broker there, not as an untrusted certificate",
    tlsHost.asked[0]?.message === "No broker answered there." && tlsHost.asked[0]?.options?.[0] === "retype", tlsHost.asked);
  removeMesh("tls-host");

  // 1. A name that came in on the command line must still hit the clash gate.
  recordMesh({ space: "taken", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const clash = driver(["cancel"]);
  const clashOut = await addWizard({ space: "taken", server: LIVE }, root, clash.io as never);
  check("the wizard asks before replacing a record named on the command line",
    clashOut === false && clash.asked.some((a) => a.kind === "select" && a.message.includes("already registered")), clash.asked);
  check("…and cancelling there writes nothing", findMesh("taken")?.ts === new Date(0).toISOString(), findMesh("taken"));
  // Pressing Enter must never replace a record: another name is the first choice, and a confirmed
  // replacement defaults to No.
  const clashAsk = clash.asked.find((a) => a.kind === "select" && a.message.includes("already registered"));
  check("…offering another name first, ahead of replacing", clashAsk?.options?.[0] === "rename" && clashAsk.options.includes("replace"), clashAsk);
  // Taking Replace and passing the checks, the last question is the one Enter must not answer yes.
  const replaceKept = driver(["replace", false]);
  const replaceKeptOut = await addWizard({ space: "taken", server: LIVE, root }, root, replaceKept.io as never);
  const replaceAsk = replaceKept.asked.find((a) => a.kind === "confirm");
  check("replacing a record asks a default-No question naming it, and No writes nothing",
    replaceKeptOut === false && replaceAsk?.message === 'Replace the record for "taken"?' && replaceAsk.initialValue === false && findMesh("taken")?.ts === new Date(0).toISOString(), { asked: replaceKept.asked, record: findMesh("taken") });
  removeMesh("taken"); // this block's fixture; later cases assert on an empty registry
  // A registration this machine started is never offered for replacement, even under --force: it is
  // how `cotal down` finds that stack.
  recordMesh({ space: "taken-here", server: LIVE, root, mode: "open", origin: "up", ts: new Date(0).toISOString() });
  const owned = driver(["cancel"]);
  const ownedOut = await addWizard({ space: "taken-here", server: LIVE, force: true }, root, owned.io as never);
  const ownedAsk = owned.asked.find((a) => a.kind === "select" && a.message.includes("a space this machine started, so it is not replaced"));
  check("the wizard does not offer to replace a space this machine started",
    ownedOut === false && ownedAsk !== undefined && !ownedAsk.options?.includes("replace") && ownedAsk.options?.includes("rename") === true, owned.asked);
  check("…and the registration is unchanged", findMesh("taken-here")?.server === LIVE && findMesh("taken-here")?.origin === "up", findMesh("taken-here"));
  removeMesh("taken-here");

  // 2. "Point at a different folder" must ASK for one, not re-infer the folder it just rejected.
  const noTrust = projectRoot("wiz-notrust");
  const recover = driver(["root", trustRoot, "openbroker", "anyway", true]);
  const recovered = await addWizard({ server: AUTH_LIVE }, noTrust, recover.io as never);
  const askedForFolder = recover.asked.filter((a) => a.kind === "text" && a.message.includes("Local folder"));
  check("the different-folder recovery actually prompts for a folder", askedForFolder.length === 1, recover.asked);
  check("…and does not loop back to the same dead end",
    recover.asked.filter((a) => a.message.includes("holds no credentials")).length === 1, recover.asked);
  check("…and the recovered registration lands on the folder that was named",
    recovered === true && findMesh("openbroker")?.root === trustRoot, findMesh("openbroker"));
  removeMesh("openbroker");

  // 3. A replacement is still VERIFIED — "replace" must not imply "skip the checks".
  //    Asserted where it can FAIL: replacing toward a broker that rejects these credentials must
  //    reach the failure prompt. Pointing it at a broker that accepts them would pass either way,
  //    which is no assertion at all — it would still be green if replace skipped verification.
  recordMesh({ space: "openbroker", server: LIVE, root: trustRoot, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  const replacing = driver(["replace", "cancel"]);
  const replacedOut = await addWizard({ space: "openbroker", server: AUTH_LIVE, root: trustRoot }, trustRoot, replacing.io as never);
  check("replacing a record still runs the checks (it is not a --force)",
    replacedOut === false && replacing.asked.some((a) => a.message.includes("The check did not pass")), replacing.asked);
  check("…and a declined replacement leaves the original record untouched",
    findMesh("openbroker")?.server === LIVE, findMesh("openbroker"));
  removeMesh("openbroker");

  // 4. An unreachable broker must not be read as "open" for a space this root holds trust for.
  const downAuth = driver(["anyway", "openbroker", true]);
  const downOut = await addWizard({ server: DEAD }, trustRoot, downAuth.io as never);
  check("a mesh registered while DOWN keeps the mode its trust implies, not open",
    downOut === true && findMesh("openbroker")?.mode === "auth", findMesh("openbroker"));
  removeMesh("openbroker");
  check("the broker's ENFORCEMENT is read from the broker, not assumed", (await probeEnforcement(LIVE)) === "open");
  check("…and a dead address is 'unreachable', never 'open'", (await probeEnforcement(DEAD)) === "unreachable");
  // (the "unreachable ⇒ not open" rule is asserted by DRIVING the wizard further down — asserting
  // `checkMode` alone here passed with the wizard's fallback deleted, which is no assertion at all)
  const candidates = spacesAtRoot(trustRoot);
  check("the space candidates a guided run offers come from trust on disk",
    candidates.ok && candidates.value.includes("openbroker"), candidates);
  // An auth dir that cannot be ENUMERATED is not an empty one: swallowing that error let the flag
  // form infer `open` for a root whose credentials merely could not be read.
  const unreadable = projectRoot("unreadable");
  writeFileSync(join(unreadable, ".cotal", "auth"), "not a directory");
  check("an unreadable auth dir is reported, never read as 'no accounts'", !spacesAtRoot(unreadable).ok, spacesAtRoot(unreadable));
  const blocked = await run(["add", "blind"], { server: LIVE, root: unreadable });
  check("…and the flag form exits non-zero rather than recording an open mesh",
    blocked.code === 1 && findMesh("blind") === undefined, blocked.out);
  check("checkEnforcement refuses auth-on-open", !checkEnforcement("auth", "open", LIVE, "x", root).ok);
  check("checkEnforcement refuses open-on-auth", !checkEnforcement("open", "auth", LIVE, "x", root).ok);
  check("checkEnforcement passes a matching pair", checkEnforcement("auth", "auth", LIVE, "x", root).ok && checkEnforcement("open", "open", LIVE, "x", root).ok);
  check("the shared URL rule is the one the wizard validates with", !checkServer("nats://alice:pw@h:1", "--server").ok && checkServer(LIVE, "--server").ok);
  check("the shared root rule is the one the wizard validates with", !checkRoot(join(bare, "a-file"), bare).ok && checkRoot(root, bare).ok);

  // ── surface ───────────────────────────────────────────────────────────────────────────────────
  const bogus = await run(["frobnicate"]);
  check("an unknown subcommand fails loud with the usage line", bogus.code === 1 && bogus.out.includes("unknown subcommand"), bogus.out);
  const empty = await run([]);
  check("an empty registry points at both ways to fill it", empty.out.includes("cotal up") && empty.out.includes("cotal meshes add"), empty.out);

  recordMesh({ space: "tabbed", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  // ── a record the shipped code cannot use is refused BY NAME, never rendered ───────────────────
  // The renderer pads m.server/mode to compute column widths, so a parseable record missing them
  // reached the listing and crashed it with "Cannot read properties of undefined (reading 'length')"
  // while `status` printed `undefined` columns. A SKIPPED record is no better: it is invisible to
  // `meshes` AND to `meshes rm`, so the operator can neither see it nor remove it by name.
  // loadMeshes refuses it instead, and the refusal names the file. Both cells assert the REASON,
  // not just the throw: an error naming any file would satisfy a bare "it threw".
  const brokenFile = join(home, "meshes", "space.broken.json");
  writeFileSync(brokenFile, JSON.stringify({ space: "broken", catalogSlug: "broken-tenant", root }));
  let loadError = "";
  try {
    loadMeshes();
  } catch (e) {
    loadError = (e as Error).message;
  }
  check("a record missing required fields refuses naming the file and the fields",
    loadError.includes(brokenFile) && loadError.includes("server") && loadError.includes("mode") && loadError.includes("ts"), loadError);
  // `run` only converts process.exit; loadMeshes throws before the command prints, and runCli is
  // what renders it as the operator's one ✗ line (verified against the shipped binary). Capture
  // the raw throw and assert it carries the named-file sentence, not a TypeError.
  let listingError = "";
  try {
    await run([]);
  } catch (e) {
    listingError = (e as Error).message;
  }
  check("the listing refuses naming the file instead of crashing on a TypeError",
    listingError.includes(brokenFile) && listingError.includes("not a usable mesh record")
      && !listingError.includes("Cannot read properties"), listingError);
  let rmError = "";
  try {
    await run(["rm", "tabbed"]);
  } catch (e) {
    rmError = (e as Error).message;
  }
  check("the registry refuses WHOLE while a malformed record is planted - even `rm` of a good record",
    rmError.includes(brokenFile) && existsSync(join(home, "meshes", `space.${Buffer.from("tabbed", "utf8").toString("hex")}.json`)), rmError);
  recordMesh({ space: "tabbed", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });
  writeFileSync(brokenFile, "{ not json");
  let parseError = "";
  try {
    loadMeshes();
  } catch (e) {
    parseError = (e as Error).message;
  }
  check("a registry file that does not parse refuses naming the file (no silent skip)",
    parseError.includes(brokenFile) && parseError.includes("does not parse"), parseError);
  writeFileSync(brokenFile, JSON.stringify({ space: "sideways", server: LIVE, root, mode: "sometimes", ts: new Date(0).toISOString() }));
  let modeError = "";
  try {
    loadMeshes();
  } catch (e) {
    modeError = (e as Error).message;
  }
  check("a record with a mode this build does not know refuses naming the file",
    modeError.includes(brokenFile) && modeError.includes("sometimes") && modeError.includes("auth, open, user"), modeError);
  rmSync(brokenFile);
  check("the registry is usable again once the damaged record is removed by hand",
    (await run([])).code === 0 && loadMeshes().some((m) => m.space === "tabbed"));
  removeMesh("tabbed");
  recordMesh({ space: "tabbed", server: LIVE, root, mode: "open", origin: "manual", ts: new Date(0).toISOString() });

  // ── storeDir shape (#2218) ──────────────────────────────────────────────────────────────────
  const absStoreDir = join(root, "custom-store");
  recordMesh({ space: "with-store", server: LIVE, root, mode: "open", origin: "manual", storeDir: absStoreDir, ts: new Date(0).toISOString() });
  check("a record with an absolute storeDir round-trips through loadMeshes", findMesh("with-store")?.storeDir === absStoreDir, findMesh("with-store"));
  removeMesh("with-store");
  writeFileSync(brokenFile, JSON.stringify({ space: "relative-store", server: LIVE, root, mode: "open", storeDir: "relative/path", ts: new Date(0).toISOString() }));
  let storeDirError = "";
  try {
    loadMeshes();
  } catch (e) {
    storeDirError = (e as Error).message;
  }
  check("a record with a relative storeDir refuses naming the file and storeDir",
    storeDirError.includes(brokenFile) && storeDirError.includes("storeDir") && storeDirError.includes("relative/path"), storeDirError);
  rmSync(brokenFile);

  // The kernel hands a completer the words AFTER the command name (`emitCommandCompletion`).
  check("completion offers the subcommands first", meshesComplete([""]).items.some((i) => i.value === "add"));
  check("completion offers registered spaces after `rm`", meshesComplete(["rm", ""]).items.some((i) => i.value === "tabbed"));
  check("completion offers the modes after `--mode`", meshesComplete(["add", "x", "--mode", ""]).items.map((i) => i.value).join() === "auth,open,user");
} finally {
  process.chdir(cwd);
  broker.kill("SIGKILL");
  authBroker.kill("SIGKILL");
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

console.log(`\nmeshes registry smoke: ${pass} checks passed`);
process.exit(0);
