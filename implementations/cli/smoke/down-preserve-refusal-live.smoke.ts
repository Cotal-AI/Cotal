/**
 * LIVE PROBE (#4510): a refused `down --preserve-state` leaves the delivery daemon running.
 *
 * The cut stops the delivery daemon as its Plane 3 fence BEFORE it asks the manager for the
 * inventory, and the live-unmanaged-endpoint check runs after that. The refusal's catch aborted the
 * manager's fence and cleared the intent, and its comment promised "a running, unfenced mesh" - but
 * it never started the daemon it had stopped, so the mesh it left could not spawn, retire or join
 * until the next `cotal up`. `cotal status` read "Delivery responder: NOT BOUND". The refusal was
 * also a bare Error, reported as an unknown outcome with no next step.
 *
 * Driven through the REAL command, as a subprocess, against a REAL static-auth broker (the
 * sibling probe in up-restore-reentry-live boots `--open`, where no delivery daemon exists, so it
 * cannot see this):
 *
 *  1. CONTROL - boot a static-auth stack and prove its delivery daemon is running.
 *  2. CONTROL - an endpoint the manager did not spawn joins the roster with its own minted creds.
 *  3. SUBJECT - the cut refuses as a classified refusal (exit 2, a Next line, no unknown outcome),
 *     the manager answers `ps` unfenced, and the delivery daemon is running again.
 *  4. SUBJECT - a retry of a cut-intent journal over a checkpoints folder that is not this cut's own
 *     capture is refused as LIFECYCLE_BLOCKED before anything stops. Six things are read before the
 *     retry and again after it, and each must be equal: the journal bytes, the prepare intent, the
 *     commit intent (absent in both), the manager's fence state and attempt (its own `status` reply),
 *     whether the delivery daemon runs, and the pid of every local process (from the product's own
 *     pid records, never from /proc). The retry makes no stop. The six are read and compared before
 *     the exit code, so a retry that stops the stack fails on what it changed. The foreign folder is
 *     intact. Every claim of the stage runs and prints, so a failure names all of them. The refusal's
 *     whole sentence is graded by equality. After the retry `ps` exits 4 with a partial census: the
 *     manager stays fenced for the known attempt and refuses its list, and `ps` says so. That is the
 *     manager's state read through `ps --json`, and not presence: `ps` reads presence only when no
 *     manager answers.
 *     The journal is written with the workspace's own writers over the inventory the real manager
 *     prepared for a known attempt, since the retry compares the manager's re-prepared inventory
 *     byte for byte with the journaled one. No exit hook is used. This stage does not drive the
 *     retry over this cut's own complete capture to completion: that half is a cell of
 *     capture-destination-preflight.smoke.ts at function level, and a stack-level run of it needs
 *     a cut that reaches the capture (down-preserve.ts:473).
 *
 * Sandboxes COTAL_HOME under a scratch base with proven-clean `.cotal` ancestry; kills only its own
 * children. Needs `nats-server` on PATH. Run: pnpm smoke:down-preserve-refusal:live
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";
import { CotalEndpoint, mintCreds, mintLifecycleUid, newIdentity, provisionAgent } from "@cotal-ai/core";
import {
  acquireMaintenanceLock, beginMaintenanceCut, getSpaceAuth, loadMeshes, maintenanceResumeVersion, readMaintenanceJournal, readPreservationCommitIntent, readPreservationPrepareIntent,
  releaseMaintenanceLock, resolveControlTarget, seatCheckpointDir, workspaceSecretStore, writeMaintenanceResumeDocument, type JsonValue, type MeshEntry,
} from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { makeScratch, assertScratchHeld } from "../../../bin/smoke/_scratch.js";
import { cliControl } from "../src/lib/control.js";

const scratch = makeScratch("cotal-down-preserve-refusal-");
const home = mkdtempSync(join(scratch, "home-"));
const root = mkdtempSync(join(scratch, "root-"));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
process.env.COTAL_HOME = home;

const WT = resolvePath(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX = join(WT, "node_modules", ".bin", "tsx");
const coreDist = join(WT, "packages", "core", "dist", "index.js");

// An endpoint the manager did not spawn: the idle-endpoint shape from up-restore-reentry-live, with
// the creds this smoke minted for it (a static-auth broker admits nothing bare).
const UNMANAGED_CHILD = [
  "const{pathToFileURL}=require('node:url');const{readFileSync}=require('node:fs');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,",
  "creds:readFileSync(process.env.CREDS_FILE,'utf8'),lifecycleUid:process.env.LIFECYCLE_UID,",
  "channels:[],consume:false,registerPresence:true,watchPresence:false,",
  "card:{id:process.env.CARD_ID,name:process.env.COTAL_NAME,kind:'agent',role:'worker'}});",
  "ep.on('error',()=>{});await ep.start();setInterval(()=>{},1000);});",
].join("");

let pass = 0;
/** A failed check prints closed words, numbers and booleans. A string longer than a word is a child's output or a file's content, so it is replaced by its length. */
const fixedWords = (value: unknown): unknown => {
  if (typeof value === "string") return value.length <= 40 && /^[A-Za-z0-9_:.-]+$/.test(value) ? value : `a string of ${value.length} characters`;
  if (Array.isArray(value)) return value.map(fixedWords);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, member]) => [key, fixedWords(member)]));
  return value;
};
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(fixedWords(extra))}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The ambient environment with every `COTAL_` key stripped, then this smoke's own sandbox put back
 *  (see up-restore-reentry-live for why: the child is the real CLI, and a caller's live mesh would
 *  otherwise pass as this sandbox). Enforced by bin/smoke/suite-ambient-env.smoke.ts. */
const baseEnv = (() => {
  const copy = { ...process.env };
  for (const key of Object.keys(copy)) if (key.startsWith("COTAL_")) delete copy[key];
  return { ...copy, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1" };
})();

/** Blocking `cotal <args>`, the way an operator runs it. */
function runSync(args: string[], extraEnv: Record<string, string> = {}) {
  const options = { cwd: root, env: { ...baseEnv, ...extraEnv }, encoding: "utf8" as const, timeout: 240_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(TSX, [CLI, ...args], options);
}
const tail = (r: { stdout?: string; stderr?: string }) => `${r.stdout ?? ""}${r.stderr ?? ""}`;
/** The manager's fence, as one word, read the one way this suite reads it. The manager serves `status` through a gate that refuses a manager in `preserving` mode (manager.ts:1458-1461), and the
 *  refusal carries a closed code (controlReplyFrom copies the envelope's error.code, endpoint-envelope.ts:150-153). A manager that answers reads `answering`; a refused one reads its code, or
 *  `no-code`. The code `unavailable` alone does not name the preserving state: beginLifecycle refuses for four causes in one condition (a stopping manager, service controls in progress, a
 *  preserving or preserved manager, a manager waiting for resume; manager.ts:1148) and serveGated maps all four to `unavailable` with no detail (manager.ts:1443). The fixture excludes the other
 *  three, so a cell that has built its own state reads `unavailable` as the fence. This is the read code plus fixture. */
const fenceWord = async (target: { space: string; server: string; auth: Parameters<typeof askManager>[5] }): Promise<string> => {
  // The op is `managerStatus`, the manager's own status. The op `status` is the per-agent read: it maps to `inspect`, wants a name, and is refused as bad-request before anything is sent (control/manager.ts:90-104, :160-163).
  const reply = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "any", 15_000);
  return reply.ok ? "answering" : /^[a-z-]{1,24}$/.test(reply.code ?? "") ? reply.code! : "no-code";
};
/** What a failed check prints about a child: its exit status as a number. The child's output is read by the checks and never printed, since it can carry paths, names and journal content. */
const said = (r: { status: number | null }) => ({ status: r.status });

let bystander: ReturnType<typeof spawn> | undefined;
try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "down preserve refusal fixture");
  // The in-process reads below (the folder's creds, the delivery record) resolve the root from cwd,
  // as the command does.
  process.chdir(root);
  const { deliveryUp } = await import("../src/lib/delivery-proc.js");
  const { readPresenceWithoutConsumer } = await import("../src/commands/down.js");

  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  const space = "preserve_alpha";

  console.log("1) CONTROL: a static-auth stack with its delivery daemon running");
  const first = runSync(["up", "--detach", "--server", server, "--space", space]);
  ok("the static-auth boot exited 0", first.status === 0, said(first));
  let railsUp = false;
  for (let i = 0; i < 30 && !railsUp; i++) {
    if (runSync(["channel", "set", "railprobe", "--desc", "rails", "--space", space]).status === 0) railsUp = true;
    else await sleep(5_000);
  }
  ok("the manager answers on the ep rails before the cut", railsUp);
  let deliveryBefore = false;
  for (let i = 0; i < 30 && !deliveryBefore; i++) {
    if (deliveryUp(space, root)) deliveryBefore = true;
    else await sleep(1_000);
  }
  ok("the delivery daemon is running before the cut", deliveryBefore);

  const lock = acquireMaintenanceLock(root);
  try {
    const held = readFileSync(lock.path);
    const blocked = runSync(["down", "--preserve-state", "--yes"]);
    ok("a held lock refuses the preserve before the cut and names the same stop to retry",
      blocked.status === 2 && /LIFECYCLE_BLOCKED/.test(tail(blocked)) && tail(blocked).includes("nothing was stopped") &&
      tail(blocked).includes("repeat `cotal down --preserve-state` from this folder with the same options"), said(blocked));
    ok("the holder's lock and running stack survive the refusal without a cut",
      held.equals(readFileSync(lock.path)) && !readMaintenanceJournal(root) && deliveryUp(space, root) && runSync(["ps", "--space", space]).status === 0);
  } finally { releaseMaintenanceLock(lock); }

  const json = runSync(["down", "--preserve-state", "--json", "--yes"]);
  const receipt = JSON.parse(json.stdout);
  ok("JSON refusal keeps preservation and confirmation in the retry",
    json.status === 2 && receipt.outcome === "refused" && receipt.error?.code === "UNSUPPORTED" &&
      / down --preserve-state --yes` from this root$/.test(receipt.error?.remedy), said(json));
  const plain = runSync(["down", "--preserve-state", "--plain", "--yes"]);
  ok("plain refusal keeps preservation and confirmation in the retry",
    plain.status === 2 && /UNSUPPORTED/.test(tail(plain)) &&
      / down --preserve-state --yes` from this root/.test(tail(plain)), said(plain));
  mkdirSync(join(root, "first store"));
  mkdirSync(join(root, "second store"));
  const custom = runSync(["down", "--preserve-state", "--store-dir", ".cotal/nats",
    "--session-store", "first store", "--session-store", "second store", "--json"]);
  const customRemedy = JSON.parse(custom.stdout).error?.remedy;
  ok("JSON refusal retains the store and quotes each session store in the retry",
    custom.status === 2 && / down --preserve-state --store-dir=\.cotal\/nats --session-store='first store' --session-store='second store'` from this root$/.test(customRemedy), said(custom));

  console.log("\n2) CONTROL: an endpoint the manager did not spawn joins the roster");
  const auth = await getSpaceAuth(workspaceSecretStore(root), space);
  ok("the folder holds the space's signer", auth !== undefined);
  // Provisioned for real (its dm_ durable must exist: presence is refused for an incarnation whose
  // uid has no provisioned resources, SPEC 13.1), by a one-shot provisioner endpoint, not by the
  // manager - that is what makes it unmanaged.
  const identity = newIdentity();
  const lifecycleUid = mintLifecycleUid();
  const credsFile = join(root, "bystander.creds");
  const provisioner = new CotalEndpoint({ space, servers: server, creds: await mintCreds(auth!, newIdentity(), "provisioner"), channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "prov", role: "manager", kind: "endpoint" } });
  provisioner.on("error", () => {});
  await provisioner.start();
  try { writeFileSync(credsFile, await provisionAgent(provisioner, auth!, identity, { lifecycleUid }), { mode: 0o600 }); }
  finally { await provisioner.stop(); }
  const bystanderLog = join(scratch, "bystander.log");
  const bystanderOut = openSync(bystanderLog, "a");
  bystander = spawn(process.execPath, ["-e", UNMANAGED_CHILD], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", CORE_DIST: coreDist, COTAL_SPACE: space, COTAL_SERVERS: server, COTAL_NAME: "bystander", CREDS_FILE: credsFile, LIFECYCLE_UID: lifecycleUid, CARD_ID: identity.id },
    stdio: ["ignore", bystanderOut, bystanderOut],
    detached: true,
  });
  bystander.unref();
  let onRoster = false;
  let names: string[] = [];
  for (let i = 0; i < 30 && !onRoster; i++) {
    const observed = await readPresenceWithoutConsumer(space, server);
    names = observed.roster.map((presence) => presence.card.name);
    if (names.includes("bystander")) onRoster = true;
    else await sleep(1_000);
  }
  ok("the unmanaged endpoint reaches the roster", onRoster, { onRoster, polled: 30 });

  console.log("\n3) SUBJECT: the refused cut names its refusal and leaves the delivery daemon running");
  const refused = runSync(["down", "--preserve-state"]);
  const log = tail(refused);
  ok("a live unmanaged endpoint refuses the cut",
    refused.status !== 0 && /cannot preserve while unmanaged endpoints are live: bystander/.test(log),
    { status: refused.status, unmanagedNamed: /cannot preserve while unmanaged endpoints are live: bystander/.test(log) });
  let deliveryAfter = false;
  for (let i = 0; i < 45 && !deliveryAfter; i++) {
    if (deliveryUp(space, root)) deliveryAfter = true;
    else await sleep(1_000);
  }
  ok("the refused cut leaves the delivery daemon running (started again after the fence)", deliveryAfter, { running: deliveryAfter });
  ok("…and the refusal said it started the daemon again", /delivery daemon started again after the refused cut/.test(log), { said: /delivery daemon started again after the refused cut/.test(log) });
  ok("the refusal is classified (exit 2), not an unknown outcome",
    refused.status === 2 && !/OPERATION_UNKNOWN|Outcome unconfirmed/.test(log), { status: refused.status, unknownOutcome: /OPERATION_UNKNOWN|Outcome unconfirmed/.test(log) });
  ok("the refusal carries its next step", /run `cotal down --preserve-state` again/.test(log), { nextStep: /run `cotal down --preserve-state` again/.test(log) });
  const ps = runSync(["ps", "--space", space, "--server", server]);
  const refusedTarget = await resolveControlTarget({ space, server }, "control-caller-admin");
  const afterRefusal = await fenceWord(refusedTarget);
  ok("the refused prepare leaves the mesh answering ps and the manager answering status, not fenced", ps.status === 0 && afterRefusal === "answering", { status: ps.status, fence: afterRefusal });

  console.log("\n4) SUBJECT: a retry of a cut-intent journal over a foreign checkpoints folder is refused before anything stops");
  const notReached = (reason: string): void => {
    console.log(`NOT REACHED the refused retry: ${reason}; no retry was driven`);
    process.exitCode = 1;
  };
  const recorded = loadMeshes().find((entry) => entry.root === root && entry.space === space);
  if (recorded === undefined) notReached("the registry holds no mesh for this root");
  else await retryStage(recorded);

  async function retryStage(mesh: MeshEntry): Promise<void> {
  const storeDir = mesh.storeDir ?? join(root, ".cotal", "nats");
  const cap: { maxFileStore?: number } = mesh.maxFileStore !== undefined ? { maxFileStore: mesh.maxFileStore } : {};
  const attemptId = `preserve-${Date.now()}-${process.pid}`;
  const target = await resolveControlTarget({ space, server }, "control-caller-admin");
  const prepared = await askManager(cliControl, target.space, target.server, "preparePreservation", { attemptId }, target.auth, "any", 60_000);
  const plan = prepared.ok ? prepared.data as { inventory?: unknown; failures?: unknown[]; state?: string } : undefined;
  if (!plan?.inventory || (plan.failures?.length ?? 0) !== 0 || (plan.state !== "prepared" && plan.state !== "preserved")) return notReached("the manager did not prepare the known attempt");
  const intentLock = acquireMaintenanceLock(root);
  try {
    const resume = writeMaintenanceResumeDocument(intentLock, {
      version: maintenanceResumeVersion(plan.inventory),
      inventory: plan.inventory as JsonValue,
      launch: { attemptId, space, server, storeDir, ...cap, mode: mesh.mode },
    });
    beginMaintenanceCut(intentLock, { attemptId, space, mode: mesh.mode, sourcePath: storeDir, resume, launch: { server, storeDir, ...cap } });
  } finally { releaseMaintenanceLock(intentLock); }
  if (readMaintenanceJournal(root)?.state !== "cut-intent" || readMaintenanceJournal(root)?.cut.attemptId !== attemptId) return notReached("the journal does not read cut-intent for the known attempt");
  const foreign = seatCheckpointDir(root, attemptId);
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, "left-over.txt"), "a folder from another cut\n");
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  await import("../src/index.js"); // register the base local-process descriptors, as clean.smoke.ts does; without it the surface is empty
  const { localProcessSurface } = await import("../src/ext-loader.js");
  const { pidfileState } = await import("../src/commands/down-preserve.js");
  const { DELIVERY_PROCESS, localProcessPath } = await import("@cotal-ai/workspace");
  /** The six things the retry must leave equal, read through the product's own entries. */
  /** One read of one item. A read that throws is the word `unreadable`, so one failing read never hides the others. */
  const reading = async (read: () => string | Promise<string>): Promise<string> => { try { return await read(); } catch { return "unreadable"; } };
  /** The journal as its state word and the digest of its bytes. The state word is `absent` when there is no journal and `unparseable` when the product's reader refuses it. */
  const journalWord = (): string => {
    let state = "absent";
    try { state = readMaintenanceJournal(root)?.state ?? "absent"; } catch { state = "unparseable"; }
    let digest = "none";
    try { digest = createHash("sha256").update(readFileSync(journalPath)).digest("hex"); } catch { /* no bytes to digest */ }
    return `${state}:${digest}`;
  };
  const observe = async () => ({
    journal: journalWord(),
    prepareIntent: await reading(() => readPreservationPrepareIntent(root) === undefined ? "absent" : "present"),
    commitIntent: await reading(() => readPreservationCommitIntent(root) === undefined ? "absent" : "present"),
    fence: await reading(() => fenceWord(target)),
    delivery: await reading(() => deliveryUp(space, root) ? "running" : "stopped"),
    // The delivery daemon is registered by its own package, which the CLI index does not load, so it is named here beside the registered surface.
    pids: await reading(() => {
      const pids: Record<string, string> = {};
      for (const component of [...localProcessSurface().filter((one) => one.name !== DELIVERY_PROCESS.name), DELIVERY_PROCESS]) {
        const state = pidfileState(localProcessPath(component.pidFile, { root, space }));
        pids[component.name] = `${state.pid ?? "none"}:${state.liveness}`;
      }
      return Object.keys(pids).length === 0 ? "none-registered" : JSON.stringify(pids);
    }),
  });
  const before = await observe();
  if (before.pids === "none-registered") return notReached("the local process surface is empty, so the process set would prove nothing");
  if (before.fence !== "unavailable") return notReached(`fence-read-failed: the manager's status did not answer with the code unavailable (it gave ${before.fence})`);
  if (before.commitIntent !== "absent") return notReached("commit-intent-present: a commit intent is present before the retry");
  if (before.delivery !== "running") return notReached("the delivery daemon is not running before the retry");
  console.log(`  the manager answered the status request with the code ${before.fence} before the retry, and the journal read ${before.journal.split(":")[0]}`);
  const retry = runSync(["down", "--preserve-state"]);
  const retryLog = tail(retry);
  const after = await observe();
  console.log(`  after the retry: exit ${retry.status}, journal ${after.journal.split(":")[0]}, prepare intent ${after.prepareIntent}, commit intent ${after.commitIntent}, fence ${after.fence}, delivery ${after.delivery}`);
  /** A claim of this stage: it prints its own line, and a failure or a throwing read marks the run red without ending it, so every claim after a failure runs and prints. */
  const claim = (name: string, check: () => boolean, extra?: unknown): void => {
    let held = false;
    try { held = check(); } catch { held = false; }
    if (held) { pass++; console.log(`  ✓ ${name}`); return; }
    process.exitCode = 1;
    console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` - ${JSON.stringify(fixedWords(extra))}` : ""}`);
  };
  // The prepare intent and commit intent claims are controls, equal because both read absent before and after. The prepare intent is cleared when the cut-intent is journaled (down-preserve.ts:395), so a cut-intent journal never has one, and the commit intent is written at :414 and cleared at :435, before the capture. They turn red only if a retry writes an intent and leaves it, as a refusal between :414 and :435 would. They do not grade the preflight.
  for (const key of ["journal", "prepareIntent", "commitIntent", "fence", "delivery", "pids"] as const)
    claim(`the retry left the ${key === "prepareIntent" ? "prepare intent" : key === "commitIntent" ? "commit intent" : key === "pids" ? "process set by pid" : key === "fence" ? "fence state" : key === "delivery" ? "delivery daemon" : "journal bytes"} equal`, () => before[key] === after[key], { item: key, same: before[key] === after[key] ? "same" : "differs", ...(key === "journal" ? { stateBefore: before.journal.split(":")[0], stateAfter: after.journal.split(":")[0] } : {}) });
  claim("the delivery daemon is running after the retry", () => deliveryUp(space, root), { running: after.delivery });
  claim("the retry exits 2", () => retry.status === 2, { status: retry.status });
  claim("the retry names LIFECYCLE_BLOCKED", () => /LIFECYCLE_BLOCKED/.test(retryLog), { blocked: /LIFECYCLE_BLOCKED/.test(retryLog) });
  // A control: the capture's own sentence names the way out after the cut is committed, so this holds before the preflight exists and does not grade it. It turns red only if the capture stops naming the way out.
  claim("the retry names the way out", () => retryLog.includes("Move that folder aside."), { wayOut: retryLog.includes("Move that folder aside.") });
  // The refusal's whole text, by equality: the thrower's sentence for this folder, the one clause this fixture can reach, the way out, and the fence sentence for this attempt. Whitespace is flattened so a wrapped line reads as one.
  // The fixture retains no seat, so the folder's one entry names no retained seat and no other clause can come. The claim is red at this head for two reasons: the product's clause reads "a folder names no retained seat"
  // where the sentence reads "an entry names no retained seat", and the fence sentence is not printed yet. It is green when the preflight commit prints both.
  // Limit: with an empty retained list this stage exercises that one clause only. The clauses about a retained seat stay with the function cells.
  const refusalSentence = `seat checkpoint: the checkpoints already in ${resolvePath(foreign)} are not this cut's complete capture (an entry names no retained seat). Move that folder aside. The stack stays fenced for preservation attempt ${attemptId}.`;
  const refusalHeld = (): boolean => retryLog.replace(/\s+/g, " ").includes(refusalSentence);
  claim("the retry's refusal is the whole sentence: this folder, the clause, the way out, and the fence for this attempt", refusalHeld, { whole: refusalHeld(), clause: retryLog.includes("(a folder names no retained seat)") ? "folder" : retryLog.includes("(an entry names no retained seat)") ? "entry" : "other", fence: retryLog.includes("The stack stays fenced for preservation attempt") });
  claim("the retry carries the remedy to repeat the preserve from this folder", () => retryLog.includes("repeat `cotal down --preserve-state` from this folder with the same options"), { remedy: retryLog.includes("repeat `cotal down --preserve-state` from this folder with the same options") });
  claim("the journal reads cut-intent after the retry", () => readMaintenanceJournal(root)?.state === "cut-intent", { state: after.journal.split(":")[0] });
  claim("the foreign folder is intact", () => readFileSync(join(foreign, "left-over.txt"), "utf8") === "a folder from another cut\n");
  // `ps` asks the manager for its seats, and the manager is fenced for the known attempt, so it refuses the list. `ps` then ends as a partial census, exit 4, with that manager's entry in the state
  // `refused` and the endpoint's code. This claim reads those closed words. It is red when the retry stopped the stack (`ps` then finds no broker, exit 2, and no manager entry) and when the manager
  // answers the list (exit 0), so it grades that the broker is up and the manager is fenced, which is what the sentence "The stack stays fenced" says. The endpoint's code is printed under the key observedCodeNotGraded: it is observed and not graded. The fence word the other claims read is the status request's code, `unavailable`, and this list refusal is expected to carry the same code, which a first reading will show.
  const psRetry = runSync(["ps", "--space", space, "--server", server, "--json"]);
  const psEnvelope = ((): { outcome?: unknown; completeness?: unknown; states?: unknown; codes?: unknown; warnings?: unknown } => {
    try {
      const parsed = JSON.parse(psRetry.stdout) as { outcome?: unknown; completeness?: unknown; result?: { managers?: { state?: unknown; code?: unknown }[] }; warnings?: { code?: unknown }[] };
      return { outcome: parsed.outcome, completeness: parsed.completeness, states: (parsed.result?.managers ?? []).map((one) => one.state), codes: (parsed.result?.managers ?? []).map((one) => one.code ?? "none"), warnings: (parsed.warnings ?? []).map((one) => one.code) };
    } catch { return {}; }
  })();
  claim("ps reaches the broker and the fenced manager refuses the list after the refused retry: partial, exit 4, one manager in the state refused",
    () => psRetry.status === 4 && psEnvelope.outcome === "partial" && JSON.stringify(psEnvelope.states) === JSON.stringify(["refused"]) && JSON.stringify(psEnvelope.warnings) === JSON.stringify(["MANAGER_REFUSED"]),
    { status: psRetry.status, outcome: psEnvelope.outcome, completeness: psEnvelope.completeness, states: psEnvelope.states, observedCodeNotGraded: psEnvelope.codes, warnings: psEnvelope.warnings });
  }

  if (process.exitCode !== 1) console.log(`\nDOWN PRESERVE REFUSAL SMOKE OK ✅  (${pass} passed)`);
  else console.log(`\nDOWN PRESERVE REFUSAL SMOKE: ${pass} passed, the retry stage not reached or a check failed`);
} catch (e) {
  console.error("  ✗ FAIL:", (e as Error).message);
  process.exitCode = 1;
} finally {
  if (bystander?.pid) try { process.kill(bystander.pid, "SIGKILL"); } catch { /* already gone */ }
  try { runSync(["down", "--yes"]); } catch { /* best effort */ }
  await sleep(500);
  // Every runtime record this root holds, matched by shape (space-keyed and the older root-scoped
  // spelling), as the sibling probe does.
  for (const name of readdirSync(join(root, ".cotal")).filter((n) => /^(nats|manager|delivery)\.([^.]+\.)?pid$/.test(n))) {
    const pid = Number.parseInt(readFileSync(join(root, ".cotal", name), "utf8").trim(), 10);
    if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  rmSync(scratch, { recursive: true, force: true });
}
