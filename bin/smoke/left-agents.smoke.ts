/** On Linux an agent keeps running without its Manager, for that Manager's next start. A computer that leaves the space has no next start. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { registry, type AuthProvider } from "@cotal-ai/core";
import { remoteManagerClient } from "@cotal-ai/manager";
import { adoptSeat, launchSeat, processStartToken, type SeatRecord } from "@cotal-ai/seat";
import { makeSeatRoot, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { recordMesh, workspaceSecretStore } from "@cotal-ai/workspace";
import { createAccountReconciler } from "../daemon/account-reconcile.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { AgentsStillRun } from "../daemon/left-agents.js";
import { processBirth } from "../daemon/lifetime.js";
import { reviewAgentRows } from "../daemon/logout-computer.js";
import { bindManagerCleanup, managerCleanupFile, readManagerCleanup, writeManagerCleanup } from "../daemon/manager-cleanup.js";
import { platformManagerHost } from "../daemon/manager-host-platform.js";
import { recoverHostedManagerCleanup } from "../daemon/manager-hosted-ops.js";
import { managerRenewal } from "../daemon/manager-renewal.js";
import { createHostedManagers, daemonManagerRoot } from "../daemon/manager.js";
import { recordedManagerInvocation, type ManagerControl } from "../daemon/manager-unit.js";
import { clearWithdrawal, daemonManagerIntentFile, withdrawalFile, withdrawalFor, writeManagerWithdrawal, type ManagerInvocation } from "../daemon/manager-withdrawal.js";
import { createServiceConnections } from "../daemon/service.js";

if (process.platform !== "linux") {
  console.log("LEFT AGENTS: not run here, only Linux keeps an agent running without its Manager");
  process.exit(0);
}

let checks = 0;
const check = (name: string, value: unknown) => { assert.ok(value, name); checks++; console.log(`  ✓ ${name}`); };
const alive = (rec: SeatRecord) => processStartToken(rec.childPid) === rec.childStart;
const scratch = makeSeatRoot("cotal-left-");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
// The custody folder lies under HOME, and a socket's path has to stay short.
const home = join(scratch, ".cotal"), seatRoot = join(home, "seats"), seats: SeatRecord[] = [];
Object.assign(process.env, smokeTelemetryOff, { HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config"), COTAL_SKIP_CONNECTOR_SEED: "1" });
process.env.COTAL_HOME = home;
mkdirSync(seatRoot, { recursive: true, mode: 0o700 });

/** The space's own answer when it is asked to forget this computer's Manager. */
const removals: string[] = [];
let stillAnswers = false;
const provider = { kind: "auth-provider", name: "left-fixture", deregisterEndpoint: async ({ request }: { request: { space: string; instanceId: string } }) => {
  if (stillAnswers) return { ...request, state: "refused", condition: "instance-answered" };
  removals.push(request.space);
  return { v: 1, kind: "endpoint-deregister", space: request.space, endpoint: "manager", instanceId: request.instanceId, state: "removed", removedSpecRevision: 1, removedStatusRevision: null };
} } as unknown as AuthProvider;
registry.register(provider);

/** A space whose Manager has run here and has ended. Answers the instance it had. */
function space(name: string): string {
  const root = daemonManagerRoot(name, home);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const { instanceId } = remoteManagerClient.loadOrCreateRemoteManagerIdentity(root, name), storeIdentity = workspaceSecretStore(root).identity;
  assert.ok(storeIdentity.kind === "fs");
  writeManagerCleanup(home, { version: 1, space: name, provider: provider.name, root, storeIdentity, instanceId, phase: "hosted" });
  return instanceId;
}
/** An agent of that Manager. Its Manager released it at its own stop, so it is held for the next start. */
async function held(name: string, spaceName: string, instance: string, lifecycle: string): Promise<SeatRecord> {
  const rec = launchSeat({ root: seatRoot, name, cwd: process.cwd(), space: spaceName, managerInstanceId: instance, holdLifecycleUid: lifecycle,
    spec: { command: process.execPath, args: ["-e", "setInterval(()=>process.stdout.write('tick\\n'),100)"], env: { PATH: process.env.PATH ?? "" } } });
  seats.push(rec);
  assert.equal((await (await adoptSeat(rec)).releaseConfirmed()).state, "held");
  return rec;
}
/** An agent that can't be ended: its custodian is gone, and its process is this one. Answers what takes it away. */
function stuck(digit: string, like: SeatRecord, spaceName: string, managerInstanceId: string): () => void {
  const id = digit.repeat(32), dir = join(seatRoot, id);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "record.json"), `${JSON.stringify({ ...like, id, socket: join(dir, "seat.sock"), space: spaceName, managerInstanceId, childPid: process.pid, childStart: processStartToken(process.pid) })}\n`, { mode: 0o600 });
  return () => rmSync(dir, { recursive: true });
}
const refusalOf = (run: Promise<unknown>) => run.then(() => undefined, (error: unknown) => error instanceof AgentsStillRun ? error : assert.fail(String(error)));
/** A Manager's start in a space that ended the instances in `retired` together with the person's access, with everything the daemon's entry does around it. */
function renewedStart(name: string, retired: (instanceId: string, asked: number) => string | undefined, hooks = managerRenewal(home, name), asksAnew?: (error: unknown) => boolean) {
  const root = daemonManagerRoot(name, home), asked: { instanceId: string; keys: string[]; saved: string | undefined; bound: string | undefined; agents: number }[] = [];
  recordMesh({ space: name, server: "nats://127.0.0.1:9", root, mode: "user", userAuth: { provider: provider.name, idp: { url: "http://127.0.0.1:9", issuer: "http://127.0.0.1:9", audience: "left" } }, origin: "manual", ts: new Date().toISOString() });
  const run = remoteManagerClient.prepareRemoteManager({ root, space: name, ended: hooks.identityEnded, replaced: hooks.identityReplaced, asksAnew,
    prepare: async (identity) => {
      const bound = readManagerCleanup(home, name)?.instanceId;
      if (!asksAnew || !asked.length) bindManagerCleanup(home, name, identity.instanceId);
      asked.push({ instanceId: identity.instanceId, keys: [identity.lifecycleUid, ...Object.values(identity.identities).map(({ id }) => id)], saved: remoteManagerClient.loadRemoteManagerInstanceId(root, name), bound,
        agents: seats.filter(rec => rec.space === name && alive(rec)).length });
      const refusal = retired(identity.instanceId, asked.length);
      if (refusal) throw Object.assign(new Error(`refused: ${refusal}`), { status: 403, refusal });
      return "material";
    } });
  return { root, asked, run };
}
const native = { verify: platformManagerHost.verify, signal: platformManagerHost.signal }, printed = console.error;

try {
  const LEFT = space("left"), STAYS = space("stays");
  const first = await held("first", "left", LEFT, "leftagentlifecycleuid000001"), second = await held("second", "left", LEFT, "leftagentlifecycleuid000002");
  const others = [await held("other", "stays", STAYS, "stayagentlifecycleuid000001"), await held("elsewhere", "left", "instanceofanothercotalhome0", "stayagentlifecycleuid000002")];
  const managers = createHostedManagers(home);
  const asked = await reviewAgentRows(["left", "stays", "never-here"], managers);
  check("the question before leaving says that the running agents aren't known, never that there are none", asked[0]!.agents === null && asked[1]!.agents === null);
  check("control: a space without such an agent has none", asked[2]!.agents?.length === 0);

  await managers.disconnect("left");
  check("leaving the space ends every agent that ran from it", !alive(first) && !alive(second));
  check("an agent of another space runs on, and so does one of another Cotal home in the same space", others.every(alive) && await managers.agentsLeft("stays"));
  check("the space forgot this computer's Manager, and nothing is left to ask about", removals.join() === "left" && (await reviewAgentRows(["left"], managers))[0]!.agents?.length === 0);

  // An agent that doesn't end, while the space's server answers.
  const free = stuck("e", others[0]!, "lost", space("lost"));
  const refused = await refusalOf(managers.disconnect("lost")), shown = managers.status("lost");
  check("an agent that doesn't end keeps the space from counting as left, and the refusal says what to do", refused?.message === "1 agent of this space is still running" && /service-disconnect --space lost/.test(refused.remedy ?? ""));
  check("everything else of the removal is done", removals.join() === "left,lost" && shown.registrationCleanup === "pending" && shown.agentsLeft === true && !shown.hostingIntent && !existsSync(managerCleanupFile(home, "lost")));
  const later = createHostedManagers(home);
  await later.preflightDisconnect("lost");
  await refusalOf(later.disconnect("lost"));
  check("another try, also after the service has restarted, asks the space nothing again", removals.join() === "left,lost" && later.status("lost").agentsLeft === true);
  free();
  await later.disconnect("lost");
  check("once the agent is gone the same step finishes", removals.join() === "left,lost" && later.status("lost").state === "stopped" && later.status("lost").registrationCleanup === undefined);

  // The same, left without its server.
  const instance = space("away"), freeAway = stuck("d", others[0]!, "away", instance);
  await refusalOf(managers.disconnect("away", { local: true }));
  check("without the server, what names this computer's Manager stays for another try", readManagerCleanup(home, "away")?.phase === "pending" && readManagerCleanup(home, "away")?.instanceId === instance);
  freeAway();
  await createHostedManagers(home).resume();
  check("the next start of the service finishes it", removals.join() === "left,lost,away" && !existsSync(managerCleanupFile(home, "away")));

  // A record that can't be read.
  space("unread");
  const broken = join(seatRoot, "c".repeat(32)), record = join(broken, "record.json"), log: string[] = [];
  mkdirSync(broken, { mode: 0o700 });
  writeFileSync(record, "{not json", { mode: 0o600 });
  const custodian = createServer(() => {});
  await new Promise<void>(resolve => custodian.listen(join(broken, "seat.sock"), resolve));
  const last = await held("last", "unread", readManagerCleanup(home, "unread")!.instanceId!, "leftagentlifecycleuid000003");
  const unread = await refusalOf(managers.disconnect("unread", { local: true }));
  check("a record that can't be read, with somebody listening, means that Cotal can't tell, and is named", unread?.message.includes(`couldn't read ${record}`) && unread.message.includes("can't tell"));
  check("an agent beside it is ended all the same", !alive(last));
  await new Promise<void>(resolve => custodian.close(() => resolve()));
  console.error = (...args: unknown[]) => { log.push(args.map(String).join(" ")); };
  await managers.disconnect("unread", { local: true });
  await managers.disconnect("stays", { local: true });
  console.error = printed;
  check("with nobody listening it is passed over, stays where it is and is logged once", existsSync(record) && log.filter(line => line.includes(record)).length === 1);
  check("the other space's agent ended once that space was left", !alive(others[0]!) && alive(others[1]!));

  // A space that ended this computer's Manager with the person's access, which the person has again.
  const back = space("back"), backAgent = await held("back", "back", back, "backagentlifecycleuid000001"), refused403 = (run: Promise<unknown>) => run.then(() => "started", (error: Error) => error.message);
  const other403 = renewedStart("back", () => "scope-missing");
  check("control: another refusal starts nothing, and the identity, the agent and the registration stay", await refused403(other403.run) === "refused: scope-missing" && other403.asked.length === 1
    && remoteManagerClient.loadRemoteManagerInstanceId(other403.root, "back") === back && alive(backAgent) && !removals.includes("back"));
  const cut = renewedStart("back", id => id === back ? "instance-retired" : undefined, { ...managerRenewal(home, "back"), identityEnded: async () => { throw new Error("cut off"); } });
  check("a start that is cut off before the agents have ended leaves the old identity, by which the next one finds them", await refused403(cut.run) === "cut off" && remoteManagerClient.loadRemoteManagerInstanceId(cut.root, "back") === back && alive(backAgent));
  const renewed = renewedStart("back", id => id === back ? "instance-retired" : undefined), { state, material } = await renewed.run, [old, fresh] = renewed.asked;
  check("an ended Manager is replaced once: the new one asks under its own id, its own lifecycle and five new keys", material === "material" && renewed.asked.length === 2 && old!.instanceId === back && fresh!.instanceId === state.instanceId && state.instanceId !== back
    && fresh!.keys.length === 6 && new Set([...old!.keys, ...fresh!.keys]).size === 12);
  check("before it asks, the old agents have ended, the space has forgotten the old registration, and both records name the new one", old!.agents === 1 && fresh!.agents === 0 && removals.filter(name => name === "back").length === 1
    && fresh!.saved === state.instanceId && fresh!.bound === state.instanceId && readManagerCleanup(home, "back")?.phase === "hosted");
  const always = renewedStart("back", () => "instance-retired");
  check("a second refusal of the same kind ends the start and makes no third identity", await refused403(always.run) === "refused: instance-retired" && always.asked.length === 2
    && remoteManagerClient.loadRemoteManagerInstanceId(always.root, "back") === always.asked[1]!.instanceId);
  const before = readManagerCleanup(home, "back")!.instanceId!;
  stillAnswers = true;
  const kept = renewedStart("back", id => id === before ? "instance-retired" : undefined), keptWhy = await refused403(kept.run);
  check("a registration that the space doesn't give up stops the start, and its record stays for the next one", /still answers in back/.test(keptWhy) && kept.asked.length === 1 && readManagerCleanup(home, "back")?.instanceId === before && remoteManagerClient.loadRemoteManagerInstanceId(kept.root, "back") !== before);
  stillAnswers = false;
  check("which removes it", await recoverHostedManagerCleanup(home, "back", undefined) === undefined && readManagerCleanup(home, "back")?.instanceId === remoteManagerClient.loadRemoteManagerInstanceId(kept.root, "back"));

  // The person has this computer registered again after a refusal that names no reason. The new identity asks first.
  const again = space("again"), againAgent = await held("again", "again", again, "backagentlifecycleuid000002"), chosen = () => true;
  const stays = (start: ReturnType<typeof renewedStart>) => remoteManagerClient.loadRemoteManagerInstanceId(start.root, "again") === again
    && readManagerCleanup(home, "again")?.instanceId === again && alive(againAgent) && !removals.includes("again");
  const unasked = renewedStart("again", () => "no-reason", undefined, () => false);
  check("control: without the person's choice a refused registration asks once and stays", await refused403(unasked.run) === "refused: no-reason" && unasked.asked.length === 1 && stays(unasked));
  const denied = renewedStart("again", (_, asked) => `no-reason-${asked}`, undefined, chosen);
  check("a space that refuses the new registration too leaves the old one, its agent and its records, and its last word is the refusal", await refused403(denied.run) === "refused: no-reason-2" && denied.asked.length === 2
    && denied.asked[1]!.instanceId !== again && denied.asked[1]!.saved === again && denied.asked[1]!.bound === again && stays(denied));
  const accepted = renewedStart("again", id => id === again ? "no-reason" : undefined, undefined, chosen), { state: registered } = await accepted.run;
  check("a space that accepts it has the new one under six new keys, and only then the old agents end and the old registration goes", accepted.asked.length === 2 && accepted.asked[1]!.instanceId === registered.instanceId && registered.instanceId !== again
    && new Set(accepted.asked.flatMap(({ keys }) => keys)).size === 12 && accepted.asked[1]!.agents === 1 && !alive(againAgent) && removals.filter(name => name === "again").length === 1
    && remoteManagerClient.loadRemoteManagerInstanceId(accepted.root, "again") === registered.instanceId && readManagerCleanup(home, "again")?.instanceId === registered.instanceId);

  // The record of a removal, which tells a Manager why it stops.
  const binding = { owner: "a".repeat(64), session: "b".repeat(64), id: "fixture-space", revision: 1 };
  const target: ManagerInvocation = { unit: "cotal-manager-0.service", invocation: "0".repeat(32), launch: "0".repeat(64), binding };
  space("word");
  const file = withdrawalFile(daemonManagerIntentFile("word", home)), why = () => withdrawalFor(home, "word", target);
  const none = why();
  writeManagerWithdrawal(home, "word", target, false);
  const spaceOff = why(), other = withdrawalFor(home, "word", { ...target, invocation: "1".repeat(32) });
  writeManagerWithdrawal(home, "word", target, true);
  const local = why();
  writeManagerWithdrawal(home, "word", target, true, true);
  const over = why();
  writeFileSync(file, "{", { mode: 0o600 });
  const damaged = why();
  assert.deepEqual({ none, spaceOff, other, local, over, damaged }, { none: undefined, spaceOff: "space", other: undefined, local: "local", over: undefined, damaged: undefined });
  check("only an unfinished removal of this very launch ends a Manager's agents", true);
  const reconciler = createAccountReconciler(home, createServiceConnections(home), managers), turnedOn: boolean[] = [];
  for (const [isLocal, completed] of [[false, false], [true, false], [true, true]] as const) {
    writeManagerWithdrawal(home, "word", target, isLocal, completed);
    reconciler.localAddition("word");
    turnedOn.push(!existsSync(file));
  }
  check("turning the space on takes back every record of its removal", turnedOn.length === 3 && turnedOn.every(Boolean));

  // A removal whose stop fails, and the space is turned on again. The Manager's process is this one.
  const name = "failed", instanceId = space(name), paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: scratch }), where = platformManagerHost.location(home, name, paths);
  const nonce = "ab".repeat(32), launch = createHash("sha256").update(nonce).digest("hex"), invocation = "c".repeat(32), version = "0.0.1", frames: unknown[] = [];
  const keep = (path: string, value: object) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
  keep(where.file, { v: 1, nonce, version, binding });
  keep(where.identity, { pid: process.pid, birth: processBirth(process.pid), launch, invocation });
  const intent = daemonManagerIntentFile(name, home);
  keep(intent, { v: 1, space: name });
  platformManagerHost.verify = async () => invocation;
  platformManagerHost.signal = async () => { throw new Error("the system refuses to signal it"); };
  const control: ManagerControl = async (_space, _launch, sent) => {
    const { kind, attemptId, op } = sent as Record<string, unknown>;
    frames.push(kind);
    if (kind === "hello") return { v: 1, version, launch, observations: [{ kind: "manager-ready", instanceId }] };
    if (kind === "machine-generation") return { kind: "machine-generation-result", attemptId, op, ok: true, seats: 1 };
    throw new Error("no answer");
  };
  // The first look at it can't ask the Manager for its status, so the service holds it back until the second.
  const service = async () => { const own = createHostedManagers(home, undefined, undefined, undefined, undefined, paths, control); await own.attachUnits(); await own.attachUnits(); return own; };
  const stops = () => frames.filter(kind => kind === "stop").length;
  const hosting = await service();
  assert.ok(hosting.hasLiveChild(name), "the stand-in Manager was not adopted");
  await assert.rejects(hosting.disconnect(name), /refuses to signal/);
  const recorded = () => withdrawalFor(home, name, recordedManagerInvocation(home, name, paths)!);
  check("control: a removal whose stop failed leaves its record, and the space isn't hosted", recorded() === "space" && !existsSync(intent) && stops() === 1);
  await hosting.start(name);
  check("turning the space on again takes that record back, so a later stop keeps the agents", recorded() === undefined && existsSync(intent));
  writeManagerWithdrawal(home, name, recordedManagerInvocation(home, name, paths)!, true, true);
  await hosting.start(name);
  check("a finished removal without the server stays recorded at a start that nobody asked for", existsSync(withdrawalFile(intent)));
  clearWithdrawal(home, name);
  await hosting.close(() => true);
  const next = await service();
  check("the next service goes on with the same Manager and stops nothing", next.hasLiveChild(name) && stops() === 1 && JSON.parse(readFileSync(where.identity, "utf8")).pid === process.pid);
  await next.close(() => true);
  assert.equal(checks, 31);
  console.log(`LEFT AGENTS (${checks} checks)`);
} finally {
  console.error = printed;
  Object.assign(platformManagerHost, native);
  registry.unregister(provider.kind, provider.name);
  for (const rec of seats) for (const [pid, start] of [[rec.childPid, rec.childStart], [rec.custodianPid, rec.custodianStart]] as const)
    if (start !== undefined && processStartToken(pid) === start) try { process.kill(pid, "SIGKILL"); } catch { /* it has just ended */ }
  rmSync(scratch, { recursive: true, force: true });
}
process.exit(0);
