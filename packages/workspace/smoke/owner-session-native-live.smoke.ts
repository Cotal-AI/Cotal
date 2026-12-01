/**
 * The owner session's native controls (agent revision 11) on a real broker, through the workspace
 * transport: `openLiveMesh` on a static space, its pinned `readNativeControls`, `runNativeAction` and
 * `readNativeActionState`, and `openSession` from `@cotal-ai/owner-session` over them. The seat is a
 * child process serving the real connector-core `agent` endpoint with a scripted native dispatcher.
 *
 *  - the catalog and three pages of one view, contiguous under one revision, pinned to the runtime
 *    presence shows, with the presence counter present;
 *  - a native change forgets the agent's cursors: the next page is refused `not-found`, the rows held
 *    stay and the view is read again from its first page; a cursor 120 s old on the reader's clock is
 *    not sent;
 *  - a stale revision is refused `failed-precondition`, `not-executed`, and never reaches the harness;
 *  - an action the harness does not answer within the agent's 10 s reads `unknown`; it is read back on
 *    the same runtime, settles to `applied` when the harness does, and is never sent again;
 *  - a second owner connection (another space connection) reads the same view and revision;
 *  - process replacement: the seat restarts under the same lifecycle with a new runtime; the session
 *    drops its views, the old action reads `gone`, a call pinned to the old runtime never reaches the
 *    new process, and the new runtime's reads pin to it;
 *  - a seat with no native adapter shows both presence flags false and no counter, the session refuses
 *    before anything is sent, and a pinned call is answered `unimplemented`, `not-executed`.
 *
 * Run: pnpm smoke:owner-session-native (needs nats-server on PATH).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, createSpaceAuth, isReachable, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, serverConfig, setupSpaceStreams, type NativeControlsOutput } from "@cotal-ai/core";
import { CallRefused, NotServed, openSession, type CallAnswer, type SeatPresence, type SessionTransport } from "@cotal-ai/owner-session";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth } from "../src/auth-paths.js";
import { recordMesh } from "../src/mesh-registry.js";
import { AgentCallFailed, openLiveMesh, type Mesh, type SeatRef } from "../src/owner-session/index.js";

const { check, finish } = createSuite();
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (done: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await tick(50)) if (done()) return true;
  return done();
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const rid = (s: string) => s.padEnd(16, "0");

const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}owner-session-native-`));
process.env.COTAL_HOME = join(dir, "home");
const space = "osnative";
const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
const auth = await createSpaceAuth(space);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn(process.env.NATS_SERVER_BIN ?? "nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const SEAT_MAIN = fileURLToPath(new URL("./_native-seat.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");

/** A seat child: its events in order, and a way to instruct it. */
interface Child { proc: ChildProcess; events: Record<string, unknown>[]; send(op: string): void }
/** The lifecycles whose durables this suite provisioned: a restart of one keeps them. */
const provisioned = new Set<string>();
async function startSeat(seat: SeatRef, kinds: "mcp" | "none"): Promise<Child> {
  if (!provisioned.has(seat.lifecycleUid)) {
    await provisionAgentDurables(provisioner!, { owner: seat.owner, actor: seat.actor, lifecycleUid: seat.lifecycleUid }, { durableMembership: false });
    provisioned.add(seat.lifecycleUid);
  }
  const creds = join(dir, `${seat.actor}.creds`);
  writeFileSync(creds, await mintCreds(auth, newIdentity(), "agent", { principal: { owner: seat.owner, actor: seat.actor }, lifecycleUid: seat.lifecycleUid }));
  const proc = spawn(process.execPath, ["--import", TSX, SEAT_MAIN], {
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: join(dir, "home"), COTAL_NSEAT_SERVER: server, COTAL_NSEAT_SPACE: space, COTAL_NSEAT_CREDS: creds, COTAL_NSEAT_UID: seat.lifecycleUid, COTAL_NSEAT_ACTOR: seat.actor, COTAL_NSEAT_KINDS: kinds },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const child: Child = { proc, events: [], send: (op) => void proc.stdin!.write(`${JSON.stringify({ op })}\n`) };
  createInterface({ input: proc.stdout! }).on("line", (l) => { try { child.events.push(JSON.parse(l) as Record<string, unknown>); } catch { /* not an event */ } });
  if (!(await until(() => child.events.some((e) => e.ready), 30_000))) throw new Error(`seat ${seat.actor} did not start: ${JSON.stringify(child.events)}`);
  return child;
}
const acted = (c: Child) => c.events.filter((e) => e.acted).length;
const runtimeOf = (c: Child) => c.events.find((e) => e.ready)!.ready as string;

/** The session transport over the workspace transport: presence and the roster from the space
 *  connection, and each native command through the Mesh's pinned call for the process `pin` names. */
function transportOver(mesh: Mesh, seat: SeatRef): SessionTransport {
  return {
    seat: { owner: seat.owner, actor: seat.actor },
    async call(command, args, pin): Promise<CallAnswer> {
      if (!pin) throw new CallRefused("an unpinned call is not made", "failed-precondition", "not-executed");
      const { runtimeId: _r, ...rest } = args as { runtimeId?: string };
      try {
        const data = command === "native-controls" ? await mesh.readNativeControls!(seat, pin.runtimeId, rest as never)
          : command === "native-action" ? await mesh.runNativeAction!(seat, pin.runtimeId, rest as never)
          : command === "native-action-state" ? await mesh.readNativeActionState!(seat, pin.runtimeId, rest as never)
          : await mesh.agentCall(seat, command, args);
        return { data, process: pin };
      } catch (e) {
        if (e instanceof AgentCallFailed) throw new CallRefused(e.message, e.code, (e.outcome as "not-executed" | "executed" | "unknown" | undefined) ?? "unknown", pin);
        throw e;
      }
    },
    presence(): SeatPresence | undefined {
      return mesh.presence(seat) as SeatPresence | undefined;
    },
    watchPresence: (onChange) => mesh.followRoster(onChange),
    frames: () => () => {},
    history: async () => ({ events: { frames: [] }, payloads: { frames: [] } }),
  };
}
const openMesh = () => openLiveMesh({ space, log: () => {}, stop: () => {}, startManager: async () => "", recordedManager: async () => undefined });

const children: Child[] = [];
const meshes: Mesh[] = [];
let provisioner: CotalEndpoint | undefined;
try {
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 100, delayMs: 50 });
  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: server, space, creds: provisionerCreds });
  provisioner = new CotalEndpoint({ space, servers: server, creds: provisionerCreds, card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  saveSpaceAuth(authDir(join(dir, space)), auth);
  recordMesh({ space, server, root: join(dir, space), mode: "auth", ts: new Date().toISOString() });

  const seat: SeatRef = { name: "coder", owner: "local", actor: "coder", lifecycleUid: mintLifecycleUid() };
  let child = await startSeat(seat, "mcp");
  children.push(child);
  const meshA = await openMesh();
  const meshB = await openMesh();
  meshes.push(meshA, meshB);
  let mono = 0;
  const a = openSession(transportOver(meshA, seat), { elapsed: () => mono });
  const b = openSession(transportOver(meshB, seat));
  const RT1 = runtimeOf(child);
  check("the seat's presence shows nativeControls, nativeActions and the counter under its runtime",
    await until(() => a.state().serves.nativeActions && meshA.nativeCounter?.(seat)?.runtime === RT1 && b.state().serves.nativeControls), { serves: a.state().serves, counter: meshA.nativeCounter?.(seat) });

  console.log("\npaging, pinned");
  const cat = await a.readNativeControls("catalog");
  check("the catalog lists mcp, writable", same(cat.items, [{ kind: "mcp", writable: true }]) && cat.runtime === RT1);
  await a.readNativeControls("mcp", { limit: 2 });
  await a.readNativeControls("mcp", { next: true });
  const full = await a.readNativeControls("mcp", { next: true });
  check("three pages make one view of five rows under one revision, from the runtime presence shows",
    same(full.items.map((r) => r.id), [0, 1, 2, 3, 4].map((n) => rid(`mcp${n}`))) && full.runtime === RT1 && full.more === false, full);

  console.log("\na second owner connection");
  const seen = await b.readNativeControls("mcp", { limit: 2 });
  check("another space connection of the owner reads the same view, under the same revision", seen.revision === full.revision && same(seen.items, full.items.slice(0, 2)), { a: full.revision, b: seen.revision });

  console.log("\na native change, a forgotten cursor");
  await a.readNativeControls("mcp", { limit: 2 });
  const before = meshA.nativeCounter?.(seat)?.seq ?? -1;
  child.send("change");
  check("a native change moves the presence counter", await until(() => (meshA.nativeCounter?.(seat)?.seq ?? -1) > before));
  const oldRevision = full.revision;
  const lostCursor = await meshA.readNativeControls!(seat, RT1, { kind: "mcp", cursor: "c".repeat(24) }).then(() => undefined, (e: AgentCallFailed) => e);
  check("a cursor the agent does not hold is not-found, not-executed", lostCursor?.code === "not-found" && lostCursor.outcome === "not-executed", lostCursor);
  check("the session reads the view again on the counter move, at the new revision", await until(() => (a.state().native.panels[0]?.revision ?? oldRevision) !== oldRevision), a.state().native.panels[0]);
  mono += 120_001;
  const callsBefore = acted(child);
  const local = await a.readNativeControls("mcp", { next: true }).then(() => undefined, (e: Error) => e);
  check("a cursor 120 s old on the reader's clock is not sent, and the view must be read from its first page", local instanceof Error && a.state().native.panels[0]?.restart === true && acted(child) === callsBefore, local?.message);
  const fresh = await a.readNativeControls("mcp", { limit: 2 });

  console.log("\na stale revision");
  const stale = await meshA.runNativeAction!(seat, RT1, { revision: oldRevision, key: "stale".padEnd(20, "s"), action: "mcp-reconnect", resourceId: rid("mcp1"), args: {} }).then(() => undefined, (e: AgentCallFailed) => e);
  check("an action under a stale revision is failed-precondition, not-executed, and never reaches the harness", stale?.code === "failed-precondition" && stale.outcome === "not-executed" && acted(child) === 0, stale);

  console.log("\nan action whose answer does not come");
  child.send("hang");
  await until(() => child.events.some((e) => e.done === "hang"));
  const hung = await a.runNativeAction("mcp-reconnect", fresh.items[0]!.id);
  check("the agent answers unknown once the harness misses its 10 s, and the session resolves with it", hung.state.status === "unknown" && hung.process.runtimeId === RT1, hung);
  const read = await a.readNativeActionState(hung.key);
  check("its state is read back on the same runtime: still unknown", read.state.status === "unknown" && read.process.runtimeId === RT1, read);
  const cnt = meshA.nativeCounter?.(seat)?.seq ?? -1;
  child.send("settle");
  check("the harness settles it, and the session shows applied once the counter moves", await until(() => (meshA.nativeCounter?.(seat)?.seq ?? -1) > cnt && a.state().native.actions.find((x) => x.key === hung.key)?.state.status === "applied"), a.state().native.actions);
  check("the harness was handed that action once", acted(child) === 1);
  check("the other connection shows no action it did not send", b.state().native.actions.length === 0);

  console.log("\nprocess replacement");
  child.send("hang");
  await until(() => child.events.filter((e) => e.done === "hang").length === 2);
  const pending = await a.runNativeAction("mcp-reconnect", (await a.readNativeControls("mcp", { limit: 2 })).items[1]!.id);
  check("a second action is with the harness, unknown", pending.state.status === "unknown");
  child.send("exit");
  await new Promise<void>((r) => (child.proc.exitCode !== null ? r() : child.proc.once("exit", () => r())));
  child = await startSeat(seat, "mcp");
  children.push(child);
  const RT2 = runtimeOf(child);
  check("the seat restarted under the same lifecycle with a new runtime", RT2 !== RT1 && seat.lifecycleUid.length > 0);
  check("the session follows presence to the new runtime and drops every view", await until(() => a.state().process?.runtimeId === RT2 && a.state().native.panels.length === 0 && a.state().native.catalog === undefined), a.state().native);
  const gone = await a.readNativeActionState(pending.key);
  check("the old process's action reads gone and unknown, and nothing is sent for it", gone.gone === true && gone.state.status === "unknown" && acted(child) === 0, gone);
  const old = await meshA.readNativeControls!(seat, RT1, { kind: "catalog" }).then(() => undefined, (e: AgentCallFailed) => e);
  check("a call pinned to the old runtime is refused, not-executed, and never reaches the new process", old !== undefined && old.outcome === "not-executed" && acted(child) === 0, old && { code: old.code, outcome: old.outcome });
  const page: NativeControlsOutput = await meshA.readNativeControls!(seat, RT2, { kind: "catalog" });
  check("a call pinned to the new runtime is answered by it", page.runtime.id === RT2);
  const again = await a.readNativeControls("mcp", { limit: 2 });
  check("the session's reads now pin to the new runtime", again.runtime === RT2);

  console.log("\na seat with no native adapter");
  const plain: SeatRef = { name: "plain", owner: "local", actor: "plain", lifecycleUid: mintLifecycleUid() };
  const plainChild = await startSeat(plain, "none");
  children.push(plainChild);
  await until(() => meshA.served(plain) !== undefined);
  const row = meshA.presence(plain) as SeatPresence | undefined;
  check("its presence shows nativeControls and nativeActions false and no counter",
    row?.agentEndpoint?.nativeControls === false && row.agentEndpoint.nativeActions === false && row.nativeControls === undefined && meshA.nativeCounter?.(plain) === undefined, row?.agentEndpoint);
  const p = openSession(transportOver(meshA, plain));
  const refused = await p.readNativeControls("catalog").then(() => undefined, (e: Error) => e);
  check("the session refuses NotServed before anything is sent", refused instanceof NotServed, refused?.message);
  const unimpl = await meshA.readNativeControls!(plain, runtimeOf(plainChild), { kind: "catalog" }).then(() => undefined, (e: AgentCallFailed) => e);
  check("a pinned call is answered unimplemented, not-executed", unimpl?.code === "unimplemented" && unimpl.outcome === "not-executed", unimpl);
  p.close();
  a.close();
  b.close();

  console.log("\nsaved sessions before launch");
  const noManager = mintLifecycleUid();
  const listed = await meshA.listHarnessSessions!(noManager, { agent: "claude", cwd: dir }).then(() => undefined, (e: Error) => e);
  check("listHarnessSessions asks only the Manager it names: with none behind that instance it rejects typed, and nothing else answers",
    listed instanceof AgentCallFailed && listed.message.includes("did not list claude's saved sessions"), listed && { name: listed.name, message: listed.message });
  check("no seat warned or reported an error", children.every((c) => !c.events.some((e) => e.warn || e.error)), children.flatMap((c) => c.events.filter((e) => e.warn || e.error)));
} catch (e) {
  check(`the suite threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const c of children) if (c.proc.exitCode === null) { c.proc.kill("SIGTERM"); await new Promise((r) => c.proc.once("exit", r)); }
  for (const m of meshes) await m.close().catch(() => {});
  await provisioner?.stop().catch(() => {});
  await killAndAwaitExit(broker, "SIGTERM");
  release();
  rmSync(dir, { recursive: true, force: true });
}
finish();
