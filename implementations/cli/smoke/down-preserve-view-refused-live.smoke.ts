/**
 * LIVE: `down --preserve-state` on a user-auth space whose connection or sign-in is refused during the cut (#12587).
 *
 * The cut reads the roster and the manager lease with the `deployer` view: before any effect, after
 * the manager is fenced and the delivery daemon is stopped, and after the manager is stopped. It
 * signs in to the manager before any effect and again for the commit, and connects to it to prepare,
 * to commit and to undo. Each refusal here is one of those steps, refused by a preload in the `down`
 * child only
 * (`fixtures/refuse-sign-in.mjs`). Everything else is the real command against a real
 * `up --user-auth` stack and a real identity provider on loopback.
 *
 * Sandboxes COTAL_HOME and kills only its own children. Needs `nats-server` on PATH and a build.
 * Run: pnpm smoke:down-preserve-view-refused:live
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import "@cotal-ai/auth";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { maintenancePaths, readMaintenanceJournal, readPreservationPrepareIntent, resolveControlTarget } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { assertScratchHeld, makeScratch } from "../../../bin/smoke/_scratch.js";
import { cliControl } from "../src/lib/control.js";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const BIN = join(WT, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish, passed, failed } = createSuite();
const scratch = makeScratch("cotal-down-preserve-view-");
const home = mkdtempSync(join(scratch, "home-"));
const root = mkdtempSync(join(scratch, "root-"));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = configDir;
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  ...smokeTelemetryOff, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function cotal(args: string[], preload: string[] = [], extra: NodeJS.ProcessEnv = {}) {
  const options = { cwd: root, env: { ...env, ...extra }, encoding: "utf8" as const, timeout: 240_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const run = spawnSync(process.execPath, [...preload, BIN, ...args], options);
  return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}
/** The cut with one step refused, and the sign-ins and refused connections it made, in order. */
let cuts = 0;
function cut(refuse: { view?: string; dials?: string; abort?: "refuse" | "drop-first"; commit?: "refuse" }) {
  const trace = join(scratch, `cut-${++cuts}.txt`);
  const fixture = new URL("./fixtures/refuse-sign-in.mjs", import.meta.url).href;
  const run = cotal(["down", "--preserve-state"], ["--import", fixture], {
    SMOKE_TRACE: trace, ...(refuse.view ? { SMOKE_REFUSE_VIEW: refuse.view } : {}), ...(refuse.dials ? { SMOKE_REFUSE_DIALS: refuse.dials } : {}), ...(refuse.abort === "refuse" ? { SMOKE_REFUSE_ABORT: "1" } : {}), ...(refuse.abort === "drop-first" ? { SMOKE_DROP_BEFORE_ABORT: "1" } : {}), ...(refuse.commit === "refuse" ? { SMOKE_REFUSE_COMMIT: "1" } : {}),
  });
  const steps = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : [];
  return { ...run, steps, of: (step: string) => steps.filter((line) => line.startsWith(`${step}:`)).join() };
}

// The identity provider runs in its own process, so a blocking child of this one never waits on it.
const idp = spawn(join(WT, "node_modules", ".bin", "tsx"), [join(WT, "implementations", "auth", "smoke", "_live-user-auth-fixture.ts")], { cwd: root, env, stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: idp.stdout })[Symbol.asyncIterator]();
const answer = async (tag: string): Promise<Record<string, string>> => {
  for (;;) {
    const { value, done } = await answers.next();
    if (done) throw new Error(`the identity provider ended before ${tag}`);
    if (value.startsWith(`COTAL_LIVE_USER_AUTH_${tag} `)) return JSON.parse(value.slice(value.indexOf("{")));
    if (value.startsWith("COTAL_LIVE_USER_AUTH_ERROR ")) throw new Error(value);
  }
};

try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "down preserve view refusal fixture");
  process.chdir(root);
  const { deliveryUp } = await import("../src/lib/delivery-proc.js");
  const server = `nats://127.0.0.1:${await freePort()}`;
  const space = "preserve_view";

  const { idp: idpUrl } = await answer("READY");
  const up = cotal(["up", "--user-auth", "--idp", idpUrl!, "--detach", "--server", server, "--space", space]);
  check("control: the user-auth stack starts", up.status === 0, up.out);
  idp.stdin.write("login\n");
  const { sub } = await answer("LOGIN");
  const grant = cotal(["actor", "grant", "cli", "--sub", sub!, "--full", "--scope", "spawn,role:default,admin,supervise"]);
  check("control: the signed-in person is granted", grant.status === 0, grant.out);

  /** Whether the manager serves its own status. A fenced manager refuses it. */
  const manager = async (): Promise<string> => {
    try {
      const target = await resolveControlTarget({ space, server }, "control-caller-admin");
      const reply = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "any", 15_000);
      return reply.ok ? "answering" : reply.code ?? "no code";
    } catch (error) { return (error as Error).message; }
  };
  const state = async () => {
    await sleep(100); // A blocking child outlasts this process's idle connection to the auth service, whose close it reads only now.
    return { manager: await manager(), delivery: deliveryUp(space, root) ? "running" : "stopped", prepareIntent: readPreservationPrepareIntent(root) === undefined ? "none" : "left", journal: readMaintenanceJournal(root)?.state ?? "none" };
  };
  const whole = { manager: "answering", delivery: "running", prepareIntent: "none", journal: "none" };
  let before = await state();
  for (let i = 0; i < 60 && JSON.stringify(before) !== JSON.stringify(whole); i++) { await sleep(1_000); before = await state(); }
  check("control: the manager answers and delivery runs before the cut", JSON.stringify(before) === JSON.stringify(whole), before);

  const settled = async (want: object) => {
    let now = await state();
    for (let i = 0; i < 20 && JSON.stringify(now) !== JSON.stringify(want); i++) { await sleep(1_000); now = await state(); }
    return now;
  };
  const coded = (out: string, code: string) => new RegExp(`Code:\\s+${code}\\n`).test(out);
  const refusal = (out: string, code: string) => coded(out, code) && out.includes("did not answer the exchange");
  const records = maintenancePaths(root);

  // Before any effect.
  for (const [step, view, at] of [
    ["the first roster read", "deployer:0", "deployer:refused"],
    ["the manager sign-in", "manager-caller:0", "manager-caller:refused"],
    ["the person's sign-in for the manager", "base:1", "base:ok,base:refused"],
  ] as const) {
    const run = cut({ view });
    check(`${step} refused is a DEPENDENCY_UNAVAILABLE refusal, exit 2`, run.status === 2 && run.of(view.split(":")[0]!) === at && refusal(run.out, "DEPENDENCY_UNAVAILABLE"), run);
    const after = await state();
    check(`…and the stack runs on as before: ${step}`, JSON.stringify(after) === JSON.stringify(whole), after);
  }

  // After the delivery daemon is stopped, and the manager is fenced or about to be.
  const refusedDials = Array(4).fill("dial:refused").join();
  for (const [step, refuse, code] of [
    ["the roster read after the fence", { view: "deployer:1" }, "DEPENDENCY_UNAVAILABLE"],
    ["the connection that prepares the manager", { dials: `4:${records.prepareIntent}` }, "PERMISSION_DENIED"],
    ["the connection that commits the cut", { dials: `4:${records.commitIntent}` }, "PERMISSION_DENIED"],
  ] as const) {
    const run = cut(refuse);
    const at = "view" in refuse ? run.of("deployer") === "deployer:ok,deployer:refused" && refusal(run.out, code) : run.of("dial") === refusedDials && coded(run.out, code) && run.out.includes("nothing was sent to the manager");
    check(`${step} refused is a ${code} refusal, exit 2`, run.status === 2 && at, run);
    const after = await settled(whole);
    check(`…and the cut is undone: ${step}`, JSON.stringify(after) === JSON.stringify(whole), after);
  }

  // The same post-prepare refusal, first with the manager refusing the abort and then accepting it.
  const abortRefused = cut({ view: "deployer:1", abort: "refuse" });
  check("an answered abort refusal says the manager could not be told to drop the cut, exit 2",
    abortRefused.status === 2 && abortRefused.of("deployer") === "deployer:ok,deployer:refused" && coded(abortRefused.out, "DEPENDENCY_UNAVAILABLE") && abortRefused.out.includes("the manager could not be told to drop preservation attempt"), abortRefused);
  const heldAttempt = readPreservationPrepareIntent(root)?.attemptId;
  const afterAbortRefused = await state();
  check("…and the manager remains fenced with that attempt recorded",
    heldAttempt !== undefined && abortRefused.out.includes(`preservation attempt ${heldAttempt}`) && afterAbortRefused.delivery === "running" && afterAbortRefused.prepareIntent === "left" && afterAbortRefused.journal === "none" && afterAbortRefused.manager !== "answering", afterAbortRefused);
  const abortAccepted = cut({ view: "deployer:1" });
  check("the control continues the same attempt, accepts its abort and removes the record",
    abortAccepted.status === 2 && abortAccepted.of("prepare") === `prepare:${heldAttempt}` && abortAccepted.of("abort") === `abort:${heldAttempt}` && !abortAccepted.out.includes("the manager could not be told to drop preservation attempt") && JSON.stringify(await settled(whole)) === JSON.stringify(whole), abortAccepted);

  const alreadyDropped = cut({ view: "deployer:1", abort: "drop-first" });
  check("a manager answer proving it does not hold the attempt also removes the record",
    alreadyDropped.status === 2 && alreadyDropped.of("answer") === "answer:not-held" && !alreadyDropped.out.includes("the manager could not be told to drop preservation attempt") && JSON.stringify(await settled(whole)) === JSON.stringify(whole), alreadyDropped);

  // The manager refuses the commit itself, as when the person took Full access back since the plan was made. It has stopped nothing.
  const commitRefused = cut({ commit: "refuse" });
  check("a commit that the manager refuses before it stops anything is a LIFECYCLE_BLOCKED refusal, exit 2",
    commitRefused.status === 2 && commitRefused.of("commit").split(",").length === 1 && commitRefused.of("commit") !== "" && coded(commitRefused.out, "LIFECYCLE_BLOCKED") && commitRefused.out.includes("was not prepared by this manager; no agent was stopped"), commitRefused);
  const afterCommitRefused = await settled(whole);
  check("…and the cut is undone: the manager works, delivery runs and no record is left", JSON.stringify(afterCommitRefused) === JSON.stringify(whole) && !existsSync(records.commitIntent), afterCommitRefused);

  // The manager cannot be told to drop the cut either.
  const unreached = cut({ dials: `8:${records.prepareIntent}` });
  const attempt = readPreservationPrepareIntent(root)?.attemptId;
  check("a cut whose undo cannot reach the manager says so, exit 2",
    unreached.status === 2 && attempt !== undefined && unreached.of("dial") === `${refusedDials},${refusedDials}` && coded(unreached.out, "PERMISSION_DENIED") && unreached.out.includes(`the manager could not be told to drop preservation attempt ${attempt}`), unreached);
  const kept = { ...whole, prepareIntent: "left" };
  const afterUnreached = await settled(kept);
  check("…and delivery runs, with the attempt kept for the next run", JSON.stringify(afterUnreached) === JSON.stringify(kept), afterUnreached);

  // The commit's own sign-in is refused, so it goes through on the one that prepared the manager. Then
  // a refusal after the manager stopped.
  const instance = (await resolveControlTarget({ space, server }, "control-caller-admin")).auth.managerInstanceId;
  const partial = cut({ view: "manager-caller:1,deployer:2" });
  check("a roster read refused after the manager stopped is a partial outcome, exit 4, that names the next step",
    partial.status === 4 && partial.of("deployer") === "deployer:ok,deployer:ok,deployer:refused" && refusal(partial.out, "OPERATION_PARTIAL") && partial.out.includes("run `cotal down --preserve-state` again"), partial);
  check("…and the commit asked for a sign-in to the manager it had prepared, and used the first one when that was refused",
    instance !== undefined && partial.steps.filter((step) => /^(prepare|instance|manager-caller):/.test(step)).join() === `manager-caller:ok,prepare:${attempt},instance:${instance},manager-caller:refused`, { instance, steps: partial.steps });
  const journal = readMaintenanceJournal(root);
  check("…and the cut is kept as committed, under the attempt the earlier run kept", journal?.state === "cut-committed" && attempt !== undefined && journal.cut.attemptId === attempt, { state: journal?.state, attempt });
  const retry = cotal(["down", "--preserve-state"]);
  check("the same command finishes the cut once the exchange answers", retry.status === 0 && readMaintenanceJournal(root)?.state === "ready", retry);
} finally {
  cotal(["down", "--yes"]);
  idp.stdin.end();
  idp.kill();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
const expected = 27;
if (passed() + failed() !== expected) check(`cell count: ran ${passed() + failed()}, expected ${expected}`, false);
finish();
