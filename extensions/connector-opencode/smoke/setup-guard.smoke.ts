/** OpenCode 2.x setup owns one completed session, never a refused attempt (#3329).
 *  Drives the shipped plugin bundle, a controlled host context, and a private broker observed by an
 *  independent endpoint. No model or OpenCode process is used. Run: pnpm smoke:opencode-setup-guard.
 *
 *  With --overlap only the overlapped reload arm runs: pnpm smoke:opencode-setup-overlap. Live OpenCode 2.4.3 was measured
 *  serialized, with a gap of about 2 ms between the end of the old cleanup and the next setup, and no run has shown a real
 *  overlap. The arm states a requirement and does not reproduce a fault: a setup that arrives while the old teardown runs
 *  today returns nothing, and the seat exits after the unload grace. It is held out of the gate until a product change
 *  or a measured overlap decides what it should grade. */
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
const EXPECTED = overlapOnly ? 3 : 23;
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}oc-setup-guard-`));
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "setupguard";
const broker = spawn("nats-server", ["-js", "-n", SMOKE_BROKER_TOKEN, "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, SMOKE_BROKER_TOKEN)], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
const contexts: FakeOpenCode2Context[] = [];
const native = createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/session") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: "ses_guard" } }));
  } else if (req.method === "GET" && req.url === "/api/session/ses_guard") {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: "ses_guard" } }));
  } else res.writeHead(404).end();
});
const cleanups: Array<() => Promise<void>> = [];
const present = new Map<string, string>();
const history = new Map<string, string[]>();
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
const OVERLAP = {
  hooks: "overlapped reload: the replacement setup registers its hooks",
  quiet: "overlapped reload: the seat does not exit within six seconds of the old teardown ending",
  rejoin: "overlapped reload: the observer sees the seat rejoin after it left",
} as const;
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

/** R2, the overlap: the host asks for the old cleanup and sets up again without waiting for it. */
async function checkOverlappedReload(): Promise<void> {
  await arm("Overlap", Object.values(OVERLAP), async (exits, own, teardowns) => {
    const first = own(context());
    const stop = await plugin.setup(first);
    if (typeof stop !== "function") throw new Error("not reached");
    stage = "the first setup returned a teardown";
    if (!(await until(() => online("Overlap")))) throw new Error("not reached");
    stage = "the first seat was online";
    const from = history.get("Overlap")?.length ?? 0;
    first.end();
    const closing = stop();
    const second = own(context());
    const next = await plugin.setup(second);
    if (typeof next === "function") teardowns.push(next);
    stage = typeof next === "function" ? "the second setup returned a teardown" : "the second setup returned nothing";
    await closing;
    stage = "the old teardown returned";
    await sleep(6_000);
    grade(OVERLAP.hooks, typeof next === "function" && second.sessionHooks.size > 0);
    grade(OVERLAP.quiet, exits.length === 0);
    grade(OVERLAP.rejoin, rejoined("Overlap", from));
  });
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

try {
  native.listen(0, "127.0.0.1");
  await once(native, "listening");
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await sleep(50);
  observer = new CotalEndpoint({ space, servers, card: { name: "observer", kind: "agent", id: "observer" }, channels: [] });
  observer.on("error", () => {});
  observer.on("presence", (event: { type: string; presence: { card: { name: string } } }) => {
    present.set(event.presence.card.name, event.type);
    history.set(event.presence.card.name, [...(history.get(event.presence.card.name) ?? []), event.type]);
  });
  await observer.start();

  if (overlapOnly) await checkOverlappedReload();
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
