/** OpenCode 2.x setup owns one completed session, never a refused attempt (#3329).
 *  Drives the shipped plugin bundle, a controlled host context, and a private broker observed by an
 *  independent endpoint. No model or OpenCode process is used. Run: pnpm smoke:opencode-setup-guard.
 *
 *  With --overlap only the takeover arms run: pnpm smoke:opencode-setup-overlap. They state what a seat must do when OpenCode
 *  reloads a location while a step still borrows the old one. Live OpenCode 2.4.3 was measured doing that: the old plugin saw
 *  the location's shutdown event, the host set up a second plugin instance while the old teardown had not run, and the seat
 *  left the mesh and its launcher exited with code 1. Each arm feeds the same event the host publishes, so the cells read the
 *  plugin and not a host that does not exist. They are held out of the gate until the plugin hands the seat to the second
 *  setup. */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable, mintLifecycleUid } from "@cotal-ai/core";
import { killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { fakeOpenCode2Context, type FakeOpenCode2Context } from "./_boot-plugin.js";
import { pickFreePort } from "./_free-port.js";
import type { OpenCode2Event } from "../src/opencode2-types.js";

// The OpenCode host supplies require to the bundled Node dependencies.
(globalThis as { require?: NodeRequire }).require = createRequire(import.meta.url);
const bundleUrl = new URL("../dist/plugin/index.js", import.meta.url).href;
const { default: plugin } = await import(bundleUrl) as typeof import("../src/plugin.entry.js");
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const until = async (predicate: () => boolean): Promise<boolean> => {
  for (let i = 0; i < 100 && !predicate(); i++) await sleep(50);
  return predicate();
};
let passed = 0, failed = 0, unreached = 0;
function check(name: string, condition: boolean): void {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`); }
}
/** A cell whose setup did not reach the step it grades says nothing about that step: it counts as neither a pass nor a failure. */
function notReached(names: readonly string[], why: string): void {
  for (const name of names) { unreached++; console.log(`  NOT REACHED: ${name} [${why}]`); }
}
const overlapOnly = process.argv.includes("--overlap");
const shared = process.argv.includes("--shared-host");
const realHost = shared && process.argv.includes("--native-server");
const EXPECTED = realHost ? 23 : shared ? 21 : overlapOnly ? 15 : 25;
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}oc-setup-guard-`));
/** The directory the fake server names for the seat's session, in the takeover script only: the gated script's answers carry none. */
const seatDir = join(root, "work");
const sessionAnswer = JSON.stringify({ data: overlapOnly ? { id: "ses_guard", location: { directory: seatDir } } : { id: "ses_guard" } });
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "setupguard";
const broker = spawn("nats-server", ["-js", "-n", SMOKE_BROKER_TOKEN, "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, SMOKE_BROKER_TOKEN)], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
const contexts: FakeOpenCode2Context[] = [];
const created: string[] = [];
const native = createServer((req, res) => {
  if (shared && req.method === "POST" && req.url === "/api/session") {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const title = JSON.parse(body).title;
      if (!["cotal:setupguard:Accepted", "cotal:setupguard:Peer"].includes(title)) { res.writeHead(400).end(); return; }
      created.push(title);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: title.endsWith(":Peer") ? "ses_peer" : "ses_guard" } }));
    });
    return;
  }
  if (req.method === "POST" && req.url === "/api/session") {
    res.writeHead(200, { "content-type": "application/json" }).end(sessionAnswer);
  } else if (req.method === "GET" && req.url === "/api/session/ses_guard") {
    res.writeHead(200, { "content-type": "application/json" }).end(sessionAnswer);
  } else res.writeHead(404).end();
});
const cleanups: Array<() => Promise<void>> = [];
const present = new Map<string, string>();
const history = new Map<string, string[]>();
const statuses = new Map<string, string>();
let observer: CotalEndpoint | undefined;
const context = () => { const ctx = fakeOpenCode2Context(); contexts.push(ctx); return ctx; };
function launch(name: string): void {
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, {
    COTAL_HOME: join(root, "home"), COTAL_NAME: name, COTAL_ID: name.toLowerCase(), COTAL_SPACE: space,
    COTAL_SERVERS: servers, COTAL_EVENTS: "0", COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(native.address() as { port: number }).port}`,
    OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "test-secret",
  });
}
// Isolate independent fixture arms only. No reset between the retry calls within an arm.
const fresh = () => { delete (globalThis as { __cotalOpencodeSetup?: unknown }).__cotalOpencodeSetup; };

async function checkReplacementGrace(): Promise<void> {
  launch("Grace"); fresh();
  process.env.COTAL_OPENCODE_LINE = "2";
  const exits: (number | string | null | undefined)[] = [];
  const exit = process.exit;
  process.exit = ((code?: number | string | null) => { exits.push(code); }) as typeof process.exit;
  try {
    const initial = context();
    const close = await plugin.setup(initial);
    if (!close) throw new Error("managed fixture did not return cleanup");
    initial.end();
    await close();

    const slow = context();
    let waited = false;
    slow.session.hook = async (name, fn) => {
      if (!waited) { waited = true; await sleep(5_500); }
      slow.sessionHooks.set(name, fn);
    };
    const closeSlow = await plugin.setup(slow);
    check("a replacement that starts in time can finish after the unload grace", waited && typeof closeSlow === "function" && exits.length === 0);
    if (!closeSlow) throw new Error("slow replacement did not return cleanup");
    slow.end();
    await closeSlow();

    const failed = context();
    const reason = new Error("replacement registration refused");
    failed.session.hook = async () => { throw reason; };
    const refused = await plugin.setup(failed).then(() => false, (error: unknown) => error === reason);
    await sleep(5_500);
    check("a rejected replacement without fallback exits nonzero", refused && exits.length === 1 && exits[0] === 1);
  } finally {
    process.exit = exit;
  }
}

const RELOAD = {
  order: "serialized reload: the observer sees the seat leave and then rejoin",
  quiet: "serialized reload: the seat does not exit within six seconds",
} as const;
/** The overlapped reload as the real host runs it: the location's shutdown event reaches the old plugin, then the host sets up again
 *  while the old teardown has not run. The seat must stay on the mesh, with the same agent, under the second setup's hooks. */
const OVERLAP = {
  hooks: "overlapped reload: the replacement setup returns a teardown and registers its hooks",
  quiet: "overlapped reload: the seat does not exit within six seconds of the old teardown ending",
  stays: "overlapped reload: the seat never leaves the mesh between the shutdown event and the end of the old teardown",
} as const;
/** The other cases of the takeover, one cell each. */
const TAKEOVER = {
  onlyShutdown: "a shutdown with no second setup: the seat goes offline and exits after the grace",
  freshAfter: "a shutdown with no second setup: a later fresh setup starts a seat",
  hostile: "a setup for another location while the seat is closing adopts nothing and returns nothing",
  workspaceClosing: "a setup with the seat's directory and a workspace is refused while the seat is closing, and a setup for the seat's own location still takes it over",
  workspaceParked: "a setup with the seat's directory and a workspace is refused before the event and takes nothing from it, and a setup for the seat's own location still takes the seat over",
  early: "second setup before the event: after the event the waiting context's hooks are registered and the seat stays on the mesh",
  earlyEnd: "second setup before the event: a later shutdown with no further setup takes the seat offline and exits after the grace",
  chain: "two reloads in a row: both setups return a teardown and the seat stays on the mesh without exiting",
  chainEnd: "two reloads in a row: after the last owner's teardown the seat is offline and exits after the grace",
  dropped: "a waiting context that a newer setup replaces is not adopted: only the newer one registers hooks",
  droppedEnded: "a waiting context whose event stream has ended is not adopted: the seat goes offline and exits after the grace",
  oneDispatch: "after adoption an execution event on the old context changes no presence and one on the new context does",
} as const;
const shutdownFor = (directory: string): OpenCode2Event => ({ type: "location.shutdown", location: { directory } });
const startedAt = (seq: number): OpenCode2Event => ({ type: "session.execution.started", data: { sessionID: "ses_guard" }, durable: { aggregateID: "ses_guard", seq } });
const COPIES = {
  refused: "two module copies: the second copy's setup is refused and registers nothing",
  stays: "two module copies: the first copy's seat stays on the mesh",
} as const;

/** The labels an arm has already graded, so that a later stop does not report them a second time. */
const reported = new Set<string>();
const grade = (label: string, condition: boolean): void => { reported.add(label); check(label, condition); };
type Teardown = () => Promise<void>;
const slots = globalThis as { __cotalOpencodeSetup?: unknown; __cotalOpencodeReload?: ReturnType<typeof setTimeout> };
const launchCustody = Symbol.for("cotal.opencode2.launch");
/** The last step an arm reached, in fixed words, so that a NOT REACHED line says where it stopped without printing anything a child wrote. */
let stage = "no step";
/** An OpenCode 2.4.3 seat server: the launch is retained across a reload, so a second setup reattaches to the first one's session.
 *  The lifecycle UID is a real token, one per arm, and the same for both setups of an arm. */
function reloadLaunch(name: string): void {
  launch(name);
  Object.assign(process.env, { COTAL_OPENCODE_LINE: "2", COTAL_LIFECYCLE_UID: mintLifecycleUid(), COTAL_OPENCODE_VERSION: "opencode v2.4.3" });
}
const rejoined = (name: string, from: number): boolean => {
  const seen = (history.get(name) ?? []).slice(from);
  const left = seen.indexOf("offline");
  return left >= 0 && seen.slice(left + 1).some(type => type !== "offline");
};
const online = (name: string): boolean => present.get(name) !== undefined && present.get(name) !== "offline";

/** Run one arm with process.exit stubbed. Whatever the arm leaves behind is released before the real exit comes back,
 *  so an armed exit timer cannot fire into the next arm. Nothing the plugin or the host printed is shown. */
async function arm(name: string, labels: readonly string[], body: (exits: (number | string | null | undefined)[], own: (ctx: FakeOpenCode2Context) => FakeOpenCode2Context, teardowns: Teardown[]) => Promise<void>): Promise<void> {
  fresh(); delete (globalThis as unknown as Record<symbol, unknown>)[launchCustody];
  stage = "no step";
  reloadLaunch(name);
  const exits: (number | string | null | undefined)[] = [];
  const mine: FakeOpenCode2Context[] = [];
  const teardowns: Teardown[] = [];
  const exit = process.exit;
  process.exit = ((code?: number | string | null) => { exits.push(code); }) as typeof process.exit;
  try { await body(exits, ctx => (mine.push(ctx), ctx), teardowns); }
  catch { notReached(labels.filter(label => !reported.has(label)), `the arm stopped after: ${stage}`); }
  finally {
    for (const ctx of mine) ctx.end();
    for (const stop of teardowns.reverse()) { try { await stop(); } catch { /* released on a best-effort basis */ } }
    clearTimeout(slots.__cotalOpencodeReload);
    delete slots.__cotalOpencodeReload;
    delete slots.__cotalOpencodeSetup;
    delete (globalThis as unknown as Record<symbol, unknown>)[launchCustody];
    process.exit = exit;
    reported.clear();
  }
}
/** R1, the control: the host awaits the old cleanup before it sets up again. */
async function checkSerializedReload(): Promise<void> {
  await arm("Reload", Object.values(RELOAD), async (exits, own, teardowns) => {
    const first = own(context());
    const stop = await plugin.setup(first);
    if (typeof stop !== "function") throw new Error("not reached");
    stage = "the first setup returned a teardown";
    if (!(await until(() => online("Reload")))) throw new Error("not reached");
    stage = "the first seat was online";
    const from = history.get("Reload")?.length ?? 0;
    first.end();
    await stop();
    stage = "the old teardown returned";
    const second = own(context());
    const next = await plugin.setup(second);
    if (typeof next === "function") teardowns.push(next);
    stage = typeof next === "function" ? "the second setup returned a teardown" : "the second setup returned nothing";
    await until(() => rejoined("Reload", from));
    await sleep(6_000);
    grade(RELOAD.order, typeof next === "function" && rejoined("Reload", from));
    grade(RELOAD.quiet, exits.length === 0);
  });
}

const ctxAt = (directory: string = seatDir, workspaceID?: string) => {
  const ctx = fakeOpenCode2Context({ directory, ...(workspaceID === undefined ? {} : { workspaceID }) });
  contexts.push(ctx);
  return ctx;
};
const wentOffline = (name: string, from: number): boolean => (history.get(name) ?? []).slice(from).includes("offline");
type Own = (ctx: FakeOpenCode2Context) => FakeOpenCode2Context;
/** A seat on the mesh under its first context, with its session adopted, so that a shutdown event can name the directory it knows. */
async function firstSeat(name: string, own: Own): Promise<{ first: FakeOpenCode2Context; stop: Teardown }> {
  const first = own(ctxAt());
  const stop = await plugin.setup(first);
  if (typeof stop !== "function") throw new Error("not reached");
  stage = "the first setup returned a teardown";
  if (!(await until(() => online(name)))) throw new Error("not reached");
  await sleep(500);
  stage = "the first seat was online";
  return { first, stop };
}
/** A context's stream ends after its pending event has been read. */
const settle = () => sleep(300);

/** R2, the overlap as the real host runs it: the old plugin sees the location's shutdown event, the host sets up again while the old teardown has not run, and the old teardown runs last. */
async function checkOverlappedReload(): Promise<void> {
  await arm("Overlap", Object.values(OVERLAP), async (exits, own, teardowns) => {
    const { first, stop } = await firstSeat("Overlap", own);
    const from = history.get("Overlap")?.length ?? 0;
    first.feed(shutdownFor(seatDir));
    await settle();
    stage = "the shutdown event was fed";
    const second = own(ctxAt());
    const next = await plugin.setup(second);
    if (typeof next === "function") teardowns.push(next);
    stage = typeof next === "function" ? "the second setup returned a teardown" : "the second setup returned nothing";
    first.end();
    await stop();
    stage = "the old teardown returned";
    await sleep(6_000);
    grade(OVERLAP.hooks, typeof next === "function" && second.sessionHooks.size > 0);
    grade(OVERLAP.quiet, exits.length === 0);
    grade(OVERLAP.stays, online("Overlap") && !wentOffline("Overlap", from));
  });
}

/** A real shutdown: no second setup follows, so the old teardown ends the seat, and nothing stays marked for a later seat. */
async function checkShutdownAlone(): Promise<void> {
  await arm("Alone", [TAKEOVER.onlyShutdown, TAKEOVER.freshAfter], async (exits, own, teardowns) => {
    const { first, stop } = await firstSeat("Alone", own);
    first.feed(shutdownFor(seatDir));
    await settle();
    first.end();
    await stop();
    stage = "the old teardown returned";
    await sleep(6_500);
    grade(TAKEOVER.onlyShutdown, present.get("Alone") === "offline" && exits.length === 1 && exits[0] === 1);
    stage = "the seat ended after the shutdown";
    reloadLaunch("Alone");
    fresh();
    const again = await plugin.setup(own(ctxAt()));
    if (typeof again === "function") teardowns.push(again);
    grade(TAKEOVER.freshAfter, typeof again === "function" && await until(() => online("Alone")));
  });
}

/** A setup for another location, while the seat is closing, is not a replacement. */
async function checkOtherLocation(): Promise<void> {
  await arm("Elsewhere", [TAKEOVER.hostile], async (_exits, own, teardowns) => {
    const { first, stop } = await firstSeat("Elsewhere", own);
    teardowns.push(stop);
    first.feed(shutdownFor(seatDir));
    await settle();
    const other = own(ctxAt(join(root, "elsewhere")));
    const got = await plugin.setup(other);
    if (typeof got === "function") teardowns.push(got);
    grade(TAKEOVER.hostile, got === undefined && other.sessionHooks.size === 0);
  });
}

/** The same directory under a workspace is another location: it takes nothing while the seat is closing, and the seat's own location still can. */
async function checkWorkspaceWhileClosing(): Promise<void> {
  await arm("WsClosing", [TAKEOVER.workspaceClosing], async (exits, own, teardowns) => {
    const { first, stop } = await firstSeat("WsClosing", own);
    first.feed(shutdownFor(seatDir));
    await settle();
    const foreign = own(ctxAt(seatDir, "wrk_other"));
    const refused = await plugin.setup(foreign);
    if (typeof refused === "function") teardowns.push(refused);
    stage = "a setup for the same directory under a workspace arrived";
    const ours = own(ctxAt());
    const next = await plugin.setup(ours);
    if (typeof next === "function") teardowns.push(next);
    stage = "a setup for the seat's own location arrived";
    first.end();
    await stop();
    await sleep(6_000);
    grade(TAKEOVER.workspaceClosing, refused === undefined && foreign.sessionHooks.size === 0 && typeof next === "function" && ours.sessionHooks.size > 0 && online("WsClosing") && exits.length === 0);
  });
}

/** The event hands a parked context the seat only when it is the seat's own location. A setup for the same directory under a workspace that is still waiting when the event comes is handed nothing. */
async function checkWorkspaceBeforeEvent(): Promise<void> {
  await arm("WsParked", [TAKEOVER.workspaceParked], async (exits, own, teardowns) => {
    const { first, stop } = await firstSeat("WsParked", own);
    const foreign = own(ctxAt(seatDir, "wrk_other"));
    const refused = await plugin.setup(foreign);
    if (typeof refused === "function") teardowns.push(refused);
    stage = "a setup for the same directory under a workspace arrived before the event";
    first.feed(shutdownFor(seatDir));
    await settle();
    const handedOver = foreign.sessionHooks.size > 0;
    const ours = own(ctxAt());
    const next = await plugin.setup(ours);
    if (typeof next === "function") teardowns.push(next);
    stage = "a setup for the seat's own location arrived";
    first.end();
    await stop();
    await sleep(6_000);
    grade(TAKEOVER.workspaceParked, refused === undefined && !handedOver && foreign.sessionHooks.size === 0 && typeof next === "function" && ours.sessionHooks.size > 0 && online("WsParked") && exits.length === 0);
  });
}

/** The second setup arrives before the event: it returns nothing, and the event hands the seat to it. A later real shutdown still ends the seat. */
async function checkSetupBeforeEvent(): Promise<void> {
  await arm("Early", [TAKEOVER.early, TAKEOVER.earlyEnd], async (exits, own, teardowns) => {
    const { first, stop } = await firstSeat("Early", own);
    const waiting = own(ctxAt());
    const got = await plugin.setup(waiting);
    if (typeof got === "function") teardowns.push(got);
    stage = "a second setup arrived before the event";
    first.feed(shutdownFor(seatDir));
    await settle();
    first.end();
    await stop();
    stage = "the old teardown returned";
    await sleep(6_000);
    grade(TAKEOVER.early, waiting.sessionHooks.size > 0 && online("Early") && exits.length === 0);
    const before = online("Early") && exits.length === 0;
    waiting.feed(shutdownFor(seatDir));
    await settle();
    waiting.end();
    stage = "a later shutdown reached the waiting context";
    await sleep(6_500);
    grade(TAKEOVER.earlyEnd, before && present.get("Early") === "offline" && exits.length === 1 && exits[0] === 1);
  });
}

/** Two reloads in a row: only the last owner's teardown ends the seat. */
async function checkTwoReloads(): Promise<void> {
  await arm("Chain", [TAKEOVER.chain, TAKEOVER.chainEnd], async (exits, own, teardowns) => {
    const { first, stop } = await firstSeat("Chain", own);
    const from = history.get("Chain")?.length ?? 0;
    first.feed(shutdownFor(seatDir));
    await settle();
    const second = own(ctxAt());
    const nextB = await plugin.setup(second);
    second.feed(shutdownFor(seatDir));
    await settle();
    const third = own(ctxAt());
    const nextC = await plugin.setup(third);
    for (const next of [nextB, nextC]) if (typeof next === "function") teardowns.push(next);
    stage = "the second and third setups returned";
    first.end();
    await stop();
    second.end();
    if (typeof nextB === "function") await nextB();
    stage = "the first two teardowns returned";
    await sleep(6_000);
    grade(TAKEOVER.chain, typeof nextB === "function" && typeof nextC === "function" && online("Chain") && exits.length === 0 && !wentOffline("Chain", from));
    const before = online("Chain") && exits.length === 0;
    third.end();
    if (typeof nextC === "function") await nextC();
    stage = "the last teardown returned";
    await sleep(6_500);
    grade(TAKEOVER.chainEnd, before && present.get("Chain") === "offline" && exits.length === 1 && exits[0] === 1);
  });
}

/** A waiting context that a newer setup replaces is dropped. */
async function checkReplacedWaiting(): Promise<void> {
  await arm("Replaced", [TAKEOVER.dropped], async (exits, own) => {
    const { first, stop } = await firstSeat("Replaced", own);
    const older = own(ctxAt()), newer = own(ctxAt());
    await plugin.setup(older);
    await plugin.setup(newer);
    stage = "two setups arrived before the event";
    first.feed(shutdownFor(seatDir));
    await settle();
    first.end();
    await stop();
    stage = "the old teardown returned";
    await sleep(6_000);
    grade(TAKEOVER.dropped, newer.sessionHooks.size > 0 && older.sessionHooks.size === 0 && online("Replaced") && exits.length === 0);
  });
}

/** A waiting context whose own stream has ended is dropped, so the seat ends as it does for a real shutdown. */
async function checkEndedWaiting(): Promise<void> {
  await arm("Gone", [TAKEOVER.droppedEnded], async (exits, own) => {
    const { first, stop } = await firstSeat("Gone", own);
    const gone = own(ctxAt());
    await plugin.setup(gone);
    gone.end();
    await settle();
    stage = "the waiting context's stream ended";
    first.feed(shutdownFor(seatDir));
    await settle();
    first.end();
    await stop();
    stage = "the old teardown returned";
    await sleep(6_500);
    grade(TAKEOVER.droppedEnded, gone.sessionHooks.size === 0 && present.get("Gone") === "offline" && exits.length === 1 && exits[0] === 1);
  });
}

/** After adoption only the new context's events reach the seat. */
async function checkOneDispatch(): Promise<void> {
  await arm("Dispatch", [TAKEOVER.oneDispatch], async (_exits, own, teardowns) => {
    const { first, stop } = await firstSeat("Dispatch", own);
    teardowns.push(stop);
    const base = statuses.get("Dispatch");
    first.feed(shutdownFor(seatDir));
    await settle();
    const second = own(ctxAt());
    const next = await plugin.setup(second);
    if (typeof next === "function") teardowns.push(next);
    stage = "the second setup returned";
    first.feed(startedAt(5));
    await sleep(500);
    const unchanged = statuses.get("Dispatch") === base;
    second.feed(startedAt(6));
    await sleep(500);
    grade(TAKEOVER.oneDispatch, typeof next === "function" && unchanged && statuses.get("Dispatch") === "working");
  });
}

/** The arms of the takeover script, in order. */
async function checkTakeover(): Promise<void> {
  await checkOverlappedReload();
  await checkShutdownAlone();
  await checkOtherLocation();
  await checkWorkspaceWhileClosing();
  await checkWorkspaceBeforeEvent();
  await checkSetupBeforeEvent();
  await checkTwoReloads();
  await checkReplacedWaiting();
  await checkEndedWaiting();
  await checkOneDispatch();
}

/** R3, two module copies: the guard lives on globalThis, so a second copy of the bundle meets the first one's state. */
async function checkTwoModuleCopies(): Promise<void> {
  await arm("Copies", Object.values(COPIES), async (_exits, own, teardowns) => {
    const { default: other } = await import(`${bundleUrl}?second-copy`) as typeof import("../src/plugin.entry.js");
    stage = "the second module copy was imported";
    const first = own(context());
    const stop = await plugin.setup(first);
    if (typeof stop !== "function") throw new Error("not reached");
    stage = "the first setup returned a teardown";
    if (!(await until(() => online("Copies")))) throw new Error("not reached");
    stage = "the first seat was online";
    teardowns.push(stop);
    const second = own(context());
    const refused = await other.setup(second);
    grade(COPIES.refused, refused === undefined && second.sessionHooks.size === 0);
    grade(COPIES.stays, online("Copies"));
  });
}

/** Every arm of the gated script. The overlapped reload arm is not one of them. */
async function checkGated(): Promise<void> {
  launch("Validation"); fresh();
  delete process.env.COTAL_OPENCODE_SERVER_URL;
  delete process.env.OPENCODE_SERVER_PASSWORD;
  for (let call = 1; call <= 2; call++) {
    let error = "";
    try { await plugin.setup(context()); } catch (e) { error = (e as Error).message; }
    check(`missing credentials reject setup call ${call}`, error === "opencode connector: missing COTAL_OPENCODE_SERVER_URL/OPENCODE_SERVER_PASSWORD");
  }

  launch("BadFlag"); fresh(); process.env.COTAL_EVENTS = "yes,no";
  for (let call = 1; call <= 2; call++) {
    let error = "";
    try { await plugin.setup(context()); } catch (e) { error = (e as Error).message; }
    check(`invalid events flag rejects setup call ${call}`, /COTAL_EVENTS must be/.test(error));
  }

  launch("Refused"); fresh();
  const refused = context();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  const refusal = new Error("host refused setup registration");
  refused.session.hook = async () => { entered = true; await gate; throw refusal; };
  const first = plugin.setup(refused);
  const second = plugin.setup(refused);
  const outcomes = Promise.allSettled([first, second]);
  let secondSettled = false;
  void second.then(() => { secondSettled = true; }, () => { secondSettled = true; });
  if (!(await until(() => entered))) throw new Error("the host registration was not reached");
  await sleep(25);
  check("concurrent setup waits for the in-flight registration", !secondSettled);
  release();
  const result = await outcomes;
  check("both concurrent callers receive the same refusal", result.every(r => r.status === "rejected" && r.reason === refusal));

  const retryContext = context();
  const retry = await plugin.setup(retryContext);
  if (typeof retry === "function") cleanups.push(retry);
  check("a retry after a host refusal returns a teardown", typeof retry === "function");
  check("the retry joins the real broker", typeof retry === "function" && await until(() => present.get("Refused") !== undefined && present.get("Refused") !== "offline"));
  retryContext.end();
  await retry?.();

  // Positive control: a fresh accepting setup joins even on the unchanged implementation.
  launch("Accepted"); fresh();
  const accepted = context();
  let allow!: () => void;
  const acceptingGate = new Promise<void>(resolve => { allow = resolve; });
  accepted.session.hook = async (name, fn) => { await acceptingGate; accepted.sessionHooks.set(name, fn); };
  const accepting = plugin.setup(accepted), concurrent = plugin.setup(accepted);
  allow();
  const [stop, sameStop] = await Promise.all([accepting, concurrent]);
  if (typeof stop === "function") cleanups.push(stop);
  check("accepting setup returns a teardown (control)", typeof stop === "function");
  check("concurrent successful callers share their teardown", typeof stop === "function" && stop === sameStop);
  check("the accepting session joins (control)", await until(() => present.get("Accepted") !== undefined && present.get("Accepted") !== "offline"));

  // CODE MODE. OpenCode's `execute` tool runs JavaScript that calls other tools, and whatever it
  // calls becomes part of `execute`'s OWN payload. The withholding that keeps `cotal_*` results out
  // of stored payloads is keyed on the tool's name, so a Cotal tool reached through `execute` is
  // stored under a name the withholding does not match. `options.codemode: false` is how a tool is
  // kept out of the catalog `execute` can reach. The shared plugin sets it on every `cotal_*` tool
  // it registers; this asserts the same thing on the path a managed seat actually launches.
  //
  // The length cell is not decoration. `every` over an empty array is true, so without it a run
  // where the plugin registered nothing at all would read as a clean pass.
  const addedCotal = accepted.addedTools.filter(t => t.name.startsWith("cotal_"));
  check("the native plugin registered cotal_* tools at all (control)", addedCotal.length > 0);
  check("every cotal_* tool the native plugin registers is withheld from Code Mode",
    addedCotal.length > 0 && addedCotal.every(t => t.options?.codemode === false));

  const later = context();
  check("a completed setup makes later location boots inert", await plugin.setup(later) === undefined && later.sessionHooks.size === 0);
  accepted.end(); await stop?.();
  check("teardown takes the accepting session offline", await until(() => present.get("Accepted") === "offline"));

  launch("Replacement");
  const replacementContext = context();
  const replacement = await plugin.setup(replacementContext);
  if (typeof replacement === "function") cleanups.push(replacement);
  check("setup can own a new session after teardown", typeof replacement === "function");
  check("the replacement joins", typeof replacement === "function" && await until(() => present.get("Replacement") !== undefined && present.get("Replacement") !== "offline"));
  await stop?.();
  const extra = context();
  check("an old teardown cannot clear the replacement's ownership", typeof replacement === "function" && await plugin.setup(extra) === undefined && extra.sessionHooks.size === 0);
  replacementContext.end(); await replacement?.();
  check("replacement teardown takes only its session offline", typeof replacement === "function" && await until(() => present.get("Replacement") === "offline"));

  await checkReplacementGrace();
  await checkSerializedReload();
  await checkTwoModuleCopies();
}

/** One disposable OpenCode, two real native roots. The host hook contexts remain controlled. */
async function checkNativeServer(): Promise<void> {
  const { readPrivateServe, freePort } = await import("../src/private-serve.js");
  const { privateOpenCodeApi } = await import("../src/opencode2-http.js");
  const bin = process.env.TEST_OPENCODE_BIN;
  if (!bin) throw Error("Missing test OpenCode binary");
  const env = {
    PATH: process.env.PATH!, HOME: root, TMPDIR: root, XDG_CONFIG_HOME: join(root, "config"),
    XDG_CACHE_HOME: join(root, "cache"), XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"),
    DO_NOT_TRACK: "1", OPENCODE_DISABLE_MODELS_FETCH: "1",
  };
  await readPrivateServe({ bin, cwd: root, env, port: String(await freePort()) }, async ({ url, auth }) => {
    const api = privateOpenCodeApi(url, auth);
    async function exists(id: string): Promise<boolean> {
      const answer = await api<{ data?: { id?: string } }>(`/api/session/${encodeURIComponent(id)}`);
      return answer.data?.id === id;
    }
    // The test server minted this ephemeral Basic value for this callback alone.
    const password = Buffer.from(auth.slice("Basic ".length), "base64").toString().slice("opencode:".length);
    await checkSharedHost({ url, password, exists });
  });
}

/** Two concurrent instances of the packaged plugin in one Node process. */
async function checkSharedCatalog(): Promise<void> {
  const { randomBytes } = await import('node:crypto');
  const directory = mkdtempSync(join(tmpdir(), 'catalog-'));
  const ctx = fakeOpenCode2Context({directory:process.cwd()});
  const blocked = ['execute', 'opencode_session_move', 'opencode_session_rename', 'worktree_create', 'worktree_list'];
  for (const name of blocked) ctx.addedTools.push({name, description:name, input:{}, async execute() { throw Error('unexpected native call'); }});
  process.env.COTAL_SHARED_ROUTES = directory;
  process.env.COTAL_SHARED_DIRS = JSON.stringify([process.cwd()]);
  process.env.COTAL_SHARED_PROOF = randomBytes(32).toString('base64url');
  try {
    const close = await plugin.sharedPlugin.setup(ctx);
    try {
      check('only direct Cotal definitions remain', ctx.addedTools.some(t => t.name === 'cotal_dm') &&
        ctx.addedTools.every(t => t.name.startsWith('cotal_') && t.options?.codemode === false));
      const before = ctx.toolHooks.get('execute.before')!;
      for (const tool of blocked) {
        let denied = false;
        try { await before({tool,sessionID:'first',input:{sessionID:'peer'}} as never); }
        catch (error) { denied = error instanceof Error && error.message === 'shared host requires a direct Cotal tool'; }
        check(`refuse ${tool} before routing to a seat`, denied);
      }
    } finally { ctx.end(); await close(); }
  } finally {
    delete process.env.COTAL_SHARED_ROUTES;
    delete process.env.COTAL_SHARED_DIRS;
    delete process.env.COTAL_SHARED_PROOF;
    rmSync(directory, {recursive:true, force:true});
  }
}

async function checkSubscriptionLifetime(): Promise<void> {
  const { randomBytes } = await import('node:crypto');
  const { watchHost, serveLifetime } = await import('../src/shared-lifetime.js');
  const dir = mkdtempSync(join(tmpdir(), 'routes-'));
  const token = randomBytes(32).toString('base64url');
  const lost = new Set<string>();
  const routes = await serveLifetime(dir, token, process.cwd());
  let unblock!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  try {
    await watchHost(dir, token, 'first', () => lost.add('first'));
    await watchHost(dir, token, 'second', () => lost.add('second'));
    const received: string[] = [];
    routes.dispatch('first', async () => { await blocked; received.push('one'); });
    routes.dispatch('first', async () => { received.push('two'); });
    routes.dispatch('second', async () => { received.push('peer'); });
    check('a slow seat does not block its peer', await until(() => received.join() === 'peer'));
    unblock();
    check('each seat receives its own events in order', await until(() => received.join() === 'peer,one,two'));
    routes.dispatch('first', async () => { throw Error('interrupted delivery'); });
    routes.dispatch('first', async () => { received.push('after failure'); });
    check('a failed delivery closes only the affected route', await until(() => lost.has('first')) &&
      !lost.has('second') && routes.active('second') && received.length === 3);
  } finally {
    unblock();
    routes.close();
    rmSync(dir, {recursive:true, force:true});
  }
  check('subscription end reaches the remaining seat', await until(() => lost.has('second')));
}

async function checkSharedHost(host?: { url: string; password: string; exists(id: string): Promise<boolean> }): Promise<void> {
  await checkSharedCatalog();
  await checkSubscriptionLifetime();
  const { Worker } = await import("node:worker_threads");
  const { SeatRoutes } = await import("../src/seat-routes.js");
  const routes = new SeatRoutes();
  const workers = new Set<InstanceType<typeof Worker>>();
  async function start(name: string) {
    const worker = new Worker(new URL("./_shared-seat.mjs", import.meta.url), { execArgv: [], env: {
      HOME: root, COTAL_HOME: join(root, name), COTAL_NAME: name, COTAL_ID: name.toLowerCase(), COTAL_SPACE: space,
      COTAL_LIFECYCLE_UID: mintLifecycleUid(), COTAL_SERVERS: servers, COTAL_EVENTS: "0",
      COTAL_OPENCODE_SESSION_STATE: join(root, `${name}.json`), COTAL_OPENCODE_VERSION: "opencode v2.4.3",
      COTAL_OPENCODE_SERVER_URL: host?.url ?? `http://127.0.0.1:${(native.address() as { port: number }).port}`,
      OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: host?.password ?? "test-secret",
    } });
    workers.add(worker);
    const errors: Error[] = [];
    worker.on("error", error => errors.push(error as Error));
    const exited = new Promise<number>(resolve => worker.once("exit", code => { workers.delete(worker); resolve(code); }));
    const [ready] = await Promise.race([once(worker, "message", { signal: AbortSignal.timeout(15000) }), exited.then(() => { throw Error("early worker exit"); })]);
    const leave = routes.register(ready.root, event => worker.postMessage(event));
    worker.once("exit", leave);
    return { ...ready, stop: async () => {
      leave(); worker.postMessage("stop");
      const code = await exited;
      if (errors.length) throw errors[0];
      return code === 0 && await until(() => present.get(name) === "offline");
    } };
  }
  try {
    const [a, b] = await Promise.all([start("Accepted"), start("Peer")]);
    check("distinct hooks and tools", a.hooks > 0 && b.hooks > 0 && a.tools > 0 && b.tools > 0);
    if (host) check("both distinct roots exist on the same native server", a.root !== b.root && await host.exists(a.root) && await host.exists(b.root));
    else check("one create per confirmed root", created.length === 2 && a.root === "ses_guard" && b.root === "ses_peer");
    const execution = (id: string, seq: number): OpenCode2Event => ({ type: "session.execution.started", data: { sessionID: id }, durable: { aggregateID: id, seq } });
    check("two identities present", await until(() => online("Accepted") && online("Peer")));
    let refused = false;
    try { routes.register(a.root, () => {}); } catch { refused = true; }
    check("refuse duplicate binding", refused);
    check("reject conflicting ids", !routes.dispatch({ ...execution(a.root, 1), data: { sessionID: b.root } }));
    check("only first gets execution", routes.dispatch(execution(a.root, 2)) && await until(() => statuses.get("Accepted") === "working") && statuses.get("Peer") !== "working");
    check("first quit leaves peer online", await a.stop() && online("Peer"));
    if (host) check("native peer still available after first quit", await host.exists(b.root));
    check("closed route refuses events", !routes.dispatch(execution(a.root, 3)));
    check("peer still handles its own execution", routes.dispatch(execution(b.root, 4)) && await until(() => statuses.get("Peer") === "working"));
    check("peer quits independently", await b.stop());
    if (host) check("server lifetime belongs to host", await host.exists(b.root));
  } finally { await Promise.all([...workers].map(worker => worker.terminate())); }
}

try {
  if (!realHost) {
    native.listen(0, "127.0.0.1");
    await once(native, "listening");
  }
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await sleep(50);
  observer = new CotalEndpoint({ space, servers, card: { name: "observer", kind: "agent", id: "observer" }, channels: [] });
  observer.on("error", () => {});
  observer.on("presence", (event: { type: string; presence: { card: { name: string } } }) => {
    present.set(event.presence.card.name, event.type);
    statuses.set(event.presence.card.name, String((event.presence as unknown as { status?: unknown }).status));
    history.set(event.presence.card.name, [...(history.get(event.presence.card.name) ?? []), event.type]);
  });
  await observer.start();

  if (shared) {
    const entry = await import(new URL("../dist/shared/index.js", import.meta.url).href);
    check("the shared server reuses the shipped plugin bundle", Object.keys(entry).length === 1 &&
      entry.default?.id === "cotal-shared" && entry.default === plugin.sharedPlugin);
  }
  if (realHost) await checkNativeServer();
  else if (shared) await checkSharedHost();
  else if (overlapOnly) await checkTakeover();
  else await checkGated();

  if (passed + failed + unreached !== EXPECTED) throw new Error(`ran ${passed + failed + unreached} cells, expected ${EXPECTED}`);
} catch (error) { failed++; console.error(error); }
finally {
  native.closeAllConnections();
  native.close();
  for (const ctx of contexts) ctx.end();
  for (const cleanup of cleanups.reverse()) {
    try { await cleanup(); } catch (error) { failed++; console.error(error); }
  }
  try { await observer?.stop(); }
  finally { await killAndAwaitExit(broker); releaseBroker(); rmSync(root, { recursive: true, force: true }); }
}
console.log(`setup-guard: ${passed} passed, ${failed} failed${unreached ? `, ${unreached} not reached` : ""}`);
process.exit(failed || unreached ? 1 : 0);
