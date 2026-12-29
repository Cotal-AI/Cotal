/**
 * LIVE: `cotal up` on a broker root that holds SEVERAL tenants must render `server.conf` from the
 * VALIDATED INVENTORY, not from the one space it was asked to boot.
 *
 * The MEMORY resolver is a whole-broker map, so the rendered config IS the tenant list. Rendering
 * only the booted space therefore does not "leave the others alone" - it EVICTS them: their accounts
 * are absent from the resolver, every cred minted under them is refused, and the eviction is silent
 * (the broker starts, the booted space works, nothing prints). This is the correctness gap under the
 * per-space lifecycle work: a `cotal up` for one tenant would undo the provisioning of every other.
 *
 * Driven through the REAL command, as a subprocess, against a REAL broker:
 *
 *  1. a root with two tenants (alpha, beta) under ONE broker trust chain, booted with
 *     `cotal up --space alpha`, renders BOTH accounts into `resolver_preload`.
 *  2. beta - the tenant this `up` never mentions - can still CONNECT to the broker that boot
 *     started. Text in a config file is not the claim; being trusted by the running server is.
 *  3. alpha connects too (the booted tenant is not traded away for the sibling).
 *  4. an UNREADABLE record in the account namespace REFUSES the boot, rather than rendering a
 *     config that silently drops whatever tenant it may have been.
 *  5. an authenticated foreground boot reaches delivery after slow connector reconciliation.
 *
 * Sandboxes COTAL_HOME under a scratch base with proven-clean `.cotal` ancestry; kills only its own
 * child. Needs `nats-server` on PATH.
 * Run: pnpm smoke:up-multi-space-render:live
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve as resolvePath } from "node:path";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { makeScratch, assertScratchHeld } from "../../../bin/smoke/_scratch.js";
import { freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { canonicalLocalProcessPath, DELIVERY_LOGFILE, MANAGER_LOGFILE, SEEDED_EXTENSIONS } from "@cotal-ai/workspace";

const scratch = makeScratch("cotal-up-multispace-");
const home = mkdtempSync(join(scratch, "home-"));
const root = mkdtempSync(join(scratch, "root-"));
// A run started from a session that is itself joined to a mesh inherits COTAL_* — a live
// credential path and broker URL — and the spawns below inherit this process env. Strip the
// inherited keys first, then point the children at this smoke's own sandbox.
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "xdg");
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

const { composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, mintCreds, newIdentity } = await import("@cotal-ai/core");
const { authDir, saveBrokerAuth, saveSpaceAccountAuth, spaceAccountPath } = await import("@cotal-ai/workspace");
const { userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
const { ensureCalloutAuth, ensurePinnedIdp } = await import("@cotal-ai/auth");

const WT = resolvePath(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
// The `.bin/tsx` shim runs the script in a second process and relays only SIGINT and SIGTERM, so a
// SIGKILL sent to it ends the wrapper and orphans the CLI. Loading tsx into node makes the child the
// CLI itself.
const TSX_IMPORT = import.meta.resolve("tsx");

let pass = 0;
const kids: ChildProcess[] = [];
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Start a FOREGROUND `cotal up` for one space and wait until its broker answers. */
function startUp(port: number, space: string): ChildProcess {
  const cp = spawn(process.execPath, ["--import", TSX_IMPORT, CLI, "up", "--space", space, "--server", `nats://127.0.0.1:${port}`], {
    cwd: root,
    stdio: ["ignore", "pipe", "pipe"],
  });
  kids.push(cp);
  let log = "";
  cp.stdout?.on("data", (b: Buffer) => { log += b.toString(); });
  cp.stderr?.on("data", (b: Buffer) => { log += b.toString(); });
  output.set(cp, () => log);
  return cp;
}
const output = new WeakMap<ChildProcess, () => string>();
const logOf = (cp: ChildProcess) => output.get(cp)?.() ?? "";

/** SIGTERM of the `up` child is not enough: its nats-server may still be reachable while
 *  delivery/manager teardown runs, and a kept `origin:up` record then makes the next `up`
 *  refuse occupancy instead of naming the unreadable account (CI shard 2/4, PR #1445). */
function killPidfiles(): void {
  const dir = join(root, ".cotal");
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).filter((n) => /^(nats|manager|delivery)\.([^.]+\.)?pid$/.test(n))) {
    const pid = Number.parseInt(readFileSync(join(dir, name), "utf8").trim(), 10);
    if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
}
async function stopBoot(cp: ChildProcess): Promise<void> {
  if (cp.exitCode === null) cp.kill("SIGTERM");
  await Promise.race([once(cp, "exit"), sleep(5_000)]);
  if (cp.exitCode === null) cp.kill("SIGKILL");
  killPidfiles();
  await sleep(300);
}

/** Can this cred reach the broker? The only question that matters about the rendered resolver. */
async function connects(port: number, creds: string): Promise<boolean> {
  try {
    const nc = await connect({
      servers: `nats://127.0.0.1:${port}`,
      authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
      maxReconnectAttempts: 0,
      timeout: 3_000,
    });
    await nc.close();
    return true;
  } catch {
    return false;
  }
}

async function foregroundAfterSlowSeed(): Promise<void> {
  const space = "slow-seed", root = realpathSync(mkdtempSync(join(scratch, "slow-root-")));
  const home = realpathSync(mkdtempSync(join(scratch, "slow-home-"))), xdg = join(home, "xdg");
  assertScratchHeld(root, "the slow seed project");
  const cli = join(WT, "bin", "dist", "cotal.js");
  const { version } = JSON.parse(readFileSync(join(WT, "bin", "package.json"), "utf8")) as { version: string };
  const seed = join(xdg, "cotal", "seed"), stamp = join(seed, "stamp.json");
  mkdirSync(seed, { recursive: true, mode: 0o700 });
  // All connectors were deliberately removed and the version stamp needs to be written again.
  // This still runs the real reconcile, without making the smoke depend on npm downloads.
  writeFileSync(join(seed, "authority.json"), JSON.stringify({ everSeeded: Object.keys(SEEDED_EXTENSIONS) }));
  writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }));
  const clock = join(home, "seed-clock.cjs");
  // Start the CLI clock 310 seconds behind and restore it at the real seed commit. NATS keeps
  // wall time, so a provisioner minted before reconciliation is expired when it reaches NATS.
  writeFileSync(clock, `if (process.argv[2] === "up") {
    const fs = require("node:fs");
    const now = Date.now.bind(Date), rename = fs.renameSync;
    Date.now = () => now() - 310_000;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(stamp)}) {
        Date.now = now;
        fs.renameSync = rename;
        require("node:module").syncBuiltinESMExports();
      }
    };
    require("node:module").syncBuiltinESMExports();
  }`);
  const server = `nats://127.0.0.1:${await freePort()}`;
  // Broker-only startup skips reconciliation, so it cannot exercise the delayed-mint path.
  const child = spawn(process.execPath, ["--require", clock, cli, "up", "--server", server, "--space", space, "--foreground"], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, USERPROFILE: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, COTAL_SKIP_CONNECTOR_SEED: "0", COTAL_ALLOW_CHECKOUT_SEED: "1", COTAL_TELEMETRY: "off" },
  });
  let log = "";
  for (const output of [child.stdout, child.stderr]) output.setEncoding("utf8").on("data", (chunk: string) => { log += chunk; });
  const daemonLog = (file: string): string => {
    const path = canonicalLocalProcessPath(file, { root, space });
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  try {
    const deadline = Date.now() + 60_000;
    while (child.exitCode === null && child.signalCode === null && !daemonLog(MANAGER_LOGFILE).includes("manager up") && Date.now() < deadline) await sleep(100);
    const delivery = daemonLog(DELIVERY_LOGFILE), manager = daemonLog(MANAGER_LOGFILE);
    ok("foreground boot after slow reconciliation starts authenticated delivery and its manager",
      child.exitCode === null && child.signalCode === null && existsSync(stamp) && delivery.includes(`delivery daemon up (space ${space})`) && manager.includes("manager up") && !log.includes("Authorization Violation"),
      { seedCommitted: existsSync(stamp), exit: child.exitCode, signal: child.signalCode, foreground: log.slice(-4000), delivery: delivery.slice(-1000), manager: manager.slice(-1000) });
  } finally {
    await killAndAwaitExit(child);
  }
}

try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "up multi-space render fixture");

  // ONE broker trust chain, TWO tenants - the shape `cotal space add` will produce, built here
  // directly because that verb does not exist yet.
  const broker = await createBrokerAuth("multi");
  saveBrokerAuth(authDir(root), broker);
  const alpha = await createSpaceAccountAuth(broker, "alpha");
  const beta = await createSpaceAccountAuth(broker, "beta");
  for (const acct of [alpha, beta]) saveSpaceAccountAuth(authDir(root), acct);
  const betaCreds = await mintCreds(composeSpaceAuth(broker, beta), newIdentity(), "provisioner");
  const alphaCreds = await mintCreds(composeSpaceAuth(broker, alpha), newIdentity(), "provisioner");

  console.log("1) `cotal up --space alpha` renders every tenant the auth dir holds");
  const port = await freePort();
  const child = startUp(port, "alpha");
  const confPath = join(authDir(root), "server.conf");
  let conf = "";
  for (let i = 0; i < 200 && !(await connects(port, alphaCreds)); i++) {
    if (child.exitCode !== null) break;
    await sleep(150);
  }
  ok("the booted broker answers", await connects(port, alphaCreds), logOf(child).slice(-1500));
  conf = readFileSync(confPath, "utf8");
  ok("server.conf preloads the BOOTED tenant's account", conf.includes(alpha.account.pub));
  ok("server.conf preloads the SIBLING tenant's account (not evicted by a boot that never named it)",
    conf.includes(beta.account.pub), conf.split("resolver_preload")[1]?.slice(0, 400));

  console.log("\n2) the sibling is trusted by the RUNNING broker, not merely present in the file");
  ok("a cred minted under beta connects to the broker alpha's `up` started", await connects(port, betaCreds));
  ok("…and alpha still connects (the sibling was not traded for the booted tenant)", await connects(port, alphaCreds));

  await stopBoot(child);
  for (let i = 0; i < 50 && await connects(port, alphaCreds); i++) await sleep(100);
  ok("the first broker is gone before the unreadable-record boot", !(await connects(port, alphaCreds)));

  console.log("\n3) an unreadable account record REFUSES the boot (never a silently narrowed resolver)");
  const corrupt = spaceAccountPath(authDir(root), "delta");
  writeFileSync(corrupt, JSON.stringify({ space: "delta" })); // no account material
  const before = readFileSync(confPath, "utf8");
  const port2 = await freePort();
  const refused = startUp(port2, "alpha");
  await Promise.race([once(refused, "exit"), sleep(60_000)]);
  ok("the boot exited non-zero", refused.exitCode !== 0, { code: refused.exitCode });
  ok("…and left the previous config untouched (no partially-rendered tenant list)",
    readFileSync(confPath, "utf8") === before);
  ok("…naming the unreadable record and why it refuses", logOf(refused).includes(`account records are not all readable (${basename(corrupt)}), so `), logOf(refused).slice(-600));
  rmSync(corrupt);

  console.log("\n4) a second boot keeps every persisted sibling callout account");
  const siblingCallouts = [];
  for (const acct of [beta, await createSpaceAccountAuth(broker, "gamma")]) {
    if (acct.space === "gamma") saveSpaceAccountAuth(authDir(root), acct);
    ensurePinnedIdp(userAuthStateDir(root, acct.space), "http://127.0.0.1:12345/api/auth");
    siblingCallouts.push(await ensureCalloutAuth(workspaceSecretStore(root), {
      space: acct.space, operatorSeed: broker.operator.seed, accountPub: acct.account.pub,
    }));
  }
  const second = startUp(port, "alpha");
  for (let i = 0; i < 200 && !(await connects(port, alphaCreds)); i++) {
    if (second.exitCode !== null) break;
    await sleep(150);
  }
  ok("the second broker answers", await connects(port, alphaCreds), logOf(second).slice(-1500));
  const secondConf = readFileSync(confPath, "utf8");
  ok("the second render preloads EVERY sibling callout account",
    siblingCallouts.every(({ account }) => secondConf.includes(`${account.pub}: ${account.jwt}`)));
  await stopBoot(second);

  await foregroundAfterSlowSeed();

  console.log(`\nUP MULTI-SPACE RENDER SMOKE OK ✅  (${pass} passed)`);
} catch (e) {
  console.error("  ✗ FAIL:", (e as Error).message);
  process.exitCode = 1;
} finally {
  for (const cp of kids) if (cp.exitCode === null) cp.kill("SIGKILL");
  await sleep(500);
  // Every runtime record this root holds, whatever space each belongs to. The records are
  // space-keyed now (`manager.<hex>.pid`), and a teardown running after a failure cannot assume
  // which spaces got as far as writing one, so it matches the SHAPE rather than a fixed name list.
  // The pre-segmentation root-scoped spelling matches too, so a root an older build left behind is
  // still swept.
  killPidfiles();
  rmSync(scratch, { recursive: true, force: true });
}
