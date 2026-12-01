/**
 * LIVE PROBE (F-d1): `cotal up --restore` must reach its listener-bind boundary, and its re-entry
 * must complete, while the process holds the root maintenance lock.
 *
 * The other half of the corner the P2 lock hand-off opened, and the more severe half. `up --restore`
 * re-enters `up()` for the commit pass, and since P2 that re-entry always holds `startupLock`. The
 * restore-side journal writers in lib/restore.ts took no lock parameter and self-acquired, so they
 * refused against a lock this same process already owned: the lock is not reentrant, and it cannot
 * stale-reap its way out because the recorded owner is alive — it is us. The FIRST of them to fire
 * is `bindPreparedRestoreListener`, so the restore died before any of the later seams, and the
 * command did not run at all.
 *
 * The sibling probe (up-adopt-resume-lock:live) covers the adopt paths. Neither covers the other:
 * that one enters through a resume with no artifact and would stay green through this break.
 *
 * Driven through the REAL command, as a subprocess, against a REAL broker:
 *
 *  1. CONTROL - reach an interrupted restore: boot, cut with state preserved, take a registry
 *     artifact. Without all three the restore below has nothing to restore FROM, and a red would be
 *     the fixture failing rather than the subject.
 *  2. SUBJECT A - the first `up --restore` reaches the listener-bind boundary (exit 86). This is the
 *     regression itself: it exited 1 on a maintenance-lock refusal, which is asserted against BY
 *     NAME, because a bare non-zero check would report this finding for an unrelated failure.
 *  3. CONTROL - that pass left `commit-intent` with a bound listener still ALIVE, the precondition
 *     for the re-entry to take the resume branch rather than start over.
 *  4. SUBJECT B - the restore re-entry completes (exit 0) under that same inherited lock.
 *  5. SUBJECT C - the mesh record that re-entry writes for the listener it adopted keeps the attach
 *     host, the session ceiling and the store cap the restored broker runs with (#3977).
 *
 * Sandboxes COTAL_HOME under a scratch base with proven-clean `.cotal` ancestry; kills only its own
 * children. Needs `nats-server` on PATH.
 * Run: pnpm smoke:up-restore-reentry:live
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { makeScratch, assertScratchHeld } from "../../../bin/smoke/_scratch.js";

const scratch = makeScratch("cotal-up-restore-reentry-");
const home = mkdtempSync(join(scratch, "home-"));
const root = mkdtempSync(join(scratch, "root-"));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
process.env.COTAL_HOME = home;

const WT = resolvePath(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX = join(WT, "node_modules", ".bin", "tsx");
const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
const prepareIntentPath = join(root, ".cotal", "maintenance", "v1", "prepare-intent.json");
const artifact = join(root, "registry-backup");
const coreDist = join(WT, "packages", "core", "dist", "index.js");
const openConfPath = join(root, ".cotal", "server-open.conf");
// Roomy enough for the fixture's real writes; what is under test is that the record keeps it.
const CAP = 17179869184;
const RESTORE_CAP = CAP * 2;
const recorded = (space: string): { attachHost?: unknown; maxSessions?: unknown; maxFileStore?: unknown } | undefined => {
  const dir = join(home, "meshes");
  for (const f of existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".json")) : []) {
    const entry = JSON.parse(readFileSync(join(dir, f), "utf8")) as { space?: string; attachHost?: unknown; maxSessions?: unknown; maxFileStore?: unknown };
    if (entry.space === space) return entry;
  }
  return undefined;
};

// A bare unmanaged endpoint the manager did not spawn: the ten-line idle-endpoint shape from
// console-control.smoke.ts (:68-78), copied because that suite does not export it. It registers
// presence on the mesh with the manager's own env and idles until killed.
const UNMANAGED_CHILD = [
  "const{pathToFileURL}=require('node:url');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,",
  "channels:[],consume:false,registerPresence:true,watchPresence:false,",
  "card:{name:process.env.COTAL_NAME,kind:'agent',role:'worker'}});",
  "ep.on('error',()=>{});await ep.start();setInterval(()=>{},1000);});",
].join("");

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * The ambient environment with every `COTAL_` key stripped, then this smoke's own sandbox put back.
 *
 * A suite can be run from a mesh-joined session, and that environment carries a live credential path
 * and a live broker URL. The child here is the real `cotal` CLI, which DOES read connection material,
 * so spreading `process.env` in unfiltered points it at the CALLER's mesh instead of this sandbox —
 * and it would pass while doing it, which is the failure mode worth naming: not a red, a false green.
 * Strip first, then re-add the one variable the children are meant to see.
 * Enforced by bin/smoke/suite-ambient-env.smoke.ts.
 */
const baseEnv = (() => {
  const copy = { ...process.env };
  for (const key of Object.keys(copy)) if (key.startsWith("COTAL_")) delete copy[key];
  return { ...copy, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
})();

/** Blocking `cotal <args>`, the way an operator runs it. */
function runSync(args: string[], extraEnv: Record<string, string> = {}) {
  const options = {
    cwd: root,
    env: { ...baseEnv, ...extraEnv },
    encoding: "utf8" as const,
    timeout: 240_000,
  };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(TSX, [CLI, ...args], options);
}

const tail = (r: { stdout?: string; stderr?: string }) => `${r.stdout ?? ""}${r.stderr ?? ""}`;

type Journal = { state?: string; listenerProof?: { processOwner?: { pid?: number } } };
const journal = (): Journal =>
  existsSync(journalPath) ? (JSON.parse(readFileSync(journalPath, "utf8")) as Journal) : {};

const alive = (pid: number | undefined): boolean => {
  if (!Number.isInteger(pid) || (pid ?? 0) <= 0) return false;
  try { process.kill(pid as number, 0); return true; } catch { return false; }
};

try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "up restore re-entry fixture");

  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const space = "restore_alpha";

  console.log("1) CONTROL: a preserved mesh and an artifact to restore from");
  const first = runSync(["up", "--detach", "--open", "--server", server, "--space", space, "--host", "127.0.0.1", "--max-sessions", "7", "--max-file-store", String(CAP)]);
  ok("the ordinary boot exited 0", first.status === 0, tail(first).slice(-1200));

  // The cut describes the manager over the ep rails, so it must not be taken until the manager has
  // finished registering there. `up --detach` returns ~2s BEFORE that registration lands (measured,
  // 3/3 on an idle box), and a describe issued into the gap can miss the registration and then wait
  // out its whole 10s deadline rather than retry - a refusal reproduced 1-in-4 with no load at all.
  // A registry write is the cheapest question that only answers once the manager is there. A rail
  // that never answers is a broken fixture, not the residual, so this waits rather than reporting
  // the cut's refusal as the finding.
  let railsUp = false;
  for (let i = 0; i < 30 && !railsUp; i++) {
    if (runSync(["channel", "set", "railprobe", "--desc", "rails", "--space", space]).status === 0) railsUp = true;
    else await sleep(5_000);
  }
  ok("the manager answers on the ep rails before the cut", railsUp);

  console.log("\n1b) SUBJECT: a live unmanaged endpoint refuses the cut, then leaves the manager unfenced");
  const unmanaged = spawn(process.execPath, ["-e", UNMANAGED_CHILD], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", CORE_DIST: coreDist, COTAL_SPACE: space, COTAL_SERVERS: server, COTAL_NAME: "bystander" },
    stdio: "ignore",
    detached: true,
  });
  unmanaged.unref();
  const { readPresenceWithoutConsumer } = await import("../src/commands/down.js");
  let onRoster = false;
  for (let i = 0; i < 30 && !onRoster; i++) {
    const observed = await readPresenceWithoutConsumer(space, server);
    if (observed.roster.some((presence) => presence.card.name === "bystander")) onRoster = true;
    else await sleep(1_000);
  }
  ok("the unmanaged endpoint reaches the roster", onRoster);

  const refused = runSync(["down", "--preserve-state"]);
  const refusedLog = tail(refused);
  ok("a live unmanaged endpoint refuses the cut before any child stops",
    refused.status !== 0 && /cannot preserve while unmanaged endpoints are live: bystander/.test(refusedLog),
    { status: refused.status, log: refusedLog.slice(-1200) });

  const psAfterRefusal = runSync(["ps", "--space", space, "--server", server]);
  ok("a refused prepare leaves the manager answering ps, not fenced",
    psAfterRefusal.status === 0 && !/preserving mode/.test(tail(psAfterRefusal)),
    { status: psAfterRefusal.status, log: tail(psAfterRefusal).slice(-1200) });

  ok("a refused prepare clears its intent", !existsSync(prepareIntentPath));

  if (unmanaged.pid) try { process.kill(unmanaged.pid, "SIGKILL"); } catch { /* already gone */ }
  let offRoster = false;
  for (let i = 0; i < 30 && !offRoster; i++) {
    const observed = await readPresenceWithoutConsumer(space, server);
    if (!observed.roster.some((presence) => presence.card.name === "bystander")) offRoster = true;
    else await sleep(1_000);
  }
  ok("the unmanaged endpoint leaves the roster once killed", offRoster);

  const cut = runSync(["down", "--preserve-state"]);
  ok("the cut exited 0", cut.status === 0, tail(cut).slice(-1200));
  const launcher = /^\s{2}(.+) <command> \[options\]$/m.exec(runSync([]).stdout)?.[1];
  mkdirSync(join(root, "private store"));
  for (const target of ["store", "all"]) {
    for (const storeFlag of [[], ["--store-dir", "./private store/../.cotal/nats"]]) {
      const clean = runSync(["clean", target, "--dry-run", ...storeFlag]);
      const text = tail(clean);
      ok(`preservation refuses the ${target} preview and names another preview${storeFlag.length ? " of the same quoted path" : ""}`,
        clean.status === 2 && text.includes("LIFECYCLE_BLOCKED") && !text.includes("--force")
          && text.includes(`clean ${target}${storeFlag.length ? " --store-dir './private store/../.cotal/nats'" : ""} --dry-run\` again`), text);
    }
  }
  ok("the refused previews left the preserved cut ready", journal().state === "ready");
  const store = join(root, ".cotal", "nats"), savedStore = join(root, "saved-store");
  const readyJournal = readFileSync(journalPath);
  const readyStore = lstatSync(store, { bigint: true });
  for (const [target, mode, cleanTarget] of [["store", "--yes", "store"], ["space", "--dry-run", "all"]] as const) {
    const reset = runSync(["reset", target, space, mode, "--plain"]);
    const text = tail(reset);
    ok(`reset ${target} ${mode} names the resume, stop and matching cleanup preview from the project root`,
      reset.status === 2 && text.includes("LIFECYCLE_BLOCKED") && text.includes(`from ${root}`)
        && text.includes("resume the preserved store with `cotal up`") && text.includes("stop it without preserving with `cotal down --yes`")
        && text.includes(`cotal clean ${cleanTarget} --dry-run`) && !/restore recovery|fallback cleanup|--force/.test(text), text);
  }
  const afterReset = lstatSync(store, { bigint: true });
  ok("both refused resets leave the ready journal and store identity unchanged",
    readyJournal.equals(readFileSync(journalPath)) && readyStore.dev === afterReset.dev && readyStore.ino === afterReset.ino);
  renameSync(store, savedStore);
  try {
    const missing = runSync(["status", "--space", space, "--plain"]);
    const next = missing.stdout.split("\nNext\n")[1] ?? "";
    ok("status gives missing-store recovery in Next instead of ordinary restart advice",
      missing.status === 0 && launcher !== undefined && next.includes(`the preserved store recorded at ${store} is missing`) && next.includes(`\`${launcher} backup restore <dir> --accept-missing-source\``) && !next.includes(`${launcher} up`), tail(missing).slice(-1800));
    const json = runSync(["status", "--space", space, "--json"]);
    const { result } = JSON.parse(json.stdout) as { result?: { maintenance?: { state?: string; next?: string }; hints?: string[] } };
    const maintenance = result?.maintenance;
    ok("status JSON keeps the existing maintenance report and recovery hint without a sourceMissing key",
      json.status === 0 && maintenance?.state === "ready" && maintenance.next?.includes(`the preserved store recorded at ${store} is missing`) === true
        && result?.hints?.[0] === maintenance.next && !/"sourceMissing"\s*:/.test(json.stdout), tail(json).slice(-2400));
    const blocked = runSync(["up"]);
    ok("up refuses to resume the missing store without starting anything", blocked.status === 2 && tail(blocked).includes("TARGET_NOT_FOUND") && tail(blocked).includes("nothing was started"), tail(blocked).slice(-1200));
  } finally { renameSync(savedStore, store); }
  const restoredStatus = runSync(["status", "--space", space, "--plain"]);
  ok("after the original store is returned, status offers a normal resume again",
    restoredStatus.status === 0 && launcher !== undefined && restoredStatus.stdout.includes(`or resume with bare \`${launcher} up\``) && !restoredStatus.stdout.includes("--accept-missing-source"), tail(restoredStatus).slice(-1800));
  const made = runSync(["backup", "create", artifact, "--only", "registry"]);
  ok("the registry backup exited 0", made.status === 0, tail(made).slice(-1200));

  const before = readFileSync(journalPath);
  const brokerOnly = runSync(["up", "--foreground", "--no-manager", "--open", "--space", space, "--server", server]);
  ok("broker-only startup reports a lifecycle refusal and leaves the preserved cut untouched",
    brokerOnly.status === 2 && tail(brokerOnly).includes("LIFECYCLE_BLOCKED") && tail(brokerOnly).includes("a maintenance attempt to recover") &&
    readFileSync(journalPath).equals(before), tail(brokerOnly));
  const identity = lstatSync(store, { bigint: true });
  const attempts = join(root, ".cotal", "maintenance", "attempts");
  const staging = () => JSON.stringify(existsSync(attempts) ? readdirSync(attempts).sort() : null);
  const stagedBefore = staging();
  for (const [flags, message, code] of [
    [["--no-manager"], /--no-manager cannot be combined with --restore: the restore needs a manager/, 1],
    [["--no-manager", "--runtime", "pty"], /--no-manager cannot be combined with --restore/, 1],
    [["--restore-only", "full"], /--restore-only takes registry/, 1],
    [["--file", "cotal.yaml"], /--restore cannot be combined with --file/, 1],
    [["--channels", "channels.json"], /--restore cannot be combined with --file/, 1],
    [["--rotate-sys"], /--restore cannot be combined with --rotate-sys/, 1],
    [["--auth-timeout", "2"], /--auth-timeout cannot be combined with --restore/, 1],
    [["--max-payload", "1048576"], /--max-payload cannot be combined with --restore/, 1],
    [["--account-resolver", "full"], /--account-resolver cannot be combined with --restore/, 1],
    [["--recreate-membership-store"], /--recreate-membership-store cannot be combined with --restore/, 1],
    [["--recreate-issued-stores", "rescue"], /--recreate-issued-stores cannot be combined with --restore/, 1],
    [["--manager-name", "backup-manager"], /--manager-name.*cannot be combined with --restore/, 1],
    [["--seat-cap", "5"], /--seat-cap.*cannot be combined with --restore/, 1],
    [["--space", "wrong-space"], /--space .* does not match the preserved space/, 1],
    [["--user-auth"], /--user-auth conflicts with the preserved auth mode/, 1],
    [["--logfile-size-limit", "0"], /--logfile-size-limit must be a positive integer/, 1],
    [["--logfile-max-num", "2"], /--logfile-max-num require --log-file/, 1],
    [["--host", "127.0.0.2"], /--host .* and --server .* name different addresses/, 1],
    [["--server", server.replace("nats:", "tls:")], /no TLS certificate and key are configured/, 1],
    [["--service-endpoints"], /--service-endpoints can only be used with user auth/, 1],
    [["--exchange-public-port", "43033"], /--exchange-public-port can only be used with user auth/, 1],
    [["--runtime", "missing-restore-runtime"], /runtime did not pass preflight/, 2],
    [["--json"], /retained native launcher, which has no structured or plain receipt/, 2],
    [["--json", "--space", space], /retained native launcher, which has no structured or plain receipt/, 2],
    [["--plain"], /retained native launcher, which has no structured or plain receipt/, 2],
  ] as const) {
    const result = runSync(["up", "--restore", artifact, "--detach", ...flags]);
    if (flags[0] === "--json") {
      const refusal = JSON.parse(result.stdout);
      ok("the restore refusal names the preserved space and project root", refusal.target?.space === space && refusal.target?.root === root && refusal.error?.code === "UNSUPPORTED", refusal.target);
      ok("the JSON remedy keeps the restore in its original project", refusal.error.remedy === "repeat the original restore from the same working directory, removing only --json", refusal.error.remedy);
    } else if (flags[0] === "--plain") {
      ok("the plain remedy drops only the plain output flag", tail(result).includes("repeat the original restore from the same working directory, removing only --plain") && !tail(result).includes("fresh prepared root"));
    }
    const after = lstatSync(store, { bigint: true });
    ok(`${flags.join(" ")} refuses with the preserved store and ready journal untouched`,
      result.status === code && message.test(tail(result)) && readFileSync(journalPath).equals(before)
        && journal().state === "ready" && identity.dev === after.dev && identity.ino === after.ino && staging() === stagedBefore,
      { status: result.status, log: tail(result).slice(0, 1000), state: journal().state });
  }

  console.log("\n2) SUBJECT A: the first `up --restore` reaches the listener-bind boundary");
  const restore = runSync(
    ["up", "--restore", artifact, "--detach", "--server", server, "--space", space, "--max-file-store", String(RESTORE_CAP)],
    { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" },
  );
  const restoreLog = tail(restore);
  ok("the restore did not fail on a maintenance-lock refusal",
    !/held by a live owner|holds this root|recovery is already in progress|maintenance lock/i.test(restoreLog),
    { status: restore.status, log: restoreLog.slice(-2000) });
  ok("the restore stopped at the listener-bind boundary (exit 86)", restore.status === 86,
    { status: restore.status, log: restoreLog.slice(-2000) });

  await sleep(1500);
  console.log("\n3) CONTROL: it left commit intent with a LIVE bound listener");
  const intent = journal();
  ok("the journal is `commit-intent`", intent.state === "commit-intent", intent.state);
  const boundPid = intent.listenerProof?.processOwner?.pid;
  ok("…and its bound listener is ALIVE (the re-entry precondition)", alive(boundPid), { boundPid });
  const jetstream = existsSync(openConfPath) ? readFileSync(openConfPath, "utf8").split("\n").filter((l) => l.startsWith("jetstream")).join("\n") : "";
  ok("…and that listener runs with the explicit replacement cap", jetstream.includes(`max_file_store: ${RESTORE_CAP}`), jetstream);

  console.log("\n4) SUBJECT B: the restore RE-ENTRY completes under the inherited lock");
  const recovered = runSync(["up", "--detach", "--server", server, "--space", space]);
  const log = tail(recovered);
  ok("the re-entry did not fail on a maintenance-lock refusal",
    !/held by a live owner|holds this root|recovery is already in progress|maintenance lock/i.test(log),
    { status: recovered.status, log: log.slice(-2000) });
  ok("the restore re-entry exited 0", recovered.status === 0, { status: recovered.status, log: log.slice(-2000) });

  console.log("\n5) SUBJECT C: the adopted listener's mesh record keeps what that broker runs with");
  const adopted = recorded(space);
  ok("the adopted record keeps the attach host and the session ceiling",
    adopted?.attachHost === "127.0.0.1" && adopted.maxSessions === 7, adopted);
  ok("…and the store cap the restored broker runs with", adopted?.maxFileStore === RESTORE_CAP, adopted);

  runSync(["down", "--yes"]);
  console.log(`\nUP RESTORE RE-ENTRY SMOKE OK ✅  (${pass} passed)`);
} catch (e) {
  console.error("  ✗ FAIL:", (e as Error).message);
  process.exitCode = 1;
} finally {
  try { runSync(["down", "--yes"]); } catch { /* best effort */ }
  await sleep(500);
  // Every runtime record this root holds, whatever space each belongs to. The records are
  // space-keyed now (`manager.<hex>.pid`), and a teardown running after a failure cannot assume
  // which spaces got as far as writing one, so it matches the SHAPE rather than a fixed name list.
  // The pre-segmentation root-scoped spelling matches too, so a root an older build left behind is
  // still swept.
  for (const name of readdirSync(join(root, ".cotal")).filter((n) => /^(nats|manager|delivery)\.([^.]+\.)?pid$/.test(n))) {
    const pid = Number.parseInt(readFileSync(join(root, ".cotal", name), "utf8").trim(), 10);
    if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  rmSync(scratch, { recursive: true, force: true });
}
