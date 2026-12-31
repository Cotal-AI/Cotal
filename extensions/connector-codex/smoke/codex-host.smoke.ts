/**
 * Codex host turn-loop smoke (no test runner, no model, no real `codex`) — spins up its OWN
 * nats-server and drives the REAL host process (host-main.ts + MeshAgent + AppServerDriver)
 * against a scripted fake `codex app-server` (fake-codex.mjs, via COTAL_CODEX_BIN). Guards the
 * delivery-loop invariants the connector promises:
 *
 *   1. launch surface: argv carries the operator's -c overrides + the autonomy defaults only
 *      where unset; the cotal_* tools are wired as a bearer-authenticated MCP server and
 *      thread/start carries the persona/mesh developerInstructions;
 *   2. wake: a DM drives a real turn carrying the rendered batch;
 *   3. ack-on-completion: a completed turn's batch never redelivers;
 *   4. steer: a directed message arriving mid-turn is steered INTO the live turn;
 *   5. interrupt: an interrupted turn's batch is DISMISSED (acked), not redelivered, unless the
 *      interrupt is one this host itself issued for its own retirement; a turn whose terminal
 *      status is missing or unrecognized ("unknown") leaves the batch un-acked instead;
 *   6. failed: a failed turn's batch is NOT acked — it retries with backoff, and the loop
 *      is released afterwards;
 *   7. tools: a model-initiated MCP tools/call round-trips into the shared cotal_* surface,
 *      and the same call without the bearer token is refused;
 *   8. crash: an unexpected app-server death kills the host nonzero (no wedged endpoint);
 *   9. races: a transiently rejected turn/start retries; a steer whose accept collides with
 *      the turn's completion in ONE chunk never loses the message (it redelivers).
 *
 * Run: pnpm smoke:codex-host
 */
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, seedChannelRegistry, isReachable, unicastSubject, parsePrincipalKey, type PresenceCondition } from "@cotal-ai/core";
import { connect as rawConnect } from "@nats-io/transport-node";
import { skipSuite, SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") {
  // Managed Codex agents are POSIX-only by design (the isolated CODEX_HOME symlinks the
  // operator's auth.json — see docs/connect-codex.mdx), so there is no Windows Codex case in the
  // suite at all. This skip records that limitation; it is not covered elsewhere.
  skipSuite("managed Codex agents are POSIX-only");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const servers = `nats://127.0.0.1:${PORT}`;
const space = "codexhost";
const PEER = "codexpeer";
let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const FAKE = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const BIN = join(dir, "fake-codex");
writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
chmodSync(BIN, 0o755);
const LOG = join(dir, "fake.log.jsonl");

const HOST_ENTRY = fileURLToPath(new URL("../src/host-main.ts", import.meta.url));
const TSX = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));

interface LogEntry {
  ev: string;
  argv?: string[];
  /** On `argv`, the process the fake started as. On `exit`, the process that is ending. */
  pid?: number;
  /** `exit` only: the code it is ending with. An `argv` with no `exit` beside it did not end itself. */
  code?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: string;
  httpStatus?: number;
  mcpTokenPresent?: boolean;
  seatAttribution?: Record<string, string>;
  cotalLeak?: string[];
  /** The fake's own MCP tool call, as `mcpCall` returned it. */
  res?: { body?: { result?: { content?: { text?: string }[] } } };
}
function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  if (!raw.endsWith("\n")) lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as T);
}
function logEntries(): LogEntry[] {
  return readJsonLines<LogEntry>(LOG);
}
function turnStarts(): string[] {
  return logEntries()
    .filter((e) => e.ev === "recv" && e.method === "turn/start")
    .map((e) => ((e.params?.input as { text?: string }[] | undefined) ?? []).map((i) => i.text ?? "").join("\n"));
}
/** How many turns told the agent to go on with a message the thread holds. */
const goOns = (): number => turnStarts().filter((t) => t.includes("already in this conversation")).length;
async function waitFor<T>(name: string, get: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = get();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${name}`);
    await sleep(100);
  }
}

const nats = spawn("nats-server", ["-js", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(nats, dir);

const operator = new CotalEndpoint({
  space,
  servers,
  card: { name: "operator", kind: "agent", id: "operator" },
  channels: ["team"],
});
operator.on("error", () => {});
let online = false;
// Every presence event the operator has seen for PEER, in arrival order. A condition can be
// published and cleared again within one boundary's async tail (the next turn's `working`
// transition wipes it, same as any real operator's dashboard would lose it if they blinked) —
// polling `operator.getRoster()` for it is a snapshot race that can step over the window
// entirely. Recording every push as it lands, the way `logEntries()` does for the fake's own
// journal, means a condition that was genuinely published is never missed just because nothing
// polled while it was live.
const presenceLog: { at: number; status?: string; activity?: string; condition?: PresenceCondition }[] = [];
operator.on("presence", (e: { type: string; presence: { card: { id: string; name: string }; status?: string; activity?: string; condition?: PresenceCondition } }) => {
  const c = e.presence.card;
  if ((c.id === PEER || c.name === PEER) && e.type !== "offline") {
    online = true;
    presenceLog.push({ at: Date.now(), status: e.presence.status, activity: e.presence.activity, condition: e.presence.condition });
  }
});

/** DM the peer by its ROSTER id (principal dot-form) — names are not unicast recipients. */
async function dm(text: string): Promise<void> {
  const id = operator.getRoster().find((p) => p.card.name === PEER)?.card.id;
  if (!id) throw new Error(`peer ${PEER} not in the operator's roster yet`);
  await operator.unicast(id, text);
}

/**
 * Publish a raw DM whose wire id is the EMPTY STRING, from a foreign client with no Cotal layer —
 * the only shape an empty id can arrive in (first-party publish APIs mint one). The sender
 * principal rides the subject (`local.rawpub`) and `from.id` matches it, so the receiver's
 * authenticity guard passes and the message reaches ingest like any conformant one (#674: the
 * adapter seam, not MeshAgent, is what is under test here). `drain()` closes the socket.
 */
const enc = new TextEncoder();
let rawNc: Awaited<ReturnType<typeof rawConnect>> | undefined;
async function rawEmptyIdDm(text: string, opts?: { flush?: boolean }): Promise<void> {
  const recip = operator.getRoster().find((p) => p.card.name === PEER)?.card.id;
  const parsed = recip ? parsePrincipalKey(recip) : undefined;
  if (!recip || !parsed) throw new Error(`peer ${PEER} not in the operator's roster yet`);
  rawNc ??= await rawConnect({ servers, maxReconnectAttempts: 0 });
  rawNc.publish(
    unicastSubject(space, parsed.owner, parsed.actor, "local", "rawpub"),
    enc.encode(
      JSON.stringify({
        id: "",
        ts: Date.now(),
        space,
        from: { id: "local.rawpub", name: "RawPub", kind: "agent" },
        to: recip,
        parts: [{ kind: "text", text }],
      }),
    ),
  );
  // `flush: false` lets a caller queue a second publish before either crosses the wire, so two
  // raw sends land in one round trip — otherwise the host's idle drive() can start a turn on the
  // first message before the second has even reached the broker (a test-timing race, not the
  // adapter behavior the cell is grading).
  if (opts?.flush !== false) await rawNc.flush();
}

let host: ReturnType<typeof spawn> | undefined;
let tuiHostRef: ReturnType<typeof spawn> | undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: { team: { replay: false } } } });
  await operator.start();

  // Scrub any ambient COTAL_* (e.g. the invoking agent session's own mesh identity) so the
  // host child sees ONLY the identity this smoke assigns.
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) if (k.startsWith("COTAL_")) delete cleanEnv[k];
  host = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_MANAGER_INSTANCE: "m".repeat(30),
      COTAL_NAME: PEER,
      COTAL_ID: PEER,
      COTAL_LIFECYCLE_UID: "l".repeat(30),
      COTAL_HOME: join(dir, "cotal-home"),
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_ROLE: "coder",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: LOG,
      COTAL_MODEL: "fake-model",
      COTAL_VARIANT: "high",
      COTAL_CODEX_CONFIG: JSON.stringify({ sandbox_mode: '"read-only"' }),
    },
    // No tty: this host runs HEADLESS (no TUI), which is the container / `deploy/` shape. The
    // TUI-attached shape is covered by its own spawn below (COTAL_CODEX_TUI=1).
    stdio: ["ignore", "ignore", "inherit"],
  });

  // (1) launch surface — argv overrides + thread/start payload.
  const argv = await waitFor("fake argv", () => logEntries().find((e) => e.ev === "argv")?.argv);
  check("child argv: operator -c override wins", argv.join(" ").includes('sandbox_mode="read-only"'), argv);
  check("child argv: autonomy default appended", argv.join(" ").includes('approval_policy="never"'), argv);
  // The network default is scoped to the mode it describes. This peer's operator set
  // `sandbox_mode=read-only`, where a workspace-write network permission means nothing, so it must
  // NOT appear: an operator who deliberately tightened the sandbox should not find a network grant
  // in the launch and have to reason about codex's key precedence to know it is inert.
  // The positive case (default sandbox → network on) is pinned in codex-installed.smoke.ts, where
  // the launch is built by the shipped connector with no operator override at all.
  check(
    "child argv: no network grant under a sandbox mode that has no use for one",
    !argv.join(" ").includes("sandbox_workspace_write"),
    argv,
  );
  check(
    "child argv: model + effort selectors ride -c",
    argv.join(" ").includes('model="fake-model"') && argv.join(" ").includes('model_reasoning_effort="high"'),
    argv,
  );
  const threadStart = await waitFor(
    "thread/start",
    () => logEntries().find((e) => e.ev === "recv" && e.method === "thread/start")?.params,
  );
  // The cotal_* surface is an MCP server this host serves, NOT client-provided dynamicTools: a
  // dynamic tool is routed to whoever owns the turn, so it would vanish the moment a human typed
  // into the attached TUI. Assert the child is pointed at the endpoint, that its tools are
  // pre-approved (an elicitation nobody is watching would hang a mesh-driven turn forever), and
  // that the bearer token is passed by env NAME so it never lands in the process table.
  const argvStr = argv.join(" ");
  check("child argv: cotal tools wired as an MCP server", /mcp_servers\.cotal\.url="http:\/\/127\.0\.0\.1:\d+\/mcp"/.test(argvStr), argv);
  check(
    "child argv: MCP bearer passed by env NAME, never by value",
    argvStr.includes('mcp_servers.cotal.bearer_token_env_var="COTAL_MCP_TOKEN"'),
    argv,
  );
  check("child argv: MCP sign-ins go to the seat's own Codex home, through a launch override", argvStr.includes('mcp_oauth_credentials_store="file"'), argv);
  check(
    "child argv: cotal's own tools are pre-approved (no unanswerable elicitation)",
    argvStr.includes('mcp_servers.cotal.default_tools_approval_mode="approve"'),
    argv,
  );
  check("child argv: a Cotal tool does not wait for a shell command of the same response", argvStr.includes("mcp_servers.cotal.supports_parallel_tool_calls=true"), argv);
  check("thread/start no longer carries dynamicTools", threadStart.dynamicTools === undefined, threadStart.dynamicTools);
  const childEnv = await waitFor("fake env", () => logEntries().find((e) => e.ev === "env"));
  check("child receives the MCP token and no secret or connector-internal COTAL_* vars", childEnv.mcpTokenPresent === true && (childEnv.cotalLeak as string[]).length === 0, childEnv);
  check(
    "child receives non-secret seat attribution for `cotal stop --self` (#7594)",
    childEnv.seatAttribution?.COTAL_SPACE === space &&
      childEnv.seatAttribution?.COTAL_MANAGER_INSTANCE === "m".repeat(30) &&
      childEnv.seatAttribution?.COTAL_NAME === PEER &&
      childEnv.seatAttribution?.COTAL_ID === PEER &&
      childEnv.seatAttribution?.COTAL_LIFECYCLE_UID === "l".repeat(30) &&
      childEnv.seatAttribution?.COTAL_ACCEPTED_TOKEN === undefined &&
      childEnv.seatAttribution?.COTAL_HOME === join(dir, "cotal-home"),
    childEnv,
  );
  check("MCP token never rides argv by value", !/mcp_servers\.cotal\.bearer_token=/.test(argvStr), argv);
  const instructions = String(threadStart.developerInstructions ?? "");
  check(
    "developerInstructions carry the mesh identity",
    instructions.includes(`"${PEER}"`) && instructions.includes(`"${space}"`),
  );

  for (let i = 0; i < 300 && !online; i++) await sleep(100);
  check("codex host peer comes online", online);

  // (1b) what the ROSTER (and so the dashboard) can actually say about this agent. The web UI
  // renders `connector` as the harness badge and `model · variant` beside it, all from presence
  // meta — so a connector that never publishes them is invisible there no matter what it was
  // launched with. `variant` is codex's reasoning effort, and it only appears when one was
  // requested: there is no way to read the effort back off a running thread, so an unset variant
  // is honestly absent rather than guessed.
  const cardMeta = await waitFor("the peer's presence card", () => {
    const m = operator.getRoster().find((p) => p.card.name === PEER)?.card.meta;
    return m?.model ? m : undefined;
  });
  check("presence names the harness, so the dashboard can badge it", cardMeta.connector === "codex", cardMeta);
  check("presence carries the model", cardMeta.model === "fake-model", cardMeta);
  check("presence carries the reasoning effort as `variant`", cardMeta.variant === "high", cardMeta);

  // (2) wake: a DM drives a turn with the rendered batch.
  await dm("hello-one");
  const t1 = await waitFor("turn 1", () => turnStarts().find((t) => t.includes("hello-one")));
  check("DM wakes a turn carrying the rendered batch", t1.includes("DM from operator"), t1);

  // (3) ack-on-completion: the next turn must NOT re-carry hello-one.
  await sleep(500);
  await dm("hello-two");
  const t2 = await waitFor("turn 2", () => turnStarts().find((t) => t.includes("hello-two")));
  check("completed turn's batch never redelivers", !t2.includes("hello-one"), t2);

  // (4) steer: a directed message mid-turn joins the live turn.
  await sleep(500);
  await dm("SLOW block");
  await waitFor("SLOW turn", () => turnStarts().find((t) => t.includes("SLOW block")));
  await dm("steer-payload");
  const steered = await waitFor("steer", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/steer" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("steer-payload")),
    ),
  );
  check("directed message steers into the live turn", steered !== undefined);
  await sleep(1500); // let the SLOW turn complete (acks both)
  await dm("post-steer");
  const t4 = await waitFor("post-steer turn", () => turnStarts().find((t) => t.includes("post-steer")));
  check("steered batch acked with its turn", !t4.includes("steer-payload") && !t4.includes("SLOW block"), t4);

  // (4a) #674: a raw DM with an EMPTY wire id drives a turn of its own when the host is idle, and
  // the turn's start ledger records its RECEIVE key (a minted one — the raw id is "") so the
  // boundary ack addresses something real. Under the ledger-keyed-by-id mutation the ack drains
  // "" instead, the message never commits, and the turn boundary immediately re-drives it — the
  // marker text appears in a SECOND turn start (here: before the probe is even sent).
  await sleep(300);
  await rawEmptyIdDm("empty-drive");
  const tD = await waitFor("empty-id drive turn", () => turnStarts().find((t) => t.includes("empty-drive")));
  check("an empty-id DM drives a turn and never re-drives (#674)", true, tD);
  await sleep(800); // let a mutant's un-acked re-drive run; a healthy boundary commits and stays idle
  check(
    "the driven empty-id DM committed at its boundary (no second turn carries it)",
    turnStarts().filter((t) => t.includes("empty-drive")).length === 1,
    turnStarts().filter((t) => t.includes("empty-drive")),
  );

  // (4b) #674: an empty-id DM steered mid-turn carries exactly once. `surfaced` holds RECEIVE
  // keys; the steer filter must test `i.recvKey` against that set. Under the raw-id mutation an
  // empty-id item's id ("") is never in the set, so it is steered a SECOND time into the same
  // turn — the steer injection would name it twice.
  await sleep(300);
  await dm("SLOW empty-window");
  await waitFor("SLOW empty-window turn", () => turnStarts().find((t) => t.includes("SLOW empty-window")));
  await rawEmptyIdDm("empty-steer");
  await waitFor("empty-id steer", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/steer" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("empty-steer")),
    ),
  );
  await sleep(1500); // let the SLOW empty-window turn COMPLETE before counting: a :648 raw-id
  // mutant re-steers the id-less item for as long as the turn stays open (a storm of turn/steer
  // entries), so the count must span the whole journal after the window closes — counting inside
  // the first matching entry would let every re-steer past the same guard.
  const emptySteerCount = logEntries().filter(
    (e) =>
      e.ev === "recv" &&
      e.method === "turn/steer" &&
      ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("empty-steer")),
  ).length;
  check(
    "an empty-id DM steered mid-turn is not steered twice (#674)",
    emptySteerCount === 1,
    { emptySteerCount },
  );
  check(
    "no turn start ever carries the steered empty-id text",
    turnStarts().every((t) => !t.includes("empty-steer")),
    turnStarts().filter((t) => t.includes("empty-steer")),
  );
  // (the probe DM's marker shares no substring with `empty-steer`, so the ack checks below can
  // test the text's absence without matching the probe itself)
  await dm("post-674-probe");
  const tE3 = await waitFor("post-674-probe turn", () => turnStarts().find((t) => t.includes("post-674-probe")));
  check(
    "the steered empty-id DM was acked with its turn",
    !tE3.includes("empty-steer") && !tE3.includes("SLOW empty-window"),
    tE3,
  );

  // (4c) #674: two raw DMs with EMPTY wire ids, published back-to-back into ONE turn. The
  // first-party APIs mint an id per message, so an empty id can only come off the wire from a
  // raw client — exactly the foreign shape `empty-id-ingest` drives at the MeshAgent layer.
  // `drive()` peeks the inbox synchronously in the first `incoming` dispatch, so two DMs into an
  // IDLE host are deterministically two turns; the one open window is a live turn, and steers are
  // how both join it. The ADAPTER seam is what this cell grades: the surfaced ids the turn owns
  // are receive keys (a minted one for each id-less item, start and steers alike), and the
  // boundary acks by exactly those keys — otherwise the ack addressed "" twice, nothing commits,
  // and the boundary's pump re-carries both texts into the very next turn (the ledger-keyed-by-id
  // mutation this cell must catch).
  await sleep(300);
  await dm("SLOW empty-frame");
  await waitFor("SLOW empty-frame turn", () => turnStarts().find((t) => t.includes("SLOW empty-frame")));
  await rawEmptyIdDm("empty-a", { flush: false });
  await rawEmptyIdDm("empty-b");
  const emptySteerTexts = () =>
    logEntries()
      .filter((e) => e.ev === "recv" && e.method === "turn/steer")
      .map((e) => ((e.params?.input as { text?: string }[] | undefined) ?? []).map((i) => i.text ?? "").join("\n"));
  await waitFor("both empty-id DMs steered into the open turn", () => {
    const texts = emptySteerTexts();
    return texts.some((t) => t.includes("empty-a")) && texts.some((t) => t.includes("empty-b")) ? texts : undefined;
  });
  await sleep(1500); // let the SLOW empty-frame turn complete (its boundary is the ack site)
  const emptySteered = emptySteerTexts();
  check(
    "two empty-id DMs in one turn both commit (#674)",
    emptySteered.filter((t) => t.includes("empty-a")).length === 1 &&
      emptySteered.filter((t) => t.includes("empty-b")).length === 1,
    emptySteered,
  );
  check(
    "no turn start ever carries either empty-id text (steers joined, never drove)",
    turnStarts().every((t) => !t.includes("empty-a") && !t.includes("empty-b")),
    turnStarts().filter((t) => t.includes("empty-a") || t.includes("empty-b")),
  );
  await sleep(500);
  await dm("after-empty");
  const tE2 = await waitFor("post-empty turn", () => turnStarts().find((t) => t.includes("after-empty")));
  check(
    "the empty-id batch was committed at its boundary (neither text returns)",
    !tE2.includes("empty-a") && !tE2.includes("empty-b"),
    tE2,
  );

  // (5) interrupt: an OPERATOR interrupt dismisses the batch — acked, not redelivered. HANG holds
  // the turn open until it is interrupted (the fake's self-interrupt fallback after ~1s stands in
  // for an operator's Escape in the attached TUI, since this host never calls driver.interrupt()
  // itself outside shutdown()). Dismissed means the marker appears in exactly ONE turn/start ever
  // (the boundary never re-drives it); a mutant that leaves it un-acked instead redrives it into a
  // SECOND turn immediately, before "after-hang" is even sent — so the count, not the last turn's
  // content, is what actually distinguishes dismissed from redelivered.
  await sleep(300);
  await dm("HANG now");
  await waitFor("HANG turn", () => turnStarts().find((t) => t.includes("HANG now")));
  await sleep(1500); // let the self-interrupt fallback fire and the boundary settle (and, on a
  // mutant, let the redelivery it triggers run to completion too)
  const hangOccurrences = turnStarts().filter((t) => t.includes("HANG now")).length;
  check("interrupted turn's batch is dismissed, not redelivered", hangOccurrences === 1, hangOccurrences);
  await dm("after-hang");
  await waitFor("after-hang turn", () => turnStarts().find((t) => t.includes("after-hang")));

  // (5b) an unknown terminal status (missing/unrecognized `status`) is neither a real interrupt
  // nor a completion — the batch stays un-acked, same as today, so the boundary immediately
  // redrives it into a second turn (no backoff, unlike `failed`); the fake's marker is one-shot,
  // so that redelivery completes normally. The wait is caught rather than left to throw, so a
  // mutant that acks it instead reddens a named check rather than an uncaught timeout.
  await sleep(300);
  const goOnsBeforeUnknown = goOns();
  await dm("UNKNOWNSTATUS now");
  await waitFor("unknown-status turn", () => turnStarts().find((t) => t.includes("UNKNOWNSTATUS now")));
  const unknownRedelivered = await waitFor("unknown-status redelivery", () =>
    goOns() > goOnsBeforeUnknown ? true : undefined,
  ).catch(() => false);
  check("unknown terminal status leaves the batch un-acked, and the next turn does not repeat it",
    unknownRedelivered === true && turnStarts().filter((t) => t.includes("UNKNOWNSTATUS now")).length === 1);
  await dm("after-unknown");
  await waitFor("after-unknown turn", () => turnStarts().find((t) => t.includes("after-unknown")));

  // (6) failed: the batch is NOT acked — the backoff timer retries it (the fake's FAIL is
  // one-shot, so the retry completes and acks), and the loop is not wedged afterwards.
  await sleep(300);
  const failSentAt = Date.now();
  const goOnsBeforeFail = goOns();
  await dm("FAIL this");
  await waitFor("FAIL turn", () => turnStarts().find((t) => t.includes("FAIL this")));
  const failSeenAt = Date.now();
  const retried = await waitFor("failed-turn retry", () =>
    goOns() > goOnsBeforeFail ? true : undefined,
  );
  check("failed turn's batch retries with backoff (never acked-dropped), and the retry does not repeat it",
    retried === true && turnStarts().filter((t) => t.includes("FAIL this")).length === 1);
  // The fake fails this turn in the same frame it starts it, so the host handles the start and
  // the failure in one tick. Its start clears the condition and its failure sets one; the record
  // that STANDS after the boundary is whichever write went out last. Grade that standing record,
  // not whether the condition was ever glimpsed: the presence bucket keeps one revision per key,
  // so a condition written first and cleared a millisecond later may or may not reach a watcher,
  // and a glimpse would pass by luck. The retry follows a one-second backoff, so every push in the
  // window after the failed start and before it belongs to the failed turn's boundary.
  const boundary = presenceLog.filter((e) => e.at >= failSentAt && e.at < failSeenAt + 600);
  const standing = boundary.at(-1)?.condition;
  check(
    "failed turn relays Codex's kind of error as a rate-limit condition",
    standing?.code === "rate_limit" && standing.source === "rateLimitExceeded" && standing.message === "The model provider limits the number of requests.",
    boundary,
  );
  check("and nothing the host published holds a word of the provider's answer",
    ["sk-made-up", "ada@example.com", "gateway.example", "8443"].every((word) => !JSON.stringify(presenceLog).includes(word)), boundary);
  await dm("after-fail");
  const t6 = await waitFor("post-fail turn", () => turnStarts().find((t) => t.includes("after-fail")));
  check("loop released after the failed batch settled", !t6.includes("FAIL this"), t6);
  check(
    "a later normal turn clears the prior condition",
    await waitFor("condition clear", () => operator.getRoster().find((p) => p.card.name === PEER)?.condition === undefined ? true : undefined),
  );

  // (7) the cotal_* MCP surface: the app-server calls it ITSELF over loopback HTTP, which is why
  // it works identically on a mesh-driven turn and one typed into the attached TUI.
  await sleep(300);
  await dm("TOOL:roster please");
  const toolReply = await waitFor("tool reply", () =>
    logEntries().find((e) => e.ev === "toolReply"),
  );
  const replyText = JSON.stringify(toolReply.result ?? toolReply.error ?? "");
  check("MCP tools/call round-trips (roster shows the operator)", replyText.includes("operator"), replyText);
  const noAuth = await waitFor("unauthenticated tool call", () => logEntries().find((e) => e.ev === "toolReplyNoAuth"));
  check("MCP endpoint refuses a call with no bearer token", noAuth.httpStatus === 401, noAuth);

  // Everyone in the space reads the roster, so the activity names the kind of work alone.
  const kindsFrom = presenceLog.length;
  await dm("KINDS of work");
  await waitFor("items of each kind", () => logEntries().find((e) => e.ev === "kindsEnded"));
  const activities = presenceLog.slice(kindsFrom).map((e) => e.activity);
  check("a running command reads as a shell command", activities.includes("shell command"), activities);
  check("a tool call reads as its tool's name", activities.includes("read_file"), activities);
  check("no activity carries a command, a path, a query or an argument",
    activities.length > 0 && !presenceLog.some((e) => JSON.stringify(e).includes("private-canary")), activities);

  await dm("APPROVAL probe");
  await waitFor("approval request", () => logEntries().find((e) => e.ev === "serverRequest" && e.method === "execCommandApproval"));
  const approvalCondition = await waitFor("approval presence condition", () =>
    // Same race as the failed-turn condition above: the approval `waiting` condition and a
    // later turn's `working` (which clears it) can both land before anything polls the live
    // roster. Read the recorded push log instead of `operator.getRoster()`.
    presenceLog.find((e) => e.condition?.source === "execCommandApproval")?.condition,
  );
  check("Codex approval requests relay the approval condition", approvalCondition.code === "approval", approvalCondition);
  // #3840: the request is declined in the same call that announces it, so the wait is over at
  // once. The seat must go back to `working` (clearing the condition) before the turn ends, or
  // the turn ends waiting→idle and the working→idle boundary never fires.
  const afterWait = await waitFor("presence after the approval wait", () => {
    const i = presenceLog.findIndex((e) => e.condition?.source === "execCommandApproval");
    return i < 0 ? undefined : presenceLog.slice(i + 1).find((e) => e.status !== "waiting");
  });
  check("an auto-declined request returns the seat to working before the turn ends", afterWait.status === "working", afterWait);

  // (7b) MULTI-CLIENT OWNERSHIP. The app-server broadcasts turn lifecycle to every attached
  // client, so with the TUI attached the host sees terminals for turns a HUMAN started. A
  // foreign turn's `completed` must never finalize the host's own batch: the batch was never
  // carried by it, so acking there loses the message outright. Our OWN turn then ends
  // `interrupted` (the human's typing stole the terminal) — an interrupt this host did not
  // issue, so it dismisses the batch exactly like an operator's Escape would (one occurrence
  // ever, the same counting shape as (5): a mutant that leaves it un-acked redrives it into a
  // second turn immediately, before any later DM is even sent).
  await sleep(300);
  await dm("FOREIGN turn steals the terminal");
  await waitFor("FOREIGN turn", () => turnStarts().find((t) => t.includes("FOREIGN turn steals")));
  await sleep(500); // let the foreign turn complete and our own turn end interrupted
  const foreignOccurrences = turnStarts().filter((t) => t.includes("FOREIGN turn steals")).length;
  check(
    "a foreign (TUI-owned) turn's completion never acks the host's batch, but our own interrupted turn dismisses it",
    foreignOccurrences === 1,
    foreignOccurrences,
  );
  await dm("after-foreign");
  await waitFor("after-foreign turn", () => turnStarts().find((t) => t.includes("after-foreign")));

  // (7c) STANDALONE TUI TURN. Someone types in the TUI while nothing of ours is open, and a DM
  // lands mid-turn. steerPending declines (we have no connector-started turn) so it buffers — and the
  // foreign terminal is not our boundary, so nothing else is coming. The host must still pump at
  // that edge, or the message sits in the inbox until unrelated traffic happens to wake the loop.
  await sleep(300);
  await dm("SOLOTUI hold");
  await waitFor("solo TUI turn started", () => logEntries().find((e) => e.ev === "soloTuiTurn"));
  await dm("stranded-during-tui");
  const pumped = await waitFor("buffered DM driven after the TUI turn", () =>
    turnStarts().find((t) => t.includes("stranded-during-tui")),
  );
  check("a DM arriving during a standalone TUI turn is driven when that turn ends", pumped !== undefined, pumped);
  // #5688: while that turn runs, the agent can read the DM with a peek, which clears nothing — the
  // drive above is the proof the peek left it to the turn loop.
  const toolText = (e: LogEntry | undefined) =>
    (e?.res?.body?.result?.content ?? []).map((c) => c.text ?? "").join("\n");
  const soloPeek = logEntries().find((e) => e.ev === "soloPeek");
  check(
    "a peek during an externally started turn shows the queued DM and clears nothing",
    toolText(soloPeek).includes("stranded-during-tui") && toolText(soloPeek).includes("peek: nothing cleared"),
    soloPeek,
  );
  check(
    "automatic DM delivery does not steer an externally started turn",
    !logEntries().some(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/steer" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) =>
          (i.text ?? "").includes("stranded-during-tui"),
        ),
    ),
  );
  await sleep(500);
  await dm("after-solo");
  const tSolo = await waitFor("post-solo turn", () => turnStarts().find((t) => t.includes("after-solo")));
  check("the pumped batch was acked with its own turn", !tSolo.includes("stranded-during-tui"), tSolo);

  // The agent asks for them itself: a plain read in a turn the connector did not start returns the
  // waiting posts and clears them, so the connector's next turn carries only what came after the read.
  await sleep(500);
  await dm("SOLOREAD hold");
  await waitFor("the turn that reads", () => logEntries().find((e) => e.ev === "soloReadTurn"));
  const posts = Array.from({ length: 16 }, (_, i) => `handled-post-${i + 1}.`);
  for (const post of posts) await operator.multicast(post, { channel: "team" });
  await waitFor("the second read", () => logEntries().find((e) => e.ev === "soloReadAgain"));
  await dm("after-the-read");
  const afterRead = await waitFor("the message sent after the read", () => turnStarts().find((t) => t.includes("after-the-read")));
  const [firstRead, secondRead] = ["soloRead", "soloReadAgain"].map((ev) => toolText(logEntries().find((e) => e.ev === ev)));
  check("a plain read in an externally started turn returns the 16 waiting posts", posts.every((post) => firstRead!.includes(post)), firstRead);
  check("and a second read finds none of them", !secondRead!.includes("handled-post-") && !secondRead!.includes("queued"), secondRead);
  await sleep(500);
  check("no later turn brings a post that was read, and the message sent after the read comes", !turnStarts().some((t) => t.includes("handled-post-")), afterRead);

  // In a turn the connector started, its own end commits what it carries, so a plain read leaves that and the post.
  await dm("OWNREAD hold");
  await waitFor("the connector's turn that reads", () => logEntries().find((e) => e.ev === "ownReadTurn"));
  await operator.multicast("post-in-own-turn", { channel: "team" });
  const ownRead = toolText(await waitFor("the read in the connector's turn", () => logEntries().find((e) => e.ev === "ownRead")));
  check("a plain read in the connector's own turn leaves the waiting post", ownRead.includes("2 connector-managed automatic messages are still queued; peek to read them now."), ownRead);
  check("and the next turn brings it", await waitFor("the post after the connector's turn", () => turnStarts().find((t) => t.includes("post-in-own-turn"))) !== undefined);

  // (7d) a turn we CLAIMED but never saw start. The claim comes from the turn/start response;
  // if closing the ledger also required a `turn/started` we never got, the host would wait for a
  // boundary that can no longer arrive and the loop would wedge permanently.
  await sleep(300);
  await dm("NOSTART please");
  await waitFor("nostart turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("NOSTART")),
    ),
  );
  await sleep(1200);
  await dm("after-nostart");
  const tNoStart = await waitFor("post-nostart turn", () => turnStarts().find((t) => t.includes("after-nostart")), 25_000);
  check("a terminal for a claimed-but-never-started turn still closes the ledger", tNoStart !== undefined);

  // (7e) the SYMMETRIC ordering: `turn/started` and `turn/completed` both land BEFORE the
  // `turn/start` response that names the turn. At the terminal the id is live but not yet
  // claimed, so classifying it there would call OUR turn foreign, leave the host's accounting
  // armed forever, and then claim a dead turn. Holding an unclaimed terminal while one of our
  // starts is outstanding is what makes both orderings resolve to the same answer.
  await sleep(300);
  await dm("LATERESP please");
  await waitFor("lateresp turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("LATERESP")),
    ),
  );
  await sleep(800);
  await dm("after-lateresp");
  const tLate = await waitFor("post-lateresp turn", () => turnStarts().find((t) => t.includes("after-lateresp")), 25_000);
  check("a terminal arriving before its own turn/start response still closes the ledger", tLate !== undefined);
  check("the LATERESP batch was acked, not redelivered", !tLate.includes("LATERESP please"), tLate);

  // (7f) the THIRD valid ordering, and the one that survives both fixes above unless the hold
  // happens FIRST: the terminal arrives before `turn/started` (which never comes) AND before the
  // response. The turn is neither live nor claimed at that instant, so a closability test applied
  // ahead of the pending-start check throws away our own boundary, and the late response then
  // claims a turn that is already gone.
  await sleep(300);
  await dm("TERMONLY please");
  await waitFor("termonly turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("TERMONLY")),
    ),
  );
  await sleep(800);
  await dm("after-termonly");
  const tTerm = await waitFor("post-termonly turn", () => turnStarts().find((t) => t.includes("after-termonly")), 25_000);
  check("a terminal preceding BOTH its start notification and its response still closes the ledger", tTerm !== undefined);
  check("the TERMONLY batch was acked, not redelivered", !tTerm.includes("TERMONLY please"), tTerm);

  // (7g) the FOURTH ordering, and the only one that breaks the loop rather than one turn: a
  // `turn/started` arriving AFTER its own terminal. All three events are independently ordered,
  // so this is ordinary, not a misbehaving server. Recording liveness from that late start
  // re-adds a turn that no future terminal can close — the driver reads `busy` forever, `drive()`
  // refuses, and `steerPending` refuses too because no turn of ours is open, so every later
  // message buffers silently with no error and no recovery short of a restart. Both routes to it
  // are pinned: straight through (response → terminal → started) and through the buffered hold
  // (terminal → started → response).
  await sleep(300);
  await dm("LATESTART please");
  await waitFor("latestart turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("LATESTART")),
    ),
  );
  await sleep(900);
  await dm("after-latestart");
  const tLateStart = await waitFor("post-latestart turn", () => turnStarts().find((t) => t.includes("after-latestart")), 25_000);
  check("a turn/started arriving after its own terminal does not wedge the loop", tLateStart !== undefined);
  check("the LATESTART batch was acked on its real boundary", !tLateStart.includes("LATESTART please"), tLateStart);

  await sleep(300);
  await dm("TERMSTART please");
  await waitFor("termstart turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("TERMSTART")),
    ),
  );
  await sleep(900);
  await dm("after-termstart");
  const tTermStart = await waitFor("post-termstart turn", () => turnStarts().find((t) => t.includes("after-termstart")), 25_000);
  check("a late start landing during the buffered hold does not wedge the loop", tTermStart !== undefined);
  check("the TERMSTART batch was acked, not redelivered", !tTermStart.includes("TERMSTART please"), tTermStart);

  // (7h) the last two orderings, which close the class. A turn produces exactly three events —
  // the `turn/start` RESPONSE (R), `turn/started` (S), and `turn/completed` (C) — and JSON-RPC
  // orders none of them against each other: a notification may precede the response to a request
  // still in flight. That is 3! = 6 arrangements, plus the 2 where S never comes at all, so the
  // class is exactly 8 and every one of them is a real thing codex may do. Five were pinned above
  // and by the ordinary turns (R S C) that every other section drives; SAMECHUNK pins R S C
  // delivered in a single stdout write, where both notifications are handled synchronously before
  // the awaited response continuation runs. These are the remaining two. They are here to prove
  // the enumeration is complete and to keep it that way: each of the four fixes above was found
  // only after an ordering wedged delivery in a way no error ever reported.
  //
  //   R S C  ordinary turns + SAMECHUNK   S R C  here            C R S  here
  //   R C S  (7g) LATESTART               S C R  (7e) LATERESP   C S R  (7g) TERMSTART
  //   R C    (7d) NOSTART                 C R    (7f) TERMONLY
  await sleep(300);
  await dm("STARTFIRST please");
  await waitFor("startfirst turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("STARTFIRST")),
    ),
  );
  await sleep(900);
  await dm("after-startfirst");
  const tStartFirst = await waitFor("post-startfirst turn", () => turnStarts().find((t) => t.includes("after-startfirst")), 25_000);
  check("a turn that goes live before its own response is still recognized as ours", tStartFirst !== undefined);
  check("the STARTFIRST batch was acked, not redelivered", !tStartFirst.includes("STARTFIRST please"), tStartFirst);

  await sleep(300);
  await dm("TERMRESP please");
  await waitFor("termresp turn accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("TERMRESP")),
    ),
  );
  await sleep(900);
  await dm("after-termresp");
  const tTermResp = await waitFor("post-termresp turn", () => turnStarts().find((t) => t.includes("after-termresp")), 25_000);
  check("a held terminal still tombstones its turn against a later stale start", tTermResp !== undefined);
  check("the TERMRESP batch was acked, not redelivered", !tTermResp.includes("TERMRESP please"), tTermResp);

  // (9a) transiently rejected turn/start: the batch stays un-acked and the backoff retry
  // re-drives it (the fake rejects the first matching RPC only).
  await sleep(300);
  await dm("REJECTSTART go");
  const restarted = await waitFor("turn/start retry", () =>
    logEntries().filter(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/start" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("REJECTSTART")),
    ).length >= 2
      ? true
      : undefined,
  );
  check("rejected turn/start retries with backoff", restarted === true);

  // (9b) steer accept colliding with the turn's completion in ONE chunk. The settle barrier
  // makes the outcome DETERMINISTIC: the server wrote the accept before the terminal event
  // (had completion won, expectedTurnId would have REJECTED the steer), so the turn saw the
  // message — the accepted id is promoted and acked exactly once. Assert: steered, acked (no
  // redelivery), and the loop stays healthy afterwards.
  await sleep(300);
  await dm("RACE hold");
  await waitFor("RACE turn", () => turnStarts().find((t) => t.includes("RACE hold")));
  await dm("race-steer");
  await waitFor("race steer accepted", () =>
    logEntries().find(
      (e) =>
        e.ev === "recv" &&
        e.method === "turn/steer" &&
        ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("race-steer")),
    ),
  );
  await sleep(1200); // settle: any (wrong) redelivery would surface here
  check(
    "raced steer is acked exactly once (accept happened-before completion; no redelivery)",
    !turnStarts().some((t) => t.includes("race-steer")),
  );
  await dm("post-race");
  await waitFor("post-race turn", () => turnStarts().find((t) => t.includes("post-race")));
  check("loop healthy after the raced steer", true);

  // (9c) turn/start response + turn/started + turn/completed in ONE chunk: the response-side
  // continuation must NOT resurrect the just-completed turn (which would wedge the loop busy
  // forever). Proof: the NEXT DM must still drive a turn.
  await sleep(300);
  await dm("SAMECHUNK once");
  await waitFor("same-chunk turn", () => turnStarts().find((t) => t.includes("SAMECHUNK")));
  await sleep(500);
  await dm("after-samechunk");
  const t9c = await waitFor("post-samechunk turn", () => turnStarts().find((t) => t.includes("after-samechunk")));
  check("same-chunk terminal does not wedge the loop (next DM drives)", t9c !== undefined);

  // (10) transport: the app-server runs as an AUTHENTICATED loopback websocket LISTENER, not a
  // private stdio pipe. The listener is what makes the real Codex TUI attachable to this very
  // thread; the capability token is what keeps other OS users and off-box callers from driving
  // the agent through it (the listener has no auth of its own). It is NOT a boundary against a
  // same-uid sibling — see docs/connect-codex.mdx#limits.
  const argvText = argv.join(" ");
  check("child argv: the app-server listens on a loopback websocket", argvText.includes("--listen ws://127.0.0.1:0"), argv);
  check(
    "child argv: the listener demands a capability token",
    argvText.includes("--ws-auth capability-token") && argvText.includes("--ws-token-file"),
    argv,
  );
  check("the host connected with a valid token", logEntries().some((e) => e.ev === "connected"));
  check(
    "no unauthenticated connection was ever accepted",
    !logEntries().some((e) => e.ev === "unauthorized"),
    logEntries().filter((e) => e.ev === "unauthorized"),
  );
  const tokenPath = argv[argv.indexOf("--ws-token-file") + 1];
  check(
    "the token file is owner-only (0600)",
    (statSync(tokenPath).mode & 0o777) === 0o600,
    (statSync(tokenPath).mode & 0o777).toString(8),
  );
  check(
    "the thread is primed, so the TUI can attach before the first mesh turn",
    logEntries().some((e) => e.ev === "recv" && e.method === "thread/inject_items"),
  );

  // (8) unexpected app-server death mid-turn. The manager RETIRES a lifecycle on process exit
  // (freeSlot → deprovision) rather than restarting it, and a same-name successor gets a fresh
  // delivery frontier — so a host that exited here would STRAND the un-acked in-flight batch.
  // The host must instead restart the CHILD on the same mesh lifecycle and re-drive that batch.
  // Proof: the host stays alive, a SECOND app-server process boots, and a new turn about the same
  // message completes — end to end, not just "the host exited nonzero".
  await sleep(300);
  const boots = () => logEntries().filter((e) => e.ev === "argv").length;
  const bootsBefore = boots();
  const goOnsBeforeDeath = goOns();
  let hostExited: number | null | "alive" = "alive";
  host!.on("exit", (code) => (hostExited = code));
  await dm("DIE now");
  await waitFor("app-server death recorded", () => logEntries().find((e) => e.ev === "died"));
  await waitFor("app-server respawned (second boot)", () => (boots() > bootsBefore ? true : undefined));
  check("host SURVIVES the app-server crash (lifecycle preserved)", hostExited === "alive", hostExited);
  // The un-acked batch re-drives after the app-server resumes the thread.
  await waitFor(
    "crashed batch re-driven on the restarted thread",
    () => (goOns() > goOnsBeforeDeath ? true : undefined),
  );
  check("un-acked crashed batch goes on in the SAME incarnation, without a second copy", turnStarts().filter((t) => t.includes("DIE now")).length === 1);
  // A fresh DM still drives a turn after recovery.
  await dm("post-crash");
  const t8 = await waitFor("post-crash turn", () => turnStarts().find((t) => t.includes("post-crash")));
  check("turn loop healthy after the restart", t8 !== undefined);
  check("host still alive after recovery", hostExited === "alive", hostExited);
  // The MCP endpoint belongs to the HOST, not the app-server, so it outlives the crash — and the
  // brand-new child must still be able to authenticate to it (fresh process, same bearer env).
  const toolRepliesBefore = logEntries().filter((e) => e.ev === "toolReply").length;
  await dm("TOOL:roster after crash");
  const postCrashTool = await waitFor("tool reply on the restarted app-server", () =>
    logEntries().filter((e) => e.ev === "toolReply").length > toolRepliesBefore
      ? logEntries().filter((e) => e.ev === "toolReply").at(-1)
      : undefined,
  );
  check(
    "cotal tools still reachable after an app-server restart (endpoint outlives the child)",
    JSON.stringify(postCrashTool.result ?? postCrashTool.error ?? "").includes("operator"),
    postCrashTool,
  );

  // (8d) app-server crash with the TUI ATTACHED. A real TUI holds a websocket to the listener
  // and exits the moment it disappears. If that exit is read as "the operator quit the session"
  // it triggers a cooperative shutdown, which races crash recovery and retires the lifecycle —
  // destroying exactly the same-lifecycle redrive the restart rail exists to preserve. The old
  // UI must be retired as EXPECTED synchronously, before the replacement is awaited.
  const tcLog = join(dir, "tuicrash.log.jsonl");
  const tcEntries = (): LogEntry[] => readJsonLines<LogEntry>(tcLog);
  const tuiCrash = (tuiHostRef = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "tuicrashpeer",
      COTAL_ID: "tuicrashpeer",
      COTAL_LIFECYCLE_UID: "v".repeat(30),
      COTAL_MANAGER_INSTANCE: "k".repeat(30),
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: tcLog,
      COTAL_CODEX_TUI: "1",
      FAKE_CODEX_TUI_ATTACH: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  }));
  let tcExited: number | null | "alive" = "alive";
  let tcStderr = "";
  tuiCrash.stderr!.setEncoding("utf8").on("data", (chunk: string) => { tcStderr += chunk; });
  tuiCrash.on("exit", (code) => (tcExited = code));
  await waitFor("tuicrash: TUI attached to the listener", () => tcEntries().find((e) => e.ev === "tuiAttached"));
  const hostLog = await waitFor("Codex host log announcement", () => /host log continues in ([^\n]+)\n/.exec(tcStderr)?.[1]);
  const handoff = tcStderr.indexOf("handing the terminal to Codex");
  check("Codex startup still reports readiness on stderr before the TUI handoff", handoff >= 0 && tcStderr.slice(0, handoff).includes("[cotal-codex] ready"));
  // The fixture has no Manager on the pinned turn rail. The real relay emits a diagnostic when
  // the unanswered pull ends, after the terminal was handed to the attached TUI.
  const diagnostic = "[cotal-connector] the run-turn pull is not answering";
  const inHostLog = () => existsSync(hostLog) && readFileSync(hostLog, "utf8").includes(diagnostic);
  const onTerminal = () => tcStderr.slice(handoff).includes(diagnostic);
  await waitFor("the unanswered turn-pull diagnostic", () => inHostLog() || onTerminal() ? true : undefined);
  check("shared connector diagnostics stay in the private host log while the Codex TUI owns stderr",
    tcExited === "alive" && inHostLog() && !onTerminal());
  const tcOnline = await waitFor("tuicrash peer online", () =>
    operator.getRoster().find((p) => p.card.name === "tuicrashpeer")?.card.id,
  );
  const tcBootsBefore = tcEntries().filter((e) => e.ev === "argv" && !(e.argv ?? []).includes("resume")).length;
  await operator.unicast(tcOnline, "DIE now");
  await waitFor("tuicrash: app-server died", () => tcEntries().find((e) => e.ev === "died"));
  // (The old UI may die either way — SIGTERM'd by the synchronous retirement, or on its own when
  // the socket drops. Which one wins is a race and not the invariant; the invariant is that
  // neither outcome shuts the agent down.)
  await waitFor(
    "tuicrash: app-server respawned",
    () => (tcEntries().filter((e) => e.ev === "argv" && !(e.argv ?? []).includes("resume")).length > tcBootsBefore ? true : undefined),
    30_000,
  );
  await sleep(1500); // a mis-classified TUI exit would have called shutdown() by now
  check("a TUI dying with its crashed app-server does NOT shut the agent down", tcExited === "alive", tcExited);
  // `>= 2` is a lower bound, so waiting for the count to REACH 2 is sound: the replacement TUI is
  // spawned asynchronously after the respawn, and nothing above waited on its `tui` line landing.
  // The timeout is the failure — a replacement that never attaches never reaches 2.
  const tcTuis = await waitFor(
    "a replacement TUI is attached to the new listener",
    () => (tcEntries().filter((e) => e.ev === "tui").length >= 2 ? tcEntries().filter((e) => e.ev === "tui").length : undefined),
    30_000,
  );
  check("a replacement TUI is attached to the new listener", tcTuis >= 2, tcTuis);
  tuiCrash.kill("SIGTERM");
  await Promise.race([once(tuiCrash, "exit"), sleep(8_000)]);

  // (8b) the restart budget is BOUNDED: a codex that dies every incarnation is a crash loop, and
  // the host must give up loudly rather than respawn forever (an endless silent respawn would
  // hold a live mesh identity in front of a Codex that can never run a turn).
  const looper = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "looppeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_DIE_ALWAYS: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let loopErr = "";
  looper.stderr!.setEncoding("utf8");
  looper.stderr!.on("data", (d: string) => (loopErr += d));
  const loopExit = await Promise.race([
    new Promise<number | null>((r) => looper.on("exit", (code) => r(code))),
    sleep(30_000).then(() => "timeout" as const),
  ]);
  check("crash LOOP is fatal, not an endless respawn", typeof loopExit === "number" && loopExit !== 0, {
    loopExit,
    err: loopErr.slice(-200),
  });
  check(
    "the fatal names the crash loop, and only the bounded number of restarts were attempted",
    /crashes in \d+s/.test(loopErr) && (loopErr.match(/restarting it \(/g) ?? []).length === 3,
    { restarts: (loopErr.match(/restarting it \(/g) ?? []).length, err: loopErr.slice(-300) },
  );

  // (10b) tool honesty: codex treats an unreachable MCP server as a warning and runs on without
  // it. Here that would be a peer that joins, soaks deliveries, and can answer none of them — so
  // an unready cotal server must be fatal BEFORE presence, exactly like missing credentials.
  const mcpFailLog = join(dir, "mcpfail.log.jsonl");
  const mcpFail = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "mcpfailpeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: mcpFailLog,
      FAKE_CODEX_MCP_FAIL: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let mcpFailErr = "";
  mcpFail.stderr!.setEncoding("utf8");
  mcpFail.stderr!.on("data", (d: string) => (mcpFailErr += d));
  let sawMcpFailPeer = false;
  const mcpFailWatch = (e: { type: string; presence: { card: { id: string; name: string } } }) => {
    if (e.presence.card.name === "mcpfailpeer" && e.type !== "offline") sawMcpFailPeer = true;
  };
  operator.on("presence", mcpFailWatch);
  const mcpFailExit = await Promise.race([
    new Promise<number | null>((r) => mcpFail.on("exit", (code) => r(code))),
    sleep(60_000).then(() => "timeout" as const),
  ]);
  operator.off("presence", mcpFailWatch);
  check("a codex without the cotal tools refuses to join the mesh", typeof mcpFailExit === "number" && mcpFailExit !== 0, {
    mcpFailExit,
    err: mcpFailErr.slice(-200),
  });
  check("the refusal names the missing tool server", /MCP server/i.test(mcpFailErr), mcpFailErr.slice(-300));
  check("a tool-less codex NEVER advertised online", !sawMcpFailPeer);

  // (10b-2) CROSS-GENERATION LAUNCH. The app-server dies with the thread up but its tools never
  // reported ready, so the host's launch tail is waiting on a child that is already gone while the
  // crash rail brings up a replacement. Readiness is a fact about ONE child: a launch tail that
  // took the SUCCESSOR's `ready` for its own would finish the launch twice (two context ids, two
  // TUIs, two drives), and the same tail's failure branch would `die()` — killing the very child
  // that replaced it. Only the live incarnation may finish the job, and it must finish it FULLY:
  // when the crash happened before the mesh side was ever connected, the restart owns that too.
  const genLog = join(dir, "gen.log.jsonl");
  const genPeer = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "genpeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      COTAL_CODEX_TUI: "1", // force the TUI on: a duplicated launch tail shows up as a second one
      FAKE_CODEX_TUI_ATTACH: "1", // ...and make that TUI hold its socket, like the real one
      FAKE_CODEX_LOG: genLog,
      FAKE_CODEX_DIE_BEFORE_MCP: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let genErr = "";
  genPeer.stderr!.setEncoding("utf8");
  genPeer.stderr!.on("data", (d: string) => (genErr += d));
  const genEntries = (): LogEntry[] => readJsonLines<LogEntry>(genLog);
  let genOnline = false;
  const genWatch = (e: { type: string; presence: { card: { id: string; name: string } } }) => {
    if (e.presence.card.name === "genpeer" && e.type !== "offline") genOnline = true;
  };
  operator.on("presence", genWatch);
  // The peer reaches the mesh at all only if the RESTART completed the launch the dead
  // incarnation began — including the endpoint connect its crashed tail never reached.
  await waitFor("genpeer online after a crash during its own launch", () => (genOnline ? true : undefined), 45_000).catch(
    (e) => {
      throw new Error(`${(e as Error).message}\n--- genpeer stderr ---\n${genErr}\n--- exit=${genPeer.exitCode}`);
    },
  );
  const genId = await waitFor("genpeer in the roster", () =>
    operator.getRoster().find((p) => p.card.name === "genpeer")?.card.id,
  );
  await operator.unicast(genId, "gen-check");
  const genDriven = await waitFor(
    "the recovered peer drives a turn",
    () =>
      genEntries().find(
        (e) =>
          e.ev === "recv" &&
          e.method === "turn/start" &&
          ((e.params?.input as { text?: string }[] | undefined) ?? []).some((i) => (i.text ?? "").includes("gen-check")),
      ),
    25_000,
  );
  operator.off("presence", genWatch);
  check("a crash mid-launch is recovered by the restart, and the peer is fully online", genDriven !== undefined);
  // EXACTLY ONE, so a "wait for the count to reach 1" is unsound: it would pass the instant the
  // first `tui` lands, blessing the very bug this cell guards (one TUI per generation) whenever the
  // second `tui` is merely a few ms behind. An exact count must wait on the event that BOUNDS it.
  //
  // The bound is the SUPERSEDED tail standing down. In this scenario there are two launch tails —
  // the initial one whose child died before its tools were ready, and the restart that recovered
  // it — and only ONE of them may reach `startTui()`. The restart is the live tail (its `startTui`
  // precedes the drive we already waited on above, so it has been invoked). The initial tail is the
  // only other possible `tui` emitter, and it logs its stand-down on the host's stderr the moment it
  // returns without touching `startTui`. Once that line is present the emitter set is closed at one,
  // so counting after it is exact — and a mutant that let the superseded tail carry on into
  // `startTui` either never logs the stand-down (this wait times out, red here) or emits its extra
  // `tui` around the same time (the count below is 2, red here). Either way THIS cell is the failure.
  await waitFor(
    "the superseded launch tail stood down (no further TUI can be emitted)",
    () => (/superseded|initial launch did not finish/.test(genErr) ? true : undefined),
    25_000,
  );
  // The live restart's `startTui()` was invoked before the drive above, but its child writes the
  // `tui` line asynchronously; wait for that one to land so the count is a settled lower bound too.
  await waitFor("the recovered peer's TUI attached", () => (genEntries().some((e) => e.ev === "tui") ? true : undefined), 25_000);
  // Both launch tails have now reached a terminal state — the restart drove a turn (above) and the
  // initial tail logged its stand-down — so every `startTui()` this scenario will ever call has been
  // called. A settle lets any second child's `tui` write flush before the exact count: it closes the
  // "the extra TUI is 50ms behind the assertion" window that a bare "wait for 1, assert === 1" leaves
  // open, without which this exact-count cell could bless the one-TUI-per-generation bug it guards.
  await sleep(1500);
  check(
    "exactly one launch tail finished: one TUI, not one per generation",
    genEntries().filter((e) => e.ev === "tui").length === 1,
    genEntries().filter((e) => e.ev === "tui").length,
  );
  check(
    "the superseded tail stood down instead of tearing down its successor",
    /superseded/.test(genErr) && genPeer.exitCode === null,
    { exitCode: genPeer.exitCode, err: genErr.slice(-300) },
  );
  genPeer.kill("SIGTERM");
  await Promise.race([once(genPeer, "exit"), sleep(8_000)]);

  // (10b-3) SHUTDOWN DURING THE LAUNCH. A retirement can land while the launch tail is parked in
  // `awaitMcpReady`. That tail is not superseded by a newer generation — nothing replaced its
  // child, the child is being RETIRED — so a currentness test that only compares generations
  // leaves it authoritative: its failure branch turns a requested clean exit into a fatal one, and
  // its success branch would mark the peer ready and drive into a mesh already being torn down.
  //
  // The broker here is a DEAD port so the clean shutdown must wait out its bounded mesh-leave
  // grace, giving a misbehaving tail room to be seen. The DISCRIMINATOR is the stand-down line,
  // not the exit code: a tail that wrongly stays authoritative still races shutdown's own
  // `process.exit`, so it does not reliably get to report itself. The stand-down is logged
  // synchronously the moment the tail resumes, so its absence is proof the tail carried on.
  const deadServers = `nats://127.0.0.1:${await freePort()}`;
  const shutLaunchLog = join(dir, "shutlaunch.log.jsonl");
  const shutLaunch = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "shutlaunchpeer",
      COTAL_SERVERS: deadServers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: shutLaunchLog,
      FAKE_CODEX_MCP_SLOW: "20000", // park the launch tail in awaitMcpReady
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let shutLaunchErr = "";
  shutLaunch.stderr!.setEncoding("utf8");
  shutLaunch.stderr!.on("data", (d: string) => (shutLaunchErr += d));
  // Wait until the thread is up, which is when the tail enters the readiness wait.
  await waitFor("shutlaunch thread started", () =>
    !existsSync(shutLaunchLog)
      ? undefined
      : readJsonLines<LogEntry>(shutLaunchLog)
          .find((e) => e.ev === "recv" && e.method === "thread/start"),
    30_000,
  );
  await sleep(400);
  shutLaunch.kill("SIGTERM");
  const shutLaunchExit = await Promise.race([
    new Promise<number | null>((r) => shutLaunch.on("exit", (code) => r(code))),
    sleep(30_000).then(() => "timeout" as const),
  ]);
  check("a shutdown during the launch exits cleanly, not fatally", shutLaunchExit === 0, {
    shutLaunchExit,
    err: shutLaunchErr.slice(-300),
  });
  check(
    "the parked launch tail stood down for the shutdown instead of staying authoritative",
    /stood down/.test(shutLaunchErr) && !/fatal:/.test(shutLaunchErr),
    shutLaunchErr.slice(-300),
  );
  check(
    "a peer retired mid-launch never announced itself ready",
    !/^\[cotal-codex\] ready —/m.test(shutLaunchErr),
    shutLaunchErr.slice(-300),
  );

  // (10b-4) MESH READINESS. The initial app-server or its replacement can own startup. Neither
  // may announce ready, open a TUI, or leave a listening child when the broker is unreachable.
  for (const restart of [false, true]) {
    const label = restart ? "Codex replacement" : "initial Codex host";
    const meshFailLog = join(dir, restart ? "meshfail-restart.log.jsonl" : "meshfail.log.jsonl");
    const meshFail = spawn(TSX, [HOST_ENTRY], {
      env: {
        ...cleanEnv,
        COTAL_SPACE: space,
        COTAL_NAME: restart ? "meshfailrestart" : "meshfailpeer",
        COTAL_SERVERS: deadServers,
        COTAL_SUBSCRIBE: "team",
        COTAL_CODEX_BIN: BIN,
        COTAL_CODEX_HOME: dir,
        COTAL_CODEX_TUI: "1",
        FAKE_CODEX_LOG: meshFailLog,
        ...(restart ? { FAKE_CODEX_DIE_BEFORE_MCP: "1" } : {}),
      },
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let meshFailErr = "";
    meshFail.stderr!.setEncoding("utf8").on("data", (d: string) => (meshFailErr += d));
    let reaped = false;
    try {
      const [code] = await once(meshFail, "close", { signal: AbortSignal.timeout(30_000) });
      const entries = readJsonLines<LogEntry>(meshFailLog);
      const launches = entries.filter((entry) => entry.ev === "argv" && entry.argv?.[0] === "app-server").length;
      // What a wrong count came from: the journal the entries were read from, as the fake wrote it, and the host's own stderr.
      const journalExists = existsSync(meshFailLog);
      const explained = {
        launches, code, journal: { path: meshFailLog, exists: journalExists, bytes: journalExists ? statSync(meshFailLog).size : undefined, counted: entries.length,
          // `pid` and `code` too: a wrong launch count is a question about WHICH process did what,
          // and the mapped view answered neither. The journal now carries one `exit` line per
          // process, so an `argv` with no `exit` beside it is a child that did not exit on its own.
          entries: entries.map((entry) => ({ ev: entry.ev, argv0: entry.argv?.[0], method: entry.method, pid: entry.pid, code: entry.code })),
          tail: journalExists ? readFileSync(meshFailLog, "utf8").slice(-600) : undefined },
        stderrTail: meshFailErr.slice(-1500),
      };
      check(`${label} exercised the expected startup path`, launches === (restart ? 2 : 1) && (!restart || meshFailErr.includes("restarting it")), explained);
      check(`${label} fails with a handled mesh readiness diagnostic`, code === 1 && /^\[cotal-codex\] fatal: .*mesh did not become ready/m.test(meshFailErr) && meshFailErr.includes(deadServers), explained);
      check(`${label} never announces ready or opens a TUI`, !/^\[cotal-codex\] ready —/m.test(meshFailErr) && !entries.some((entry) => entry.ev === "tui"));
      reaped = await waitFor(`${label} process group to be reaped`, () => {
        try { process.kill(-meshFail.pid!, 0); }
        catch (e) { if ((e as NodeJS.ErrnoException).code === "ESRCH") return true; throw e; }
        return undefined;
      }, 3_000);
      check(`${label} leaves no app-server listening`, reaped);
    } finally {
      if (!reaped && meshFail.pid !== undefined) {
        try { process.kill(-meshFail.pid, "SIGKILL"); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      }
    }
  }

  // (10c) the app-server capability token is written FAIL-CLOSED. The agent's home sits under
  // agent-writable workspace, so a sibling (or this agent's own command) can pre-plant
  // `remote-token` as a symlink; a plain write follows it, clobbering the target AND depositing
  // the live bearer wherever the planter chose. prepareCodexHome already refuses a symlink at
  // every managed DIRECTORY component — the credential file needs the same treatment.
  const symName = "symlinkpeer";
  const symSlug = `${space}-${symName}`.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const symKey = createHash("sha256").update(`${space}\u0000${symName}`).digest("hex").slice(0, 12);
  const symHome = join(dir, ".cotal", "codex", `${symSlug}-${symKey}`);
  const symVictim = join(dir, "operator-secret.txt");
  writeFileSync(symVictim, "OPERATOR SECRET");
  mkdirSync(symHome, { recursive: true });
  symlinkSync(symVictim, join(symHome, "remote-token"));
  const symPeer = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: symName,
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: join(dir, "sym.log.jsonl"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let symErr = "";
  symPeer.stderr!.setEncoding("utf8");
  symPeer.stderr!.on("data", (d: string) => (symErr += d));
  // The launch HEALS rather than dying: the plant is unlinked (unlink does not follow) and the
  // token recreated with O_EXCL|O_NOFOLLOW, so a hostile plant cannot deny service either.
  await waitFor("symlink peer launched", () => (/ready — space/.test(symErr) ? true : undefined), 60_000);
  check(
    "the planted symlink target is never written through",
    readFileSync(symVictim, "utf8") === "OPERATOR SECRET",
    readFileSync(symVictim, "utf8").slice(0, 80),
  );
  check(
    "the token is a regular file, not the attacker's symlink",
    !lstatSync(join(symHome, "remote-token")).isSymbolicLink(),
  );
  check(
    "the healed token file is still owner-only (0600)",
    (statSync(join(symHome, "remote-token")).mode & 0o777) === 0o600,
    (statSync(join(symHome, "remote-token")).mode & 0o777).toString(8),
  );
  symPeer.kill("SIGTERM");
  await Promise.race([once(symPeer, "exit"), sleep(8_000)]);

  // (10d) an MCP sign-in token another lifecycle left in the seat home that cannot be removed
  // refuses the launch: Codex runs with the file store, so it would load that token. A folder in
  // the token file's place stands for a file the host cannot remove.
  const tokName = "tokenpeer";
  const tokSlug = `${space}-${tokName}`.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const tokKey = createHash("sha256").update(`${space}\u0000${tokName}`).digest("hex").slice(0, 12);
  const tokHome = join(dir, ".cotal", "codex", `${tokSlug}-${tokKey}`);
  mkdirSync(join(tokHome, ".credentials.json"), { recursive: true });
  writeFileSync(join(tokHome, ".credentials.json", "entry"), "foreign");
  const tokLog = join(dir, "token.log.jsonl");
  const tokPeer = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: tokName,
      COTAL_LIFECYCLE_UID: "t".repeat(30),
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: tokLog,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let tokErr = "";
  tokPeer.stderr!.setEncoding("utf8");
  tokPeer.stderr!.on("data", (d: string) => (tokErr += d));
  const [tokCode] = (await Promise.race([once(tokPeer, "exit"), sleep(30_000).then(() => ["timeout"])])) as [number | null | "timeout"];
  check("an unremovable foreign MCP token refuses the launch with the file named",
    tokCode === 1 && tokErr.includes(`cannot remove ${join(tokHome, ".credentials.json")} left by another seat; refusing to start Codex`), [tokCode, tokErr.slice(-400)]);
  check("no Codex process started for it", readJsonLines<LogEntry>(tokLog).every((e) => e.ev !== "argv"), readJsonLines<LogEntry>(tokLog).length);
  if (tokCode === "timeout") tokPeer.kill("SIGKILL");

  // (10) auth honesty: a codex reporting NO credentials (and no OPENAI_API_KEY) must refuse to
  // join the mesh at startup — never advertise online and fail only at the first model turn.
  const noauthLog = join(dir, "noauth.log.jsonl");
  const noauthEnv: NodeJS.ProcessEnv = { ...cleanEnv };
  delete noauthEnv.OPENAI_API_KEY;
  const noauth = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...noauthEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "noauthpeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: noauthLog,
      FAKE_CODEX_NOAUTH: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let noauthErr = "";
  noauth.stderr!.setEncoding("utf8");
  noauth.stderr!.on("data", (d: string) => (noauthErr += d));
  let noauthEverOnline = false;
  const onNoauthPresence = (e: { type: string; presence: { card: { name: string } } }): void => {
    if (e.presence.card.name === "noauthpeer" && e.type !== "offline") noauthEverOnline = true;
  };
  operator.on("presence", onNoauthPresence);
  const noauthExit = await Promise.race([
    new Promise<number | null>((r) => noauth.on("exit", (code) => r(code))),
    sleep(20_000).then(() => "timeout" as const),
  ]);
  await sleep(500); // let any (erroneous) presence propagate
  operator.off("presence", onNoauthPresence);
  check(
    "unauthenticated codex refuses to join the mesh (fatal at startup)",
    typeof noauthExit === "number" && noauthExit !== 0 && /no credentials/.test(noauthErr),
    { noauthExit, err: noauthErr.slice(-200) },
  );
  check("unauthenticated codex NEVER advertised online (auth validated before presence)", !noauthEverOnline);
  // Detached, the LAST line is the whole diagnosis: the manager reports a failed launch as
  // "<name> exited on launch - last output: <last line>" and then reaps the agent, so `cotal
  // attach` is already gone. Ending on a stack frame hands the operator `at …/host.js:1234` for
  // what is really "run codex login".
  const noauthLast = noauthErr.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  check("the fatal's LAST line is the actionable cause, not a stack frame", /no credentials/.test(noauthLast), noauthLast);
  // A refused launch must not strand its app-server. Unlike the old stdio child, a LISTENING
  // app-server is not tied to the host's lifetime — nothing closes when the host's pipes do — so
  // a fatal that skipped the explicit teardown would orphan a codex holding a port and the
  // agent's isolated home, once per failed launch.
  const orphanPid = (
    !existsSync(noauthLog)
      ? []
      : readFileSync(noauthLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { ev: string; pid?: number })
  ).find((e) => e.ev === "argv")?.pid;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 50 && orphanPid && alive(orphanPid); i++) await sleep(100);
  check(
    "a refused launch takes its app-server down with it (no orphaned codex)",
    orphanPid !== undefined && !alive(orphanPid),
    { orphanPid },
  );
  // ...and it must not have RESTARTED one on the way out. A deliberate teardown SIGTERMs the
  // child, and if that death reaches the crash-recovery rail it spawns a replacement while the
  // host is exiting — a listening codex left behind a dead host, invisible to a check that only
  // watches the first pid.
  const noauthBoots = (
    !existsSync(noauthLog)
      ? []
      : readFileSync(noauthLog, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { ev: string; pid?: number })
  ).filter((e) => e.ev === "argv");
  check(
    "a refused launch boots exactly ONE app-server (teardown never enters the restart rail)",
    noauthBoots.length === 1,
    noauthBoots.length,
  );
  check(
    "no app-server this refused launch started is still alive",
    noauthBoots.every((e) => e.pid === undefined || !alive(e.pid)),
    noauthBoots.map((e) => e.pid),
  );

  // (10b) Codex's app-server does not read OPENAI_API_KEY from the environment: a seat with the
  // variable set and no saved login sends no key, so every turn fails 401. The variable must not
  // pass the auth check.
  const envKeyLog = join(dir, "envkey.log.jsonl");
  const envKey = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...noauthEnv,
      OPENAI_API_KEY: "sk-test-env-only",
      COTAL_SPACE: space,
      COTAL_NAME: "envkeypeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: envKeyLog,
      FAKE_CODEX_NOAUTH: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let envKeyErr = "";
  envKey.stderr!.setEncoding("utf8");
  envKey.stderr!.on("data", (d: string) => (envKeyErr += d));
  let envKeyEverOnline = false;
  const onEnvKeyPresence = (e: { type: string; presence: { card: { name: string } } }): void => {
    if (e.presence.card.name === "envkeypeer" && e.type !== "offline") envKeyEverOnline = true;
  };
  operator.on("presence", onEnvKeyPresence);
  const envKeyExit = await Promise.race([
    new Promise<number | null>((r) => envKey.on("exit", (code) => r(code))),
    sleep(20_000).then(() => "timeout" as const),
  ]);
  await sleep(500);
  operator.off("presence", onEnvKeyPresence);
  if (envKeyExit === "timeout") envKey.kill("SIGTERM");
  check(
    "OPENAI_API_KEY in the environment is not a Codex login (fatal at startup)",
    typeof envKeyExit === "number" && envKeyExit !== 0 && /no credentials/.test(envKeyErr),
    { envKeyExit, err: envKeyErr.slice(-200) },
  );
  check("a seat with only OPENAI_API_KEY NEVER advertised online", !envKeyEverOnline);

  // (12) the Codex TUI. `cotal spawn --agent codex` must land the operator in Codex proper,
  // attached to the SAME thread the mesh drives — not a private session of its own, which would
  // be mute on the mesh. Proven on the wire: the host launches `codex resume --remote <url>` with
  // the thread id it started, and hands the capability token by ENV NAME rather than on argv
  // (argv is world-readable in the process table). Then the operator closes the UI, and the agent
  // must leave the mesh cleanly rather than linger headless with nobody watching.
  const tuiLog = join(dir, "tui.log.jsonl");
  let tuiOnline = false;
  let tuiDeparted = false;
  const onTuiPresence = (e: { type: string; presence: { card: { name: string } } }): void => {
    if (e.presence.card.name !== "tuipeer") return;
    if (e.type === "offline") tuiDeparted = true;
    else tuiOnline = true;
  };
  operator.on("presence", onTuiPresence);
  const tuiHost = (tuiHostRef = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_MANAGER_INSTANCE: "t".repeat(30),
      COTAL_NAME: "tuipeer",
      COTAL_ID: "tuipeer",
      COTAL_LIFECYCLE_UID: "u".repeat(30),
      COTAL_HOME: join(dir, "tui-cotal-home"),
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: tuiLog,
      COTAL_CODEX_TUI: "1", // force the TUI path: this smoke has no tty to detect
      FAKE_CODEX_TUI_EXIT: "1", // ...and the "operator quit the UI" path
    },
    stdio: ["ignore", "ignore", "inherit"],
  }));
  const tuiEntries = (): LogEntry[] => readJsonLines<LogEntry>(tuiLog);
  const tuiLaunch = await waitFor("codex TUI launch", () => tuiEntries().find((e) => e.ev === "tui"), 30_000);
  const tuiArgv = (tuiLaunch.argv ?? []) as string[];
  const startedThread = tuiEntries().find((e) => e.ev === "recv" && e.method === "thread/start");
  check("the host launches the real Codex TUI (codex resume --remote)", tuiArgv[0] === "resume" && tuiArgv.includes("--remote"), tuiArgv);
  check(
    "the TUI is pointed at the app-server the host drives",
    /^ws:\/\/127\.0\.0\.1:\d+$/.test(tuiArgv[tuiArgv.indexOf("--remote") + 1] ?? ""),
    tuiArgv,
  );
  check(
    "the TUI resumes the host's OWN thread (not a private one)",
    startedThread !== undefined && tuiArgv[tuiArgv.length - 1] === "t_fake",
    tuiArgv,
  );
  check(
    "the capability token reaches the TUI by env name, never on argv",
    typeof (tuiLaunch as { tokenFromEnv?: string | null }).tokenFromEnv === "string" &&
      !tuiArgv.some((a) => a === (tuiLaunch as { tokenFromEnv?: string }).tokenFromEnv),
    tuiArgv,
  );
  check("the TUI never sits on the interactive update gate", tuiArgv.includes("check_for_update_on_startup=false"), tuiArgv);
  check(
    "the TUI receives non-secret seat attribution and leaks no private COTAL_* vars (#7594)",
    (tuiLaunch.cotalLeak ?? []).length === 0 &&
      tuiLaunch.seatAttribution?.COTAL_SPACE === space &&
      tuiLaunch.seatAttribution?.COTAL_MANAGER_INSTANCE === "t".repeat(30) &&
      tuiLaunch.seatAttribution?.COTAL_NAME === "tuipeer" &&
      tuiLaunch.seatAttribution?.COTAL_ID === "tuipeer" &&
      tuiLaunch.seatAttribution?.COTAL_LIFECYCLE_UID === "u".repeat(30) &&
      tuiLaunch.seatAttribution?.COTAL_ACCEPTED_TOKEN === undefined &&
      tuiLaunch.seatAttribution?.COTAL_HOME === join(dir, "tui-cotal-home"),
    tuiLaunch,
  );
  const tuiExit = await Promise.race([
    new Promise<number | null>((r) => tuiHost.on("exit", (code) => r(code))),
    sleep(20_000).then(() => "timeout" as const),
  ]);
  await sleep(500);
  operator.off("presence", onTuiPresence);
  check("closing the Codex TUI exits the host cleanly", tuiExit === 0, { tuiExit });
  check("closing the Codex TUI leaves the mesh (departure published)", tuiOnline && tuiDeparted, { tuiOnline, tuiDeparted });

  // (12b) ...but a UI that CRASHED is not someone quitting. By then the terminal is Codex's and
  // the host's log has moved into the agent's home, so reporting a crash as a clean retirement
  // returns the operator to a shell prompt with exit 0 and nowhere to look — they conclude they
  // must have hit the wrong key. The session still ends (the terminal is gone either way), but it
  // says so on the terminal, names the log, and carries the failure out in the exit code.
  const crashLog = join(dir, "tuicrash.log.jsonl");
  const crashHost = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "tuicrashpeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      FAKE_CODEX_LOG: crashLog,
      COTAL_CODEX_TUI: "1",
      FAKE_CODEX_TUI_CRASH: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let crashErr = "";
  crashHost.stderr!.setEncoding("utf8");
  crashHost.stderr!.on("data", (d: string) => (crashErr += d));
  const crashExit = await Promise.race([
    new Promise<number | null>((r) => crashHost.on("exit", (code) => r(code))),
    sleep(30_000).then(() => "timeout" as const),
  ]);
  check("a CRASHED TUI exits nonzero, not as a clean retirement", crashExit === 1, { crashExit, err: crashErr.slice(-300) });
  check(
    "the operator is told on the TERMINAL that the UI died, and where the log went",
    /TUI exited unexpectedly/.test(crashErr) && /host\.log/.test(crashErr),
    crashErr.slice(-400),
  );
  check(
    "the log path is announced BEFORE the handoff, while stderr is still the terminal",
    /host log continues in .*host\.log/.test(crashErr),
    crashErr.slice(0, 400),
  );

  // (11) cooperative shutdown must complete the CLEAN MESH LEAVE before the process exits.
  // shutdown() kills the child ITSELF, so the child's `closed` event fires while that promise is
  // still running — and the closed handler must not race it to process.exit. Pinned rather than
  // raced: this peer's fake dies the instant it is interrupted, so `closed` lands while
  // shutdown() is still inside interrupt()/stop(), strictly BEFORE it publishes offline. A
  // closed-handler exit would therefore always win, and the endpoint would never depart.
  const shutLog = join(dir, "shut.log.jsonl");
  let shutOnline = false;
  let offlineWhileAlive = false;
  let shutHost: ReturnType<typeof spawn> | undefined;
  const onBye = (e: { type: string; presence: { card: { name: string } } }): void => {
    if (e.presence.card.name !== "shutpeer") return;
    if (e.type !== "offline") {
      shutOnline = true;
      return;
    }
    // The real assertion: the departure was published while the process was STILL ALIVE. A
    // closed-handler exit that beat the offline publish cannot produce this, and neither can a
    // presence TTL expiring after the process is long gone.
    offlineWhileAlive = shutHost?.exitCode === null && shutHost?.signalCode === null;
  };
  operator.on("presence", onBye);
  shutHost = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "shutpeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      COTAL_CODEX_PROMPT: "SLOW shutdown-window", // a turn is live the moment it is ready
      FAKE_CODEX_LOG: shutLog,
      FAKE_CODEX_DIE_ON_INTERRUPT: "1",
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const shutEntries = (): LogEntry[] => readJsonLines<LogEntry>(shutLog);
  // JOIN BARRIER, not optional: if the operator never saw this peer online, core treats its
  // departure as a first-seen-offline stale snapshot and records it QUIETLY, emitting no offline
  // presence event — so the assertion below would fail on a healthy leave. Wait for the join.
  await waitFor("shutdown: peer seen online by the operator", () => (shutOnline ? true : undefined));
  await waitFor("shutdown: a turn is live", () =>
    shutEntries().find((e) => e.ev === "recv" && e.method === "turn/start"),
  );
  shutHost.kill("SIGTERM");
  const shutdownExit = await Promise.race([
    new Promise<number | null>((r) => shutHost!.on("exit", (code) => r(code))),
    sleep(15_000).then(() => "timeout" as const),
  ]);
  await sleep(700); // let the departure propagate to the operator
  operator.off("presence", onBye);
  check("shutdown: the child really did die first (ordering pinned)", !!shutEntries().find((e) => e.ev === "died"));
  check("cooperative shutdown exits cleanly (0)", shutdownExit === 0, shutdownExit);
  check(
    "cooperative shutdown leaves the mesh while STILL ALIVE (child death never short-circuits it)",
    offlineWhileAlive,
  );

  // (11b) ...but the clean leave is BOUNDED. Interrupting the live turn ends it, and that
  // boundary would re-drive the un-acked batch into a child being stopped; with an unreachable
  // broker the departure never completes either. A peer that never exits just waits for the
  // manager to SIGKILL it. So: shut down a peer whose broker is already gone and require a
  // prompt exit anyway.
  const hangLog = join(dir, "hang.log.jsonl");
  const hangHost = spawn(TSX, [HOST_ENTRY], {
    env: {
      ...cleanEnv,
      COTAL_SPACE: space,
      COTAL_NAME: "hangpeer",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_CODEX_BIN: BIN,
      COTAL_CODEX_HOME: dir,
      COTAL_CODEX_PROMPT: "SLOW hang-window",
      FAKE_CODEX_LOG: hangLog,
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  await waitFor("bounded shutdown: a turn is live", () =>
    existsSync(hangLog) && readFileSync(hangLog, "utf8").includes('"turn/start"') ? true : undefined,
  );
  nats.kill("SIGKILL"); // the broker is gone before the shutdown starts
  await sleep(300);
  const hangStart = Date.now();
  hangHost.kill("SIGTERM");
  const hangExit = await Promise.race([
    new Promise<number | null>((r) => hangHost.on("exit", (code) => r(code))),
    sleep(20_000).then(() => "timeout" as const),
  ]);
  check(
    "shutdown with the broker gone still exits promptly (bounded, no wait-for-SIGKILL)",
    hangExit === 0 && Date.now() - hangStart < 15_000,
    { hangExit, ms: Date.now() - hangStart },
  );

  console.log(`\nCODEX HOST SMOKE PASSED ✅  (${pass} checks)`);
} finally {
  host?.kill("SIGTERM");
  tuiHostRef?.kill("SIGTERM");
  // Case (11b) kills the broker on purpose, so bound the operator's own drain — teardown must
  // never be the thing that hangs the smoke.
  await Promise.race([operator.stop().catch(() => {}), sleep(3_000)]);
  nats.kill("SIGKILL");
  await sleep(200);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
process.exit(0);
