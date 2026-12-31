/** Repair's plan asks before anything that stops or starts what the person may be using, never
 *  downgrades the service, acts only on what the plan named, and reports a step that fails partway. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { dirname, join, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { parseDesktopRequest } from "../daemon/desktop.js";
import { repairStaleCleanup, StaleCleanupRefusal } from "../daemon/manager-stale-cleanup.js";
import { failedCopy, pickupOutcome, planFrom, probeAsApproved, probeFailure, runSteps, scopePlan, startSpaces, type RepairProbe, type RepairStep } from "../daemon/repair.js";
import { parseDarwinMounts, readMounts, temporaryCopy } from "../daemon/temporary-copy.js";
import type { DaemonStatus, HostedManager } from "../daemon/protocol.js";
import * as repairModule from "../daemon/repair.js";
import { hardenPrivate } from "@cotal-ai/core";
import { CommandFailure } from "@cotal-ai/workspace";

const VERSION = "2.4.0";
const base = { state: "ready", protocol: 1, version: VERSION, pid: 1, startedAt: "", uptimeMs: 0 } as const;
const status = (extra: Partial<DaemonStatus> = {}): DaemonStatus => ({ ...base, ...extra }) as DaemonStatus;
const other = (version?: string): RepairProbe["service"] => ({ kind: "other", installed: "/opt/cotal", entry: "/opt/cotal/dist/cotal.js", ...(version ? { version } : {}) });

await cell("retained takeover binds the handover and cannot reuse stop consent", () => {
  const probe = { status: status(), statusUnknown: false, service: other(VERSION) };
  const reviewed = { pid: 1, birth: "1", version: VERSION, managers: [], receiptKey: "old receipt" };
  const stop = planFrom(probe, VERSION), keep = planFrom({ ...probe, retainedMove: reviewed }, VERSION);
  assert.notEqual(keep.digest, stop.digest);
  assert.notEqual(planFrom({ ...probe, retainedMove: { ...reviewed, birth: "2" } }, VERSION).digest, keep.digest);
  assert.equal(keep.steps[0]?.change, "Use this app for the background service. Running agents keep running.");
  const busy = planFrom({ ...probe, retainedMoveBusy: "The background service is refreshing the account's spaces." }, VERSION);
  assert.equal(busy.steps.length, 1);
  assert.equal(busy.steps[0]?.outcome, "unchecked");
  assert.match(busy.steps[0]?.found ?? "", /refreshing/);
});

await cell("takeover leaves saved registration recovery for a fresh plan", () => {
  const observation = status({ serviceIdentityRepair: [{ space: "team" }] });
  const moving = planFrom({ status: observation, statusUnknown: false, service: other(VERSION) }, VERSION);
  assert.ok(moving.steps.some(step => step.consent === "takeover"));
  assert.ok(!moving.steps.some(step => step.step === "service-registration"));
  const owned = planFrom({ status: observation, statusUnknown: false, service: { kind: "this" } }, VERSION);
  const repair = owned.steps.find(step => step.step === "service-registration");
  assert.equal(repair?.consent, "replace-service-registration");
  assert.match(repair?.change ?? "", /The space owner will be asked to approve this computer again\./);
});
const step = (probe: RepairProbe, name: string) => planFrom(probe, VERSION).steps.find(item => item.step === name)!;
const refused = (space: string, reason = "the manager did not start", hosted = true): HostedManager => ({ space, state: "refused", restarts: 3, reason, lastRefusal: reason, hostingIntent: hosted });
const STALE = "Manager cleanup identity differs from its recorded instance";
/** A Mac's `mount` output: the sealed system root, two read-only disk images and a writable external disk. */
const MOUNTS = parseDarwinMounts([
  "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
  "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)",
  "/dev/disk4s1 on /Volumes/Cotal (hfs, local, nodev, nosuid, read-only, noowners, quarantine, mounted by ada)",
  "/dev/disk6s1 on /Volumes/Cotal 1 (hfs, local, nodev, nosuid, read-only, noowners, quarantine, mounted by ada)",
  "/dev/disk5s1 on /Volumes/Work (apfs, local, nodev, nosuid, journaled, noowners, mounted by ada)",
].join("\n"));

const failed: string[] = [];
async function cell(name: string, run: () => Promise<void> | void): Promise<void> {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed.push(name); console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`); }
}

await cell("finding 4: a stopped service needs the start-stopped consent", () => {
  const stopped = step({ status: undefined, statusUnknown: false, service: { kind: "this" } }, "service-running");
  assert.equal(stopped.outcome, "fix");
  assert.equal(stopped.consent, "start-stopped", "starting a stopped service asks first");
});

await cell("only an explicit start caller opts into Windows registration recovery", () => {
  function calls(file: string, name: string): string[][] {
    const source = ts.createSourceFile(file, readFileSync(new URL(`../daemon/${file}`, import.meta.url), "utf8"), ts.ScriptTarget.Latest, true);
    const found: string[][] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) {
        found.push(node.arguments.map(arg => arg.getText(source)));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return found;
  }
  const repairStarts = calls("repair.ts", "startInstalled");
  assert.equal(repairStarts.length, 2);
  assert.equal(repairStarts[0]!.length, 3, "automatic start after interrupted removal does not opt in");
  assert.equal(repairStarts[1]![7], 'step.consent === "start-stopped"');
  assert.deepEqual(calls("desktop.ts", "startInstalled").map(args => args[7]), ["true", undefined]);
  assert.deepEqual(calls("command.ts", "startInstalled").map(args => args[7]), ["true"]);
  assert.deepEqual(calls("setup.ts", "startInstalled").map(args => args[7]), [undefined]);
  const restart = calls("install.ts", "restartWindowsInstalled");
  assert.equal(restart.length, 1);
  assert.equal(restart[0]!.length, 4, "the update/version restart cannot restore registration");
  assert.deepEqual(calls("service-stop.ts", "restartWindowsInstalled").map(args => args[6]), ["restoreRegistration"]);
  assert.deepEqual(calls("service-manage.ts", "restartWindowsInstalled").map(args => args[6]), [undefined, "true"], "Settings Restart does not opt in, except for the start of a service that it ended because it hung");
  assert.equal(calls("repair.ts", "restartInstalled").length, 1, "version mismatch uses the restart entry");
  assert.equal(calls("update-entry.ts", "restartInstalled").length, 2, "updates use the restart entry");
  assert.equal(calls("update-deferred-activation.ts", "restartInstalled").length, 1);
});

await cell("finding 5: a move refuses a newer service and allows an older or equal one", () => {
  const newer = step({ status: status({ version: "2.5.0" }), statusUnknown: false, service: other("2.5.0") }, "service-owner");
  assert.equal(newer.outcome, "cannot", "a newer copy is not replaced by an older one");
  assert.equal(newer.consent, undefined);
  assert.equal(newer.found, "A newer copy of Cotal runs the background service. Update this app, then check again.");
  const prerelease = step({ status: undefined, statusUnknown: false, service: other("2.4.0-beta.1") }, "service-owner");
  assert.equal(prerelease.outcome, "fix", "a prerelease of this version is older and can be moved");
  const same = step({ status: status(), statusUnknown: false, service: other(VERSION) }, "service-owner");
  assert.equal(same.consent, "takeover");
});

await cell("finding 6: unreadable agents make the consent say any agents stop", () => {
  const unread = step({ status: undefined, statusUnknown: true, service: other("2.3.0") }, "service-owner");
  assert.equal(unread.agentsUnknown, true, "an unreadable status cannot promise that no agent stops");
  assert.equal(unread.change, "Use this app for the background service. Any agents it runs stop.");
  const row = step({ status: status({ version: "2.3.0", agents: [{ space: "team", observedAt: "", state: "unreadable", message: "x" }] }), statusUnknown: false, service: other("2.3.0") }, "service-owner");
  assert.equal(row.agentsUnknown, true, "an unreadable agent row is unknown too");
  const none = step({ status: status({ version: "2.3.0", agents: [] }), statusUnknown: false, service: other("2.3.0") }, "service-owner");
  assert.equal(none.agentsUnknown, undefined);
  assert.notEqual(planFrom({ status: undefined, statusUnknown: true, service: other("2.3.0") }, VERSION).digest, planFrom({ status: undefined, statusUnknown: false, service: other("2.3.0") }, VERSION).digest, "the digest covers it");
});

await cell("finding 3: the spaces fix starts 1 named space of 3 refused", async () => {
  const plan = planFrom({ status: status({ managers: [refused("alpha"), refused("beta", STALE)] }), statusUnknown: false, service: { kind: "this" } }, VERSION);
  const spaces = plan.steps.find(item => item.step === "spaces")!;
  assert.deepEqual(spaces.spaces, ["alpha"], "the plan names the stopped space and not the stale one");
  const started: string[] = [];
  const fresh = status({ managers: [refused("alpha"), refused("beta", STALE), refused("gamma")] });
  await startSpaces(spaces, async () => fresh, async space => { started.push(space); return { space, state: "answering", restarts: 0 }; });
  assert.deepEqual(started, ["alpha"], "a stale space and a space stopped after planning are left alone");
});

await cell("finding 9: a failed step returns the partial result and runs nothing after it", async () => {
  const steps: RepairStep[] = [
    { step: "service-running", outcome: "fix", found: "f", change: "Start the background service." },
    { step: "agent-apps", outcome: "fix", found: "f", change: "Let the background service find your agent apps." },
    { step: "spaces", outcome: "fix", found: "f", change: "Start those spaces again." },
  ];
  let calls = 0;
  const done = await runSteps(steps, async item => { calls++; if (item.step === "agent-apps") throw new Error("raw daemon text"); return "changed"; });
  assert.equal(calls, 2, "the step after a failure does not run");
  assert.deepEqual(done.map(item => [item.step, item.changed, item.failed]), [
    ["service-running", "changed", undefined],
    ["agent-apps", undefined, "Cotal couldn't finish this step."],
    ["spaces", undefined, undefined],
  ]);
  assert.equal(done[1]!.detail, "raw daemon text", "what the service said is kept");
});

await cell("an old registration that went while the rest of its step did not says what is left, and any other failure says nothing of that", async () => {
  const removal: RepairStep = { step: "stale-registration", outcome: "fix", found: "f", space: "team", change: "Remove the old registration and start the space again." };
  const ended = async (error: Error) => { const [done] = await runSteps([removal], async () => { throw error; }); return [done!.changed, done!.failureReason, done!.afterRemoval]; };
  assert.deepEqual([
    await ended(new StaleCleanupRefusal("unfinished", "the agent host did not start", "start")),
    await ended(new StaleCleanupRefusal("unfinished", "the removal of the space was not recorded", "disconnect")),
    await ended(new StaleCleanupRefusal("still-running", "it still answers")), await ended(new Error("raw daemon text")),
  ], [[undefined, "unfinished", "start"], [undefined, "unfinished", "disconnect"], [undefined, "still-running", undefined], [undefined, undefined, undefined]]);
});

await cell("agent apps: only a confirmed pickup is fixed; agents running is waiting; no confirmation fails the step", () => {
  const apps = { apps: [], management: "service" as const };
  assert.equal(pickupOutcome({ ...apps, serviceRefresh: { state: "refreshed" } }), "The background service looked for your agent apps again.");
  assert.equal(pickupOutcome({ ...apps, serviceRefresh: { state: "pending", reason: "agents-running" } }), "The background service picks up your agent apps once the running agents finish.");
  assert.throws(() => pickupOutcome({ ...apps, serviceRefresh: { state: "pending", reason: "unconfirmed" } }), /did not confirm/);
  assert.throws(() => pickupOutcome({ ...apps, management: "other-copy" }), /did not confirm/, "a read-only reply without serviceRefresh is not a pickup");
});

await cell("W1: the spaces step leaves out a space the person disconnected and one whose removal is unconfirmed", async () => {
  const disconnected = refused("left", "Manager registration removal is unconfirmed", false);
  const unknown = { ...refused("fenced"), registrationCleanup: "unknown" as const };
  const plan = planFrom({ status: status({ managers: [refused("alpha"), disconnected, unknown] }), statusUnknown: false, service: { kind: "this" } }, VERSION);
  assert.deepEqual(plan.steps.find(item => item.step === "spaces")!.spaces, ["alpha"], "only a space that still has a hosting intent and no pending removal");
  const started: string[] = [];
  await startSpaces({ step: "spaces", outcome: "fix", found: "", spaces: ["alpha", "left"] }, async () => status({ managers: [refused("alpha"), disconnected] }), async space => { started.push(space); return { space, state: "answering", restarts: 0 }; });
  assert.deepEqual(started, ["alpha"], "apply rechecks the intent too");
});

await cell("first-start repair rechecks account intent and never starts a withdrawn space", async () => {
  const manager = { ...refused("team", "connector setup failed", false), startupFailure: "connector-setup-failed" as const };
  const snapshot = (desired: boolean, observed: string, row: HostedManager = manager) => status({
    managers: [row], account: { mode: "account", hostSupport: "supported", spaces: [{ space: row.space, desired, observed }] },
  });
  const plan = (state: DaemonStatus) => planFrom({ status: state, statusUnknown: false, service: { kind: "this" } }, VERSION);
  const active = snapshot(true, "not-requested");
  const spaces = plan(active).steps.find(item => item.step === "spaces")!;
  assert.deepEqual(spaces.spaces, ["team"]);
  const started: string[] = [];
  const start = async (space: string) => { started.push(space); return { space, state: "answering" as const, restarts: 0 }; };
  for (const withdrawn of [snapshot(false, "not-requested"), snapshot(true, "removed on this computer"), snapshot(true, "not-requested", { ...manager, registrationCleanup: "unknown" })]) {
    assert.equal(plan(withdrawn).steps.find(item => item.step === "spaces")?.outcome, "ok");
    assert.equal(plan(withdrawn).steps.find(item => item.step === "connectors")?.outcome, "ok");
    await startSpaces(spaces, async () => withdrawn, start);
  }
  assert.deepEqual(started, []);
  await startSpaces(spaces, async () => active, start);
  assert.deepEqual(started, ["team"]);
});

await cell("W2: an old registration in a disconnected space says the space stays disconnected", () => {
  const stale = (hosted: boolean) => ({ ...refused("team", "Manager cleanup identity differs from its recorded instance", hosted) });
  const step = (hosted: boolean) => planFrom({ status: status({ managers: [stale(hosted)] }), statusUnknown: false, service: { kind: "this" } }, VERSION).steps.find(item => item.step === "stale-registration")!;
  assert.equal(step(true).change, "Remove the old registration and start the space again.");
  assert.equal(step(false).change, "Remove the old registration. This space stays disconnected from this computer.");
  assert.equal(step(false).disconnected, true, "the window's consent reads the same fact");
  const desktop = planFrom({ status: status({ managers: [stale(true), { ...stale(false), space: "demo" }] }), statusUnknown: false, service: { kind: "this" } }, VERSION, true);
  assert.deepEqual(desktop.steps.filter(item => item.step === "stale-registration").map(item => item.space), ["team"]);
  assert.notEqual(planFrom({ status: status({ managers: [stale(true)] }), statusUnknown: false, service: { kind: "this" } }, VERSION).digest, planFrom({ status: status({ managers: [stale(false)] }), statusUnknown: false, service: { kind: "this" } }, VERSION).digest);
});

await cell("desktop Repair offers guarded cleanup for a requested removal and leaves a dormant registration alone", async () => {
  const request = parseDesktopRequest({ op: "repair-plan" });
  assert.equal(request.op, "repair-plan");
  const probe: RepairProbe = { statusUnknown: false, service: { kind: "this" }, status: status({
    managers: [refused("left", STALE, false), refused("dormant", STALE, false)],
    account: { mode: "account", hostSupport: "supported", spaces: [
      { space: "left", desired: false, observed: "not-requested", lastRefusal: "disconnect refused; inspect daemon status before retrying" },
      { space: "dormant", desired: false, observed: "not-requested" },
    ] },
  }) };
  const steps = planFrom(probe, VERSION, true).steps.filter(item => item.outcome === "fix");
  assert.deepEqual(steps.map(item => [item.step, item.space, item.consent, item.disconnected]), [["stale-registration", "left", "remove-old-registration", true]]);
  const trace: string[] = [];
  const done = await runSteps(steps, async ({ space }) => {
    const outcome = await repairStaleCleanup({
      intended: () => false,
      read: () => ({ space: space!, recorded: "older", current: "current" }),
      verifyAuthority: () => { trace.push("authority"); },
      deregister: async row => { trace.push(`${row.space}:${row.instanceId}`); return { ...row, state: "removed", removedSpecRevision: 4, removedStatusRevision: null }; },
      rebind: instance => { assert.ok(instance); trace.push(instance); },
      start: async () => { assert.fail("a removed space must not start"); },
      finishDisconnect: async () => { trace.push("disconnect"); },
    });
    return outcome.message;
  });
  assert.deepEqual(trace, ["authority", "left:older", "current", "disconnect"]);
  assert.equal(done[0]?.changed, "The old registration in left was removed and the space stays disconnected from this computer.");
});

await cell("Repair does not offer disconnected cleanup for a space the account still wants here", () => {
  const account: NonNullable<DaemonStatus["account"]> = { mode: "account", hostSupport: "supported", spaces: [
    { space: "wanted", desired: true, observed: "not-requested" },
    { space: "removed-here", desired: true, observed: "removed on this computer" },
    { space: "withdrawn", desired: false, observed: "not-requested", lastRefusal: "disconnect refused; inspect daemon status before retrying" },
    { space: "hosted", desired: true, observed: "not-requested" },
  ] };
  const probe: RepairProbe = { statusUnknown: false, service: { kind: "this" }, status: status({ account, managers: [
    refused("wanted", STALE, false), refused("removed-here", STALE, false), refused("withdrawn", STALE, false), refused("hosted", STALE),
  ] }) };
  for (const onlyHosted of [false, true]) {
    const steps = planFrom(probe, VERSION, onlyHosted).steps.filter(item => item.step === "stale-registration");
    assert.deepEqual(steps.map(item => [item.space, item.disconnected]), [["removed-here", true], ["withdrawn", true], ["hosted", undefined]]);
  }
});

await cell("Desktop Repair waits for automatic removal and offers its failed space only", () => {
  const probe: RepairProbe = { statusUnknown: false, service: { kind: "this" }, status: status({
    managers: [refused("running", STALE, false), refused("failed", "disconnect did not finish", false), refused("dormant", STALE, false)],
    account: { mode: "account", hostSupport: "supported", spaces: [
      { space: "running", desired: false, observed: "not-requested", removal: { state: "running" } },
      { space: "failed", desired: false, observed: "not-requested", removal: { state: "failed", reason: "disconnect did not finish" } },
    ] },
  }) };
  assert.deepEqual(planFrom(probe, VERSION, true).steps.filter(item => item.step === "stale-registration").map(item => [item.space, item.disconnected]), [["failed", true]]);
});

await cell("W3: a service record Repair cannot verify is a cannot step, never Repair again", () => {
  const probe = probeFailure(Object.assign(new Error("the systemd receipt does not name this daemon home's unit in the user manager's unit directory; nothing was changed"), { code: "CONFLICT" }));
  assert.ok(probe, "a refusal while reading the service record becomes a plan, not a thrown error");
  const owner = planFrom(probe!, VERSION).steps.find(item => item.step === "service-owner")!;
  assert.equal(owner.outcome, "cannot");
  assert.equal(owner.action, "reinstall");
  assert.equal(owner.found, "Cotal can't confirm the background service on this computer is the one it set up, so it won't change it. Download Cotal and install it again to replace the service.");
  const open = probeFailure(new CommandFailure("refused", "PERMISSION_DENIED", "the path is not protected against other local writers: /home/ada/.config is writable by every local account", { remedy: "chmod o-w /home/ada/.config" }));
  const folder = planFrom(open!, VERSION).steps.find(item => item.step === "service-owner")!;
  assert.deepEqual([folder.outcome, folder.action], ["needs-you", undefined], "installing Cotal again would not help");
  assert.equal(folder.found, "Cotal leaves its background service as it is: the path is not protected against other local writers: /home/ada/.config is writable by every local account. To put it right: chmod o-w /home/ada/.config");
  assert.equal(probeFailure(new Error("EACCES")), undefined, "anything that is not a refusal still throws");
});

await cell("W4: the spaces fix reports each space's real result and fails when one stays stopped", async () => {
  const step: RepairStep = { step: "spaces", outcome: "fix", found: "", spaces: ["alpha", "beta"] };
  const read = async () => status({ managers: [refused("alpha"), refused("beta")] });
  const ok = await startSpaces(step, read, async space => ({ space, state: "answering", restarts: 0 }));
  assert.equal(ok, "alpha and beta were started again.");
  const denied = "the space refused remote supervision (403): ask the space owner to grant your cli actor the supervise scope";
  await assert.rejects(startSpaces(step, read, async space => space === "beta" ? { ...refused("beta", denied) } : { space, state: "answering", restarts: 0 }),
    (error: Error & { native?: { code?: string } }) => /beta did not start/.test(error.message) && /alpha was started again/.test(error.message) && error.native?.code === "SPACE_NOT_STARTED");
});

await cell("W5: a move refuses when the other copy's version cannot be read or compared", () => {
  for (const version of [undefined, "nightly-7"]) {
    const owner = step({ status: undefined, statusUnknown: false, service: other(version) }, "service-owner");
    assert.equal(owner.outcome, "cannot", `version ${version}`);
    assert.equal(owner.action, "update");
    assert.equal(owner.found, "Cotal can't tell which version the other copy is, so it won't replace it with this one. Update this app, then check again.");
  }
});

await cell("W10: a row that was not checked says so and is not shown as fine", () => {
  const plan = planFrom({ status: undefined, statusUnknown: false, service: other("2.3.0") }, VERSION);
  for (const name of ["service-running", "agent-apps", "spaces"]) {
    const row = plan.steps.find(item => item.step === name)!;
    assert.equal(row.outcome, "unchecked", name);
    assert.doesNotMatch(row.found, /^Checked/, name);
  }
  const older = planFrom({ status: status({ version: "2.3.0" }), statusUnknown: false, service: { kind: "this" } }, VERSION).steps.find(item => item.step === "service-running")!;
  assert.equal(older.found, "The background service runs a different version than this app.");
  assert.equal(older.outcome, "fix");
  const newer = step({ status: status({ version: "999.0.0" }), statusUnknown: false, service: { kind: "this" } }, "service-running");
  assert.equal(newer.outcome, "ok");
  assert.equal(newer.change, undefined);
  assert.equal(step({ status: status({ version: "nightly-7" }), statusUnknown: false, service: { kind: "this" } }, "service-running").outcome, "fix");
});

await cell("W7: every step that changes the service runs inside the admission gate; the agent-apps pickup takes it itself", async () => {
  const fix = (step: RepairStep["step"]): RepairStep => ({ step, outcome: "fix", found: "f", change: step });
  const trace: string[] = [];
  let held = false;
  const gate = async <T>(run: () => Promise<T>) => { trace.push("gate"); held = true; try { return await run(); } finally { held = false; trace.push("release"); } };
  await runSteps([fix("service-owner"), fix("service-running"), fix("agent-apps"), fix("spaces"), fix("stale-registration")],
    async step => { trace.push(`${step.step}${held ? "+gate" : ""}`); return "ok"; }, undefined, undefined, gate, step => step.step === "agent-apps");
  assert.deepEqual(trace, ["gate", "service-owner+gate", "service-running+gate", "release", "agent-apps", "gate", "spaces+gate", "stale-registration+gate", "release"]);
  const blocked = await runSteps([fix("service-running"), fix("spaces")], async () => "ok", undefined, undefined,
    async () => { throw Object.assign(new Error("Wait for the current change to finish, then try again."), { code: "LIFECYCLE_BLOCKED" }); });
  assert.deepEqual(blocked.map(item => [item.step, item.changed, item.failed]), [
    ["service-running", undefined, "Another change is running on this computer. Wait for it to finish, then try again."],
    ["spaces", undefined, undefined],
  ], "a held gate fails the first step and changes nothing");
});

await cell("W8: a rolled-back move and a failed restore each get their own next step, never the same Repair", () => {
  const rolled = failedCopy({ native: { code: "MOVE_ROLLED_BACK" } });
  assert.match(rolled, /Keep using the other copy for now, and update this app before trying again\./);
  assert.match(rolled, /don't start again by themselves/);
  const restore = failedCopy({ native: { code: "MOVE_RESTORE_FAILED" } });
  assert.equal(restore, "This app's service didn't start, and the other copy's service didn't start again either, so no background service runs on this computer. This app's service can be set up again.");
});

await cell("a recorded service that can't run (gone, under App Translocation or on a read-only disk image) is moved whatever its version; a Downloads or writable-disk copy keeps the version guard", () => {
  const native = (posix: string) => posix.split("/").join(sep);
  // The probe decides `temporary` with `temporaryCopy` against this Mac's mounts, as `readProbe` does.
  const at = (entry: string, version?: string): RepairProbe => ({ status: undefined, statusUnknown: false, service: { kind: "other", installed: dirname(dirname(entry)), entry, ...(version ? { version } : {}), ...(temporaryCopy(entry, MOUNTS) ? { temporary: true } : {}) } });
  const owner = (probe: RepairProbe) => planFrom(probe, VERSION).steps.find(item => item.step === "service-owner")!;
  for (const entry of [
    ...(sep === "/" ? ["/Volumes/Cotal/Cotal.app/Contents/Resources/runtime/dist/cotal.js"] : []),
    native("/private/var/folders/xy/abc/T/AppTranslocation/1234-5678/d/Cotal.app/Contents/Resources/runtime/dist/cotal.js"),
  ]) {
    const step = owner(at(entry));
    assert.equal(step.outcome, "fix", entry);
    assert.equal(step.consent, "takeover", entry);
    assert.equal(step.found, "The background service points at a copy of Cotal that can't run from where it is now.", entry);
    assert.equal(owner(at(entry, "9.0.0")).consent, "takeover", "even a newer version there can't run, so it moves");
  }
  const gone = owner({ status: undefined, statusUnknown: false, service: { kind: "other", installed: "/opt/cotal", entry: "/opt/cotal/dist/cotal.js", missing: true } });
  assert.equal(gone.consent, "takeover", "a recorded program that no longer exists moves too");
  for (const entry of [
    // The real home's Downloads, which main's Repair treated as temporary.
    join(homedir(), "Downloads", "Cotal.app", "Contents", "Resources", "runtime", "dist", "cotal.js"),
    "/Volumes/Work/Cotal.app/Contents/Resources/runtime/dist/cotal.js",
    "/opt/cotal/dist/cotal.js",
  ]) {
    assert.equal(owner(at(entry)).outcome, "cannot", `an ordinary copy whose version can't be read keeps the W5 guard: ${entry}`);
    assert.equal(owner(at(entry, "9.0.0")).outcome, "cannot", `a newer ordinary copy is not replaced: ${entry}`);
    assert.equal(owner(at(entry, "2.3.0")).consent, "takeover", `an older ordinary copy moves with consent: ${entry}`);
  }
});

await cell("Repair from a temporary copy of this app refuses up front: no takeover, no setup, the one fix is Move", () => {
  const here = { status: undefined, statusUnknown: false, thisTemporary: true } as const;
  for (const service of [other("2.3.0"), { kind: "none" as const }, { kind: "other" as const, installed: "/opt/cotal", entry: "/opt/cotal/dist/cotal.js", missing: true }]) {
    const owner = planFrom({ ...here, service }, VERSION).steps.find(item => item.step === "service-owner")!;
    assert.equal(owner.outcome, "cannot", service.kind);
    assert.equal(owner.action, "move");
    assert.equal(owner.consent, undefined, "nothing to consent to: nothing would stop");
    assert.match(owner.found, /^This copy is running from a disk image or a temporary App Translocation folder/);
  }
  const running = planFrom({ ...here, status: status(), service: { kind: "this" } }, VERSION).steps.find(item => item.step === "service-owner")!;
  assert.equal(running.outcome, "ok", "a service this copy already runs is not refused");
});

await cell("one table for a temporary copy: translocation and a read-only volume are temporary; Applications, Downloads, a writable disk and an admin-owned folder are not", () => {
  const rows: Array<[string, boolean]> = [
    ["/private/var/folders/xy/abc/T/AppTranslocation/1234-5678/d/Cotal.app/Contents/Resources/runtime/dist/cotal.js", true],
    ["/Volumes/Cotal/Cotal.app/Contents/Resources/runtime/dist/cotal.js", true],
    ["/Volumes/Cotal 1/Cotal.app/Contents/Resources/runtime/dist/cotal.js", true],
    ["/Volumes/Work/Cotal.app/Contents/Resources/runtime/dist/cotal.js", false],
    ["/Volumes/Cotal-old/Cotal.app/Contents/Resources/runtime/dist/cotal.js", false],
    ["/Users/ada/Downloads/Cotal.app/Contents/Resources/runtime/dist/cotal.js", false],
    // A writable volume, in a folder this user can't write: an admin or .pkg install into /Applications.
    ["/Applications/Cotal.app/Contents/Resources/runtime/dist/cotal.js", false],
    ["/Users/ada/Applications/Cotal.app/Contents/Resources/runtime/dist/cotal.js", false],
  ];
  for (const [entry, temporary] of rows) assert.equal(temporaryCopy(entry, MOUNTS), temporary, entry);
  assert.equal(temporaryCopy("/Volumes/Cotal/Cotal.app/Contents/Resources/runtime/dist/cotal.js", []), false, "unreadable mounts call nothing temporary");
  assert.deepEqual(readMounts("linux"), [], "no Mac, no disk images");
});

// While an installed update hands the background service over, the app tells the plan so with a deadline (its native code
// owns the number) and the version. Until that deadline, or until the service answers on that version, Repair leaves it alone.
const PENDING_WORDS = "Cotal is finishing an update and restarts the background service itself. Nothing else changes it until the update is done.";
const guard = repairModule as unknown as { handoverPending(handover: { until: number; target: string } | undefined, version: string, status: DaemonStatus | undefined, now: number): boolean; handoverRefusal(probe: RepairProbe): string | undefined };
const NOW = 1_800_000_000_000;
const waiting = (extra: Partial<RepairProbe> = {}) => ({ statusUnknown: false, service: { kind: "this" }, handoverPending: true, ...extra }) as RepairProbe;
await cell("while an update hands over, the service still answering the old version is not offered a restart", () => {
  const running = step(waiting({ status: status({ version: "2.3.0" }) }), "service-running");
  assert.notEqual(running.outcome, "fix", "no restart is offered");
  assert.equal(running.change, undefined);
  assert.equal(running.found, PENDING_WORDS);
});
await cell("while an update hands over, a service that is not answering is not offered a start", () => {
  const running = step(waiting({ status: undefined }), "service-running");
  assert.notEqual(running.outcome, "fix", "no start is offered");
  assert.equal(running.consent, undefined);
  assert.equal(running.found, PENDING_WORDS);
});
await cell("the plan digest changes when the hand-over starts, so an approved restart cannot apply into it", () => {
  const old = status({ version: "2.3.0" });
  const before = planFrom({ status: old, statusUnknown: false, service: { kind: "this" } }, VERSION).digest;
  assert.notEqual(planFrom(waiting({ status: old }), VERSION).digest, before);
});
await cell("a hand-over is pending until the app's deadline, and not at or after it", () => {
  const old = status({ version: "2.3.0" });
  assert.equal(guard.handoverPending({ until: NOW + 50_000, target: VERSION }, VERSION, old, NOW), true);
  assert.equal(guard.handoverPending({ until: NOW + 50_000, target: VERSION }, VERSION, undefined, NOW), true);
  assert.equal(guard.handoverPending({ until: NOW + 1, target: VERSION }, VERSION, undefined, NOW), true);
  assert.equal(guard.handoverPending({ until: NOW, target: VERSION }, VERSION, undefined, NOW), false, "at the deadline Repair offers what it offers today");
  assert.equal(guard.handoverPending({ until: NOW - 1_000, target: VERSION }, VERSION, undefined, NOW), false);
  assert.equal(guard.handoverPending({ until: NOW - 3 * 86_400_000, target: VERSION }, VERSION, undefined, NOW), false, "a days-old deadline never holds Repair back");
});
await cell("a hand-over ends when the service answers on the target version, and is not held for another target or an unusable deadline", () => {
  const handover = { until: NOW + 50_000, target: VERSION };
  assert.equal(guard.handoverPending(handover, VERSION, status({ version: VERSION }), NOW), false);
  assert.equal(guard.handoverPending({ until: NOW + 50_000, target: "2.5.0" }, VERSION, undefined, NOW), false);
  assert.equal(guard.handoverPending(undefined, VERSION, undefined, NOW), false);
  assert.equal(guard.handoverPending({ until: Number.NaN, target: VERSION }, VERSION, undefined, NOW), false);
  assert.equal(guard.handoverPending({ until: -5, target: VERSION }, VERSION, undefined, NOW), false);
});
await cell("with no hand-over fact the plan is as it was: the start is offered with its consent, the restart without", () => {
  const stopped = step({ status: undefined, statusUnknown: false, service: { kind: "this" } }, "service-running");
  assert.equal(stopped.outcome, "fix");
  assert.equal(stopped.consent, "start-stopped");
  const old = step({ status: status({ version: "2.3.0" }), statusUnknown: false, service: { kind: "this" } }, "service-running");
  assert.equal(old.outcome, "fix");
  assert.match(old.change ?? "", /Restart the background service/);
});
await cell("apply refuses with its own code while the hand-over is pending, and not otherwise", () => {
  assert.equal(guard.handoverRefusal(waiting({ status: undefined })), "HANDOVER_PENDING");
  assert.equal(guard.handoverRefusal({ status: undefined, statusUnknown: false, service: { kind: "this" } }), undefined);
});
await cell("pending hand-over supersedes ownership diagnostics in the app plan and refuses apply", () => {
  const digest = "a".repeat(64);
  const services: RepairProbe["service"][] = [other("2.3.0"), other("2.5.0"), { kind: "none" }, { kind: "record", digest }, { kind: "source-edit", digest }, { kind: "lifetime", digest }, { kind: "service-removal", digest }, { kind: "service-install", digest }, { kind: "socket-in-use" }, { kind: "unverified" }];
  for (const service of services) {
    const probe = waiting({ service });
    assert.deepEqual(planFrom(probe, VERSION, true).steps, [{ step: "service-running", outcome: "unchecked", found: PENDING_WORDS }]);
    assert.equal(guard.handoverRefusal(probe), "HANDOVER_PENDING");
  }
});
await cell("the app's request may carry the hand-over fact on the plan and the apply, and nothing else with it", () => {
  const fact = { target: "2.4.0", until: NOW };
  assert.deepEqual((parseDesktopRequest({ op: "repair-plan", handover: fact }) as { handover?: unknown }).handover, fact);
  assert.deepEqual((parseDesktopRequest({ op: "repair-apply", digest: "a".repeat(64), consent: [], handover: fact }) as { handover?: unknown }).handover, fact);
  assert.equal((parseDesktopRequest({ op: "repair-plan" }) as { handover?: unknown }).handover, undefined);
  for (const bad of [{ target: "2.4.0" }, { until: NOW }, { ...fact, path: "/x" }, { target: "../x", until: NOW }, { target: "2.4.0", until: -1 }, { target: "2.4.0", until: 1.5 }, "x"]) {
    assert.throws(() => parseDesktopRequest({ op: "repair-plan", handover: bad }), /invalid/);
  }
});

await cell("the finding about the Cotal home changes no digest, also in one account's plan, and a repair in part names it", async () => {
  const home: RepairStep = { step: "cotal-home", outcome: "needs-you", found: "Cotal's folder needs repair: made up" };
  const digest = "a".repeat(64), none = { spaces: new Set<string>() };
  const moving = { pid: 1, birth: "1", version: VERSION, managers: [], receiptKey: "receipt" };
  const plans = [
    ...(["record", "source-edit", "lifetime", "service-removal", "service-install"] as const).map(kind => planFrom({ status: undefined, statusUnknown: false, service: { kind, digest } as RepairProbe["service"] }, VERSION)),
    planFrom({ status: status(), statusUnknown: false, service: other(VERSION), retainedMove: moving }, VERSION),
    planFrom({ status: undefined, statusUnknown: false, service: { kind: "this" } }, VERSION),
  ];
  for (const plan of plans) {
    const found = repairModule.scopePlan({ ...plan, steps: [...plan.steps, home] }, none), without = repairModule.scopePlan(plan, none);
    assert.deepEqual(found, without, plan.steps[0]!.step);
  }
  const plan = plans.at(-1)!, steps = [...plan.steps, home];
  const result = repairModule.resultOf(await runSteps(steps, async () => "Started."), [...plan.steps.map(item => ({ ...item, outcome: "ok" as const })), home], false);
  assert.equal(result.repaired, false);
  assert.deepEqual(result.remaining, [home]);
  assert.deepEqual(result.steps.at(-1), home, "what was done ends with the finding");
});

await cell("Windows Repair with --daemon-home checks the Cotal home", () => {
  if (process.platform !== "win32") return;
  const root = mkdtempSync(join(tmpdir(), "repair-cotal-home-"));
  // Its name holds punctuation that plain output spells in another way.
  const home = join(root, "home — one … two"), daemon = join(root, "daemon");
  const entry = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
  // Windows PowerShell can't load its own modules from another PowerShell's folders.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key.toLowerCase() !== "psmodulepath")), COTAL_HOME: home,
    XDG_CONFIG_HOME: join(root, "config"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
  try {
    for (const dir of [root, home, daemon]) { mkdirSync(dir, { recursive: true }); hardenPrivate(dir, "dir"); }
    const grant = spawnSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), [home, "/grant", "*S-1-5-32-545:(M)"], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.equal(grant.status, 0, grant.stderr);
    const result = spawnSync(process.execPath, [entry, "daemon", "repair", "--daemon-home", daemon, "--json"], { env, cwd: root, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const finding = JSON.parse(result.stdout).result.steps.find((step: RepairStep) => step.step === "cotal-home");
    assert.ok(finding, result.stdout);
    assert.ok(finding.found.includes(home) && !finding.found.includes(daemon));
    assert.match(finding.found, /SetSecurityDescriptorSddlForm/);
    for (const command of ["status", "doctor"]) {
      const run = (...args: string[]) => spawnSync(process.execPath, [entry, command, ...args], { env, cwd: root, encoding: "utf8", windowsHide: true, timeout: 60_000 });
      const json = run("--json"), said = run();
      assert.ok(JSON.parse(json.stdout).warnings.some((warning: { code: string }) => warning.code === "HOME_WRITE_PROTECTION"), `${command}: ${json.stdout}`);
      assert.doesNotMatch(json.stderr, /needs repair/, `${command} --json keeps the warning in its answer`);
      assert.match(said.stderr, /needs repair/, `${command} says it to a person`);
    }
    const repair = (...args: string[]) => spawnSync(process.execPath, [entry, "daemon", "repair", "--daemon-home", daemon, ...args], { env, cwd: root, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    const command = finding.found.split("\n")[1], printed = repair().stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line.includes("SetSecurityDescriptorSddlForm"));
    assert.deepEqual(printed, [command], "the command stands on one line of its own, letter for letter");
    const ran = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(`${printed[0]}\nif (-not $?) { exit 1 }`, "utf16le").toString("base64")], { env, encoding: "utf8", windowsHide: true, timeout: 30_000 });
    assert.equal(ran.status, 0, ran.stderr);
    assert.ok(!JSON.parse(repair("--json").stdout).result.steps.some((step: RepairStep) => step.step === "cotal-home"), "and it repairs that folder");
    // Nothing repairs a junction, so what to do belongs to the sentence and isn't offered as a command.
    const real = join(root, "real");
    renameSync(home, real);
    symlinkSync(real, home, "junction");
    const linked = JSON.parse(repair("--json").stdout).result.steps.find((step: RepairStep) => step.step === "cotal-home");
    assert.equal(linked?.found, `Cotal's folder needs repair: the Cotal home ${home} is a link, junction or other reparse point; nothing was written. Choose a real Cotal folder that you own, then try again.`);
    const told = repair().stdout.split(/\r?\n/).map(line => line.trim());
    assert.match(told.join(" "), /Choose a real Cotal folder that you own, then try again\./);
    assert.ok(!told.includes("Choose a real Cotal folder that you own, then try again."), "and it doesn't stand on a line of its own");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

await cell("CLI Repair leaves a pending desktop hand-over alone, but not an expired one", () => {
  if (process.platform !== "linux") return;
  const root = mkdtempSync(join(tmpdir(), "repair-handover-"));
  const home = join(root, "home"), config = join(root, "config"), runtime = join(root, "rt"), native = join(root, "native");
  const effects = join(root, "effects");
  const entry = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
  const version = JSON.parse(readFileSync(new URL("../../implementations/cli/package.json", import.meta.url), "utf8")).version;
  try {
    for (const dir of [home, config, runtime, native, join(home, "daemon"), join(config, "systemd/user"), join(config, "ai.cotal.desktop")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(effects, "");
    writeFileSync(join(native, "systemctl"), `#!/bin/sh\nif [ "$*" = '--user show-environment' ]; then echo "XDG_CONFIG_HOME=$XDG_CONFIG_HOME"; exit 0; fi\nprintf '%s\\n' "$*" >> '${effects}'\nexit 1\n`, { mode: 0o700 });
    const unitPath = join(config, "systemd/user/cotal-daemon.service");
    const source = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${process.execPath}" "${entry}" daemon serve\nRestart=always\n`;
    writeFileSync(unitPath, source, { mode: 0o600 });
    writeFileSync(join(home, "daemon/service-unit.json"), JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, PATH: `${native}:${process.env.PATH}`, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" };
    const run = (...args: string[]) => spawnSync(process.execPath, [entry, "daemon", "repair", ...args, "--json"], { env, cwd: root, encoding: "utf8", timeout: 30_000 });
    const plan = () => { const result = run(); assert.equal(result.status, 0, result.stderr || result.stdout); return JSON.parse(result.stdout).result; };
    const before = plan();
    assert.ok(before.steps.some((step: RepairStep) => step.consent === "start-stopped"));
    const receipt = join(config, "ai.cotal.desktop/desktop-apply.json");
    writeFileSync(receipt, JSON.stringify({ schema: 1, from: "0.0.1", target: version, phase: "installed", reopen: true, relaunchPending: true, reason: null }), { mode: 0o600 });
    const applied = run("--apply", before.digest, "--yes");
    assert.equal(readFileSync(effects, "utf8"), "", "no native service mutation was attempted");
    assert.notEqual(applied.status, 0);
    const refusal = JSON.parse(applied.stdout);
    assert.equal(refusal.error?.code, "LIFECYCLE_BLOCKED", applied.stdout);
    assert.equal(refusal.error?.cause?.code, "HANDOVER_PENDING", applied.stdout);
    assert.equal(refusal.error?.message, `${repairModule.HANDOVER_PENDING_WORDS} Nothing was changed.`, applied.stdout);
    assert.deepEqual(plan().steps, [{ step: "service-running", outcome: "unchecked", found: repairModule.HANDOVER_PENDING_WORDS }]);
    const consumed = join(config, "ai.cotal.desktop/desktop-handover.json");
    renameSync(receipt, consumed);
    assert.deepEqual(plan().steps, [{ step: "service-running", outcome: "unchecked", found: repairModule.HANDOVER_PENDING_WORDS }], "taking the app session receipt does not end the hand-over");
    const cleanup = join(home, "daemon/sign-out-cleanup");
    mkdirSync(cleanup, { mode: 0o700 });
    const item = { idp: "https://example.invalid", sub: "fixture" };
    const key = createHash("sha256").update(JSON.stringify([item.idp, item.sub])).digest("hex");
    writeFileSync(join(cleanup, `${key}.json`), JSON.stringify(item), { mode: 0o600 });
    assert.deepEqual(plan().steps, [{ step: "service-running", outcome: "unchecked", found: PENDING_WORDS }]);
    const plain = spawnSync(process.execPath, [entry, "daemon", "repair", "--plain"], { env, cwd: root, encoding: "utf8", timeout: 30_000 });
    assert.equal(plain.status, 0, plain.stderr || plain.stdout);
    assert.ok(plain.stdout.includes(PENDING_WORDS));
    assert.doesNotMatch(plain.stdout, /--apply/);
    const expired = new Date(Date.now() - 120_000);
    utimesSync(consumed, expired, expired);
    assert.ok(plan().steps.some((step: RepairStep) => step.step === "sign-out-cleanup" && step.outcome === "fix"));
    rmSync(join(cleanup, `${key}.json`));
    assert.equal(plan().digest, before.digest, "expired hand-over does not prevent ordinary repair");
    const otherSource = source.replace(entry, join(root, "missing-install/dist/cotal.js"));
    writeFileSync(unitPath, otherSource);
    writeFileSync(join(home, "daemon/service-unit.json"), JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(otherSource).digest("hex"), installedAt: new Date().toISOString() }));
    const now = new Date();
    utimesSync(consumed, now, now);
    const takeover = plan();
    assert.deepEqual(takeover.steps, [{ step: "service-running", outcome: "unchecked", found: PENDING_WORDS }], "pending hand-over suppresses the takeover offer");
    const blocked = run("--apply", takeover.digest, "--yes");
    assert.notEqual(blocked.status, 0);
    assert.equal(JSON.parse(blocked.stdout).error?.cause?.code, "HANDOVER_PENDING", blocked.stdout);
    assert.equal(readFileSync(effects, "utf8"), "", "no takeover was attempted");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const ALL_RUNNING = "Every space on this computer is running.";
const hosted = (space: string, state: HostedManager["state"], hostingIntent = true): HostedManager => ({ space, state, restarts: 0, hostingIntent });
const answering = (space: string): HostedManager => ({ ...hosted(space, "answering"), pid: 7, connectors: [{ agent: "claude", state: "available" }] });
const here = (managers: HostedManager[]) => planFrom({ status: status({ managers }), statusUnknown: false, service: { kind: "this" } }, VERSION);
const spaceRows = (managers: HostedManager[]) => here(managers).steps.filter(item => item.step === "spaces");

const LINE = {
  starting: (space: string) => `${space} is still starting. The background service is waiting for it to answer.`,
  restarted: (space: string) => `${space} is being restarted by the background service.`,
  loop: (space: string, count: string) => `${space} stopped ${count} in a row while starting. The background service is starting it again.`,
  stopped: (space: string) => `${space} is waiting for the background service to start it.`,
};
const withExits = (space: string, exitsInARow: number): HostedManager => ({ ...hosted(space, "restarting"), exitsInARow });

await cell("N1 (built by hand, not live): each not-ready state prints its own line, naming the space, as an informational row", () => {
  const cases: [HostedManager, string][] = [
    [hosted("alpha", "starting"), LINE.starting("alpha")],
    [hosted("alpha", "stopping"), LINE.restarted("alpha")],
    [hosted("alpha", "restarting"), LINE.restarted("alpha")],
    [withExits("alpha", 0), LINE.restarted("alpha")],
    [withExits("alpha", 1), LINE.loop("alpha", "1 time")],
    [withExits("alpha", 2), LINE.loop("alpha", "2 times")],
    [hosted("alpha", "stopped"), LINE.stopped("alpha")],
  ];
  for (const [manager, line] of cases) {
    const rows = spaceRows([manager]);
    assert.equal(rows.length, 1, `${manager.state}`);
    assert.equal(rows[0]!.found, line, `${manager.state}`);
    assert.equal(rows[0]!.outcome, "unchecked", `${manager.state} is informational: repair changes nothing for it`);
    assert.equal(rows[0]!.change, undefined, `${manager.state}`);
    assert.equal(rows[0]!.managerState, manager.state, "the JSON form carries the state the daemon reported");
    assert.notEqual(rows[0]!.found, ALL_RUNNING, `${manager.state}`);
  }
});

await cell("N2 (built by hand, not live): one line per not-ready space, ready spaces are not listed, and no all-running line", () => {
  const rows = spaceRows([answering("ok"), hosted("alpha", "starting"), hosted("beta", "stopping")]);
  assert.deepEqual(rows.map(item => item.found), [LINE.starting("alpha"), LINE.restarted("beta")]);
});

await cell("N3 (built by hand, not live): a space being disconnected, with no hosting intent, gets no line when stopping or stopped; a start or a restart loop always does", () => {
  assert.deepEqual(spaceRows([hosted("left", "stopped", false), hosted("going", "stopping", false)]), [{ step: "spaces", outcome: "ok", found: ALL_RUNNING }]);
  assert.equal(spaceRows([hosted("new", "starting", false)])[0]!.found, LINE.starting("new"), "a first start has no intent file yet");
  assert.equal(spaceRows([{ ...withExits("crash", 2), hostingIntent: false }])[0]!.found, LINE.loop("crash", "2 times"));
});

await cell("N4 (built by hand, not live): answering, empty and refused plans are byte for byte what they were", () => {
  assert.deepEqual(spaceRows([answering("alpha")]), [{ step: "spaces", outcome: "ok", found: ALL_RUNNING }]);
  assert.deepEqual(spaceRows([]), [{ step: "spaces", outcome: "ok", found: ALL_RUNNING }]);
  assert.deepEqual(spaceRows([refused("alpha")]), [{ step: "spaces", outcome: "fix", spaces: ["alpha"], found: "1 space has stopped on this computer.", change: "Start those spaces again." }]);
  assert.deepEqual(spaceRows([refused("beta", STALE)]), [{ step: "spaces", outcome: "ok", found: ALL_RUNNING }], "a refused space repair leaves alone is as before");
});

await cell("N5 (built by hand, not live): a refused space and a starting one give the fix row and the line, and the fix names only the refused one", () => {
  const rows = spaceRows([refused("alpha"), hosted("beta", "starting")]);
  assert.deepEqual(rows.map(item => [item.outcome, item.space, item.spaces]), [["fix", undefined, ["alpha"]], ["unchecked", "beta", undefined]]);
});

await cell("N6 (built by hand, not live): the digest does not change when a Manager moves between states, so a plan is not refused as changed", () => {
  const settled = here([answering("alpha")]).digest;
  for (const state of ["starting", "stopping", "restarting", "stopped"] as const) assert.equal(here([hosted("alpha", state)]).digest, settled, state);
  assert.notEqual(here([refused("alpha")]).digest, settled, "a fix still changes the digest");
});

/** What an approval meets: today's plan, looked at with the digest that comes back. */
const probeOf = (managers: HostedManager[], extra: Partial<DaemonStatus> = {}): RepairProbe => ({ status: status({ managers, ...extra }), statusUnknown: false, service: { kind: "this" } });
const planOf = (probe: RepairProbe) => planFrom(probe, VERSION);
const stoppedOnes = (plan: { steps: readonly RepairStep[] }) => plan.steps.find(item => item.step === "spaces" && item.outcome === "fix")?.spaces ?? [];

await cell("N13 (built by hand, not live): an approved plan holds while the service starts its stopped spaces again, in every group and state", async () => {
  const names = ["alpha", "beta", "gamma"], connector = (space: string): HostedManager => ({ ...refused(space), startupFailure: "connector-setup-failed" });
  let compared = 0;
  for (const stop of [refused, connector]) {
    const approved = planOf(probeOf(names.map(space => stop(space))));
    assert.deepEqual(stoppedOnes(approved), names);
    for (const state of ["starting", "restarting", "answering"] as const) for (let group = 1; group < 8; group++) {
      const now = probeOf(names.map((space, at) => group & 1 << at ? hosted(space, state) : stop(space)));
      const label = `${stop === refused ? "" : "connectors, "}${state}, ${names.filter((_, at) => group & 1 << at).join(" and ")}`;
      if (compared === 0) console.log(`  N13 approved ${approved.digest.slice(0, 12)} ${JSON.stringify(stoppedOnes(approved))}; read again ${planOf(now).digest.slice(0, 12)} ${JSON.stringify(stoppedOnes(planOf(now)))}`);
      assert.notEqual(planOf(now).digest, approved.digest, `${label}: read again, the plan is another one`);
      const found = planOf(probeAsApproved(now, approved, planOf));
      assert.equal(found.digest, approved.digest, label);
      assert.deepEqual(stoppedOnes(found), names, label);
      const started: string[] = [];
      await startSpaces(found.steps.find(item => item.step === "spaces" && item.outcome === "fix")!, async () => now.status, async space => { started.push(space); return { space, state: "answering", restarts: 0 }; });
      assert.deepEqual(started, names.filter((_, at) => !(group & 1 << at)), `${label}: only a space that is still stopped is started`);
      compared++;
    }
  }
  assert.equal(compared, 42);
});

await cell("N14 (built by hand, not live): any other change leaves an approved plan refused", () => {
  const approved = planOf(probeOf([refused("alpha"), refused("beta")])), going = hosted("alpha", "starting");
  const changes: Record<string, RepairProbe> = {
    "another space stopped": probeOf([going, refused("beta"), refused("gamma")]),
    "another space stopped, and both named ones go": probeOf([going, hosted("beta", "answering"), refused("gamma")]),
    "a named space was turned off here": probeOf([going, hosted("beta", "stopped", false)]),
    "a named space that starts is being turned off": probeOf([hosted("alpha", "starting", false), refused("beta")]),
    "a named space is gone": probeOf([refused("beta")]),
    "a named space needs its old registration removed": probeOf([going, refused("beta", STALE)]),
    "the space needs a new registration": probeOf([going, refused("beta")], { serviceIdentityRepair: [{ space: "alpha" }] }),
    "another installation runs the service": { ...probeOf([going, refused("beta")]), service: other(VERSION) },
    "the service runs another version": probeOf([going, refused("beta")], { version: "2.3.0" }),
    "the service is not running": { status: undefined, statusUnknown: false, service: { kind: "this" } },
  };
  for (const [label, now] of Object.entries(changes)) {
    assert.equal(probeAsApproved(now, approved, planOf), now, `${label}: nothing is found`);
    assert.notEqual(planOf(now).digest, approved.digest, label);
  }
  assert.equal(Object.keys(changes).length, 10);
});

await cell("N16 (built by hand, not live): spaces that run as usual don't use up the search, and the search ends", () => {
  const some = (count: number, item: (space: string) => HostedManager) => Array.from({ length: count }, (_, at) => item(`space-${String(at).padStart(2, "0")}`));
  const connector = (space: string): HostedManager => ({ ...refused(space), startupFailure: "connector-setup-failed" });
  /** The approved plan's stopped spaces, today's managers, and how many plans finding them took. */
  const look = (then: HostedManager[], now: HostedManager[]) => {
    const approved = planOf(probeOf(then)), today = probeOf(now);
    let plans = 0;
    const began = performance.now(), found = probeAsApproved(today, approved, probe => { plans++; return planOf(probe); });
    return { found: found !== today && planOf(found).digest === approved.digest, stopped: stoppedOnes(planOf(found)), plans, took: Math.round(performance.now() - began) };
  };
  const twelve = some(12, answering), at = (managers: HostedManager[], ...items: HostedManager[]) => [...managers, ...items];
  const one = look(at(twelve, refused("alpha")), at(twelve, hosted("alpha", "starting")));
  assert.deepEqual([one.found, one.stopped, one.plans], [true, ["alpha"], 2], "one of thirteen: today's plan, then the one that starts");
  const two = look(at(twelve, refused("alpha"), refused("beta")), at(twelve, hosted("alpha", "starting"), hosted("beta", "restarting")));
  assert.deepEqual([two.found, two.stopped, two.plans], [true, ["alpha", "beta"], 30], "two of fourteen: today's plan, each one of both kinds, then the two that start");
  const thirty = some(30, answering), last = thirty.slice(-2).map(manager => manager.space);
  const pair = look(thirty.map(manager => last.includes(manager.space) ? connector(manager.space) : manager), thirty);
  assert.deepEqual([pair.found, pair.stopped, pair.plans], [true, last, 931], "the last two of thirty that all run by now");
  const eight = look(some(8, refused), some(8, space => hosted(space, "starting")));
  assert.deepEqual([eight.found, eight.stopped.length], [true, 8], "eight that go at once");
  const most = look(some(20, refused), some(20, space => hosted(space, "starting")));
  assert.deepEqual([most.found, most.stopped, most.plans], [false, [], 1001], "twenty that go at once are refused, after today's plan and 1000 others");
  console.log(`  N16 plans made: ${[one, two, pair, eight, most].map(item => `${item.plans} in ${item.took} ms`).join(", ")}`);
});

await cell("N15 (built by hand, not live): one account's approved plan looks at that account's spaces only", () => {
  const scope = { spaces: new Set(["alpha", "beta"]) }, before = probeOf([refused("alpha"), refused("beta"), refused("theirs")]);
  const digest = scopePlan(planOf(before), scope).digest, found = (now: RepairProbe) => probeAsApproved(now, { digest, scope }, planOf);
  const now = probeOf([hosted("alpha", "starting"), refused("beta"), hosted("theirs", "starting")]);
  assert.notEqual(scopePlan(planOf(now), scope).digest, digest);
  assert.deepEqual(stoppedOnes(scopePlan(planOf(found(now)), scope)), ["alpha", "beta"]);
  assert.equal(found(now).status?.managers?.find(manager => manager.space === "theirs")?.state, "starting", "the other account's space stays as it was read");
  const many = Array.from({ length: 12 }, (_, at) => hosted(`theirs-${at}`, "starting"));
  assert.equal(scopePlan(planOf(found(probeOf([hosted("alpha", "answering"), refused("beta"), ...many]))), scope).digest, digest, "and doesn't count");
});

await cell("N7 (built by hand, not live): applying runs nothing for a not-ready space and starts none", async () => {
  const steps = here([hosted("alpha", "starting"), hosted("beta", "stopping")]).steps;
  let calls = 0;
  const done = await runSteps(steps, async () => { calls++; return "x"; });
  assert.equal(calls, 0, "no step ran");
  assert.ok(done.every(item => item.changed === undefined && item.failed === undefined));
  const started: string[] = [];
  const said = await startSpaces({ step: "spaces", outcome: "fix", found: "", spaces: ["alpha", "beta"] }, async () => status({ managers: [hosted("alpha", "starting"), hosted("beta", "stopping")] }), async space => { started.push(space); return { space, state: "answering", restarts: 0 }; });
  assert.deepEqual(started, [], "startSpaces never signals a Manager the service is handling");
  assert.equal(said, "Nothing needed to start.");
});

await cell("N8 (built by hand, not live): a plan for one account lists only its own not-ready spaces", () => {
  const plan = here([hosted("alpha", "starting"), hosted("beta", "restarting"), refused("gamma")]);
  const own = (...names: string[]) => repairModule.scopePlan(plan, { spaces: new Set(names) }).steps.filter(item => item.step === "spaces");
  assert.deepEqual(own("alpha").map(item => [item.outcome, item.space]), [["unchecked", "alpha"]]);
  assert.deepEqual(own("alpha", "gamma").map(item => [item.outcome, item.space, item.spaces]), [["fix", undefined, ["gamma"]], ["unchecked", "alpha", undefined]]);
  assert.deepEqual(own("other"), [{ step: "spaces", outcome: "ok", found: ALL_RUNNING }]);
  assert.equal(repairModule.scopePlan(plan, { spaces: new Set(["alpha"]) }).digest, repairModule.scopePlan(here([answering("alpha"), hosted("beta", "restarting"), refused("gamma")]), { spaces: new Set(["alpha"]) }).digest);
});

await cell("N9 (built by hand, not live): the account's copy of a not-ready row has its own sentence, no space name and no start-again change", async () => {
  const { ackStep } = await import("../daemon/cloud-repair.js");
  const sent = ackStep(spaceRows([hosted("alpha", "starting")])[0]!, slug => slug);
  assert.deepEqual([sent.outcome, sent.found, sent.change], ["unchecked", "Some spaces on this computer are still starting.", undefined]);
  for (const state of ["stopping", "restarting", "stopped"] as const) {
    const row = ackStep(spaceRows([hosted("alpha", state)])[0]!, slug => slug);
    assert.deepEqual([row.found, row.change], ["Some spaces on this computer are still starting.", undefined], state);
  }
});

await cell("N10 (built by hand, not live): the waiting Next applies only when every not-ready line is a waiting one", () => {
  const waits = (managers: HostedManager[]) => repairModule.waitsOnManagers(here(managers).steps);
  assert.equal(waits([hosted("a", "starting")]), true);
  assert.equal(waits([hosted("a", "stopping"), withExits("b", 2)]), true);
  assert.equal(waits([hosted("a", "stopped")]), true, "a stopped Manager with a hosting intent waits for the service too");
  assert.equal(waits([hosted("a", "starting"), hosted("b", "stopped")]), true);
  assert.equal(waits([hosted("left", "stopped", false)]), false, "a space being disconnected has no line, so no Next");
  assert.equal(waits([answering("a")]), false);
  assert.equal(waits([refused("a")]), false);
});

await cell("N11 (built by hand, not live): startSpaces words an answering start and a starting one apart, answering first", async () => {
  const status3 = status({ managers: [refused("a"), refused("b"), refused("c")] });
  const run = (replies: Record<string, HostedManager["state"]>) => startSpaces({ step: "spaces", outcome: "fix", found: "", spaces: ["a", "b", "c"] }, async () => status3, async space => ({ space, state: replies[space]!, restarts: 0 }));
  assert.equal(await run({ a: "answering", b: "answering", c: "answering" }), "a, b, and c were started again.");
  assert.equal(await run({ a: "starting", b: "starting", c: "starting" }), "a, b, and c are starting again.");
  assert.equal(await run({ a: "starting", b: "answering", c: "answering" }), "b and c were started again. a is starting again.");
  assert.equal(await run({ a: "answering", b: "starting", c: "starting" }), "a was started again. b and c are starting again.");
});

await cell("N12 (built by hand, not live): an apply result leaves state rows out of what was done and carries the waiting flag from the new check", () => {
  const before = here([refused("alpha"), hosted("beta", "starting")]).steps;
  const done = before.map(item => item.outcome === "fix" ? { ...item, changed: "alpha is starting again." } : item);
  const after = here([hosted("alpha", "starting"), hosted("beta", "starting")]).steps;
  const result = repairModule.resultOf(done, after, false);
  assert.equal(done.filter(item => item.step === "spaces").length, 2, "the plan had the fix row and the state row");
  assert.deepEqual(result.steps.filter(item => item.step === "spaces").map(item => [item.outcome, item.changed]), [["fix", "alpha is starting again."]], "the state row is not under what was done");
  assert.equal(result.repaired, true, "a Manager still starting is not left to fix");
  assert.equal(result.waiting, true, "the new check finds Managers still starting");
  assert.equal(repairModule.resultOf(done, here([answering("alpha")]).steps, false).waiting, undefined, "every space answers: no waiting flag");
  assert.equal(repairModule.resultOf(done, here([hosted("alpha", "stopped")]).steps, false).waiting, true, "a stopped Manager with a hosting intent waits for the service too");
  assert.equal(repairModule.resultOf(done, here([hosted("left", "stopped", false)]).steps, false).waiting, undefined, "a space being disconnected has no line");
  assert.equal(repairModule.resultOf(done, undefined, false).waiting, undefined, "a new check that could not be read says nothing");
  assert.equal(repairModule.resultOf(done, after, true).repaired, false);
});

await cell("N13 (built by hand, not live): the account's ack carries state rows for the first 8 spaces by name; the ninth is left out", async () => {
  const { stateRowsCapped, ACK_MAX_STATE_ROWS } = await import("../daemon/cloud-repair.js");
  assert.equal(ACK_MAX_STATE_ROWS, 8);
  const names = ["i", "h", "g", "f", "e", "d", "c", "b", "a"];
  const rows = here([...names.map(space => hosted(space, "starting")), refused("zed")]).steps;
  const kept = stateRowsCapped(rows);
  assert.deepEqual(kept.filter(item => item.managerState !== undefined).map(item => item.space).sort(), ["a", "b", "c", "d", "e", "f", "g", "h"], "the ninth by name, i, is left out");
  assert.equal(kept.filter(item => item.outcome === "fix").length, 1, "a fix row is never capped");
  assert.equal(stateRowsCapped(rows.slice(0, 3)).length, rows.slice(0, 3).length, "a few rows are all kept");
});

await cell("a space that refused this computer's registration without a reason is offered a new one, asks first and leaves an account's own plan as it was", () => {
  const refusing = (space: string, instance?: string, more: Partial<HostedManager> = {}): HostedManager => ({ ...refused(space, "the space refused this Manager"), startupFailure: "permission-denied", ...(instance ? { refusedInstance: instance } : {}), ...more }) as HostedManager;
  const plan = here([refusing("alpha", "old-instance"), answering("beta")]), offers = (from: typeof plan) => from.steps.filter(item => item.step === "service-registration");
  assert.deepEqual(offers(plan).map(({ space, outcome, consent, refusedHost }) => ({ space, outcome, consent, refusedHost })), [{ space: "alpha", outcome: "fix", consent: "replace-service-registration", refusedHost: true }]);
  assert.match(offers(plan)[0]!.change ?? "", /^Register this computer again\. If the space accepts it, agents that still run from the old registration stop\.$/);
  assert.ok(plan.steps.findIndex(item => item.refusedHost) < plan.steps.findIndex(item => item.step === "spaces" && item.outcome === "fix"), "it stands before the start");
  // Nothing to replace: a named reason or another failure, a Manager that runs, a space this computer doesn't host or is leaving.
  for (const managers of [[refusing("alpha")], [{ ...answering("alpha"), refusedInstance: "old-instance" }], [refusing("alpha", "old-instance", { hostingIntent: false })], [refusing("alpha", "old-instance", { registrationCleanup: "pending" })]]) assert.deepEqual(offers(here(managers)), [], JSON.stringify(managers));
  assert.notEqual(plan.digest, here([refusing("alpha"), answering("beta")]).digest);
  // The space's service has a registration of its own to repair first.
  const both = planOf(probeOf([refusing("alpha", "old-instance")], { serviceIdentityRepair: [{ space: "alpha" }] }));
  assert.deepEqual(offers(both).map(item => item.refusedHost), [undefined]);
  // Another installation holds the service: nothing of its registrations is offered.
  assert.deepEqual(offers(planFrom({ status: status({ managers: [refusing("alpha", "old-instance")] }), statusUnknown: false, service: other(VERSION) }, VERSION)), []);
  const own = scopePlan(plan, { spaces: new Set(["alpha"]) });
  assert.deepEqual([offers(own), own.steps.filter(item => item.step === "spaces" && item.outcome === "fix").map(item => item.spaces)], [[], [["alpha"]]], "a repair from the account starts the space and replaces nothing");
});

const CELLS = 41;
if (failed.length) { console.log(`${failed.length} of ${CELLS} cells failed`); process.exit(1); }
