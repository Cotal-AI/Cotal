/**
 * THE CONNECTION STATUS TOOL REPORTS THIS SESSION'S LIVE STATE, RATHER THAN ASSUMING IT.
 *
 * A silent inbox has two meanings: nothing arrived, or this session is not connected. The tool must
 * keep those apart using MeshAgent's own state. This suite reaches it through a real MCP server and
 * client, not by calling the tool helper directly, so it grades the registered route as an agent
 * invokes it. The broker address is inert: MeshAgent is constructed but never started.
 *
 * MUTATION LEDGER, predicted before the run. Six mutations, because the state a caller acts on is
 * derived from three facts and one mutation on the derivation would be killed by whichever cell ran
 * first, leaving every other state ungraded.
 *
 * M1 replaces MeshAgent's `connected` getter with the constant false.
 *   IN  "the real MCP route reports the MeshAgent's live connected=true state"
 *   ALSO "bound with the transport down reports degraded, not connected and not disconnected",
 *       which asserts the REPORTED `connected` is true. Predicted, not a surprise.
 *   OUT every cell that asserts only on `state`: `connectionState` reads the private field rather
 *       than this getter, so the derived state is unmoved by M1. Ready, connecting, disconnected and
 *       both stopped cells stay green.
 *
 * M2 deletes the `_stopping` branch from `connectionState`.
 *   IN  "a deliberately stopped session reports stopped rather than disconnected"
 *   ALSO "a stopped session reports its retained failure as a post-mortem, not as a current issue",
 *       because the issue key is chosen from the state. Predicted, not a surprise.
 *   OUT ready, degraded, connecting and disconnected: none of them stages `_stopping`.
 *
 * M3 collapses `degraded` into `ready`.
 *   IN  "bound with the transport down reports degraded, not connected and not disconnected"
 *   OUT ready is already ready; connecting and disconnected stage `_connected` false and never
 *       reach the mutated branch; stopped returns before it.
 *
 * M4 collapses `connecting` into `disconnected`.
 *   IN  "a live transport whose bind has not finished reports connecting"
 *   OUT disconnected expects that value anyway; ready and degraded return before this line;
 *       stopped returns first.
 *
 * M5 drops the stopped scoping on the reported issue in tool-specs.
 *   IN  "a stopped session reports its retained failure as a post-mortem, not as a current issue"
 *   OUT the disconnected cell, which expects `connectionIssue` and gets it under the mutant too;
 *       every cell that stages no issue at all.
 *
 * M6 replaces the `transportConnected` getter with the constant true.
 *   IN  "bound with the transport down reports degraded, not connected and not disconnected"
 *   OUT the derived state is computed from the private field, so `state` is unaffected everywhere.
 *       Only cells asserting the REPORTED fact move. This is deliberate: it proves the raw facts
 *       come from live getters rather than being back-derived from the state, which would make them
 *       useless to a caller wanting to check our reading.
 *
 * M7 replaces the reported `stopping` fact with the constant false.
 *   IN  "the reported facts distinguish stopped from disconnected, which agree on both other facts"
 *   OUT every cell asserting only on `state`: the derivation reads the private field, so the state
 *       itself is unmoved. Only the reported fact breaks, which is the point.
 *
 * M8 keys the stall clock on ANY automatic commit rather than on the queue's head (#1526) — the
 * pre-fix behaviour, restored as a mutation.
 *   IN  "committing fresh arrivals over an undelivered head is NOT progress, so the session still
 *       refuses ready", and the fact cell beside it.
 *   OUT the wedged cell before the fresh commit, which has no commit to be misread; every state cell
 *       above, none of which stages an automatic queue at all.
 *
 * WHAT THIS SUITE DOES NOT CLAIM. Every state is staged by writing MeshAgent's private fields, so
 * these cells prove the tool REPORTS each state distinctly. They do not prove the endpoint reaches
 * each combination. That is proved separately: the transport-liveness broker companion drives real
 * disconnect and reconnect edges against a real broker, and the `connecting` window exists by
 * construction, since the endpoint emits transport=true when connect() returns while the Cotal bind
 * below is still in progress. Reachability is argued there and deliberately not claimed here.
 *
 * Named gap: no broker connection is opened, so this suite does not prove CotalEndpoint emits the
 * connection event. Existing endpoint suites own that source. It proves this tool reports the state
 * MeshAgent holds and that a real MCP call reaches it.
 *
 * Harness correction before the graded rerun: the first mutation attempt used the green success
 * summary as `completionMarker`. That correctly went absent on red and made the proof inconclusive.
 * The suite now prints a separate completion line after all cells on both outcomes; the marker names
 * that line rather than a success condition.
 *
 * Run: pnpm smoke:connection-status
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Part } from "@cotal-ai/core";
import { memorySubjectFrontier } from "@cotal-ai/smoke-kit";
import { MeshAgent, AUTOMATIC_QUEUE_STALL_MS, type InboxItem } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { registerCotalTools } from "../src/tools.js";
import { DOCS_VERSION } from "../src/docs.js";
import { parseAguiFrame, runFinished, runStarted, textMessageContent, textMessageEnd, textMessageStart, type AguiEvent } from "../src/agui.js";
import { AguiEmitter, AguiEmitterHalted } from "../src/agui-emitter.js";
import { AguiEmitterHolder } from "../src/agui-holder.js";
import { JsonlFileSource } from "../src/durable-source.js";
import { EventWal } from "../src/event-wal.js";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown): void => {
  if (cond) { pass++; console.log(`  \u2713 ${name}`); }
  else { fail++; console.log(`  \u2717 FAIL: ${name}`, extra ?? ""); }
};

const config: AgentConfig = {
  space: "connection-status",
  name: "status-agent",
  servers: "nats://127.0.0.1:1",
  kind: "agent",
  tls: false,
  subscribe: [],
  allowSubscribe: [],
  allowPublish: [],
};
const agent = new MeshAgent(config);
// Both liveness facts, deliberately. Staging only `_connected` leaves `_transportConnected` false,
// which is the DEGRADED state, so a setup that sets one and calls the session healthy is staging the
// very combination this tool exists to tell apart.
type Stage = { _connected: boolean; _transportConnected: boolean; _stopping: boolean; lastConnectionError?: string };
const stage = agent as unknown as Stage;
stage._connected = true;
stage._transportConnected = true;

const acked: string[] = [];
const oldestAutomaticReceivedAt = Date.now() - 2_000;
const item = (id: string): InboxItem => ({
  id,
  recvKey: id,
  ts: Date.now(),
  fromId: `peer-${id}`,
  fromName: `peer-${id}`,
  kind: "dm",
  mentionsMe: false,
  historical: false,
  text: `message ${id}`,
});
((agent as unknown as { inboxState: unknown }).inboxState as unknown as { inbox: Array<{ item: InboxItem; ack: () => void; pullOnly: boolean; receivedAt: number }> }).inbox = [
  { item: item("one"), ack: () => acked.push("one"), pullOnly: false, receivedAt: oldestAutomaticReceivedAt },
  { item: item("two"), ack: () => acked.push("two"), pullOnly: true, receivedAt: Date.now() - 1_000 },
];

const server = new McpServer({ name: "connection-status-smoke", version: "0.0.0" });
let emptyReceiptCalls = 0;
registerCotalTools(server, agent, config, "smoke", undefined, () => { emptyReceiptCalls++; return "owned hook delivery receipt"; });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: "connection-status-client", version: "0.0.0" });
await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

const listed = await client.listTools();
const statusDecl = listed.tools.find((tool) => tool.name === "cotal_connection_status");
check(
  "the status tool is published with a CLOSED empty input schema",
  !!statusDecl && Object.keys(statusDecl.inputSchema?.properties ?? {}).length === 0 &&
    (statusDecl.inputSchema as { additionalProperties?: unknown } | undefined)?.additionalProperties === false,
  statusDecl?.inputSchema,
);

let refused = "";
try {
  const result = await client.callTool({ name: "cotal_connection_status", arguments: { owner: "attacker" } });
  if (result.isError) refused = (result.content as { text?: string }[])[0]?.text ?? "";
} catch (error) {
  refused = String(error);
}
check(
  "unknown input is refused before the status route executes",
  refused.endsWith(': Unrecognized key: "owner"'),
  refused,
);

const text = async (name: string): Promise<string> => {
  const result = await client.callTool({ name, arguments: {} }) as { content: Array<{ type: string; text?: string }> };
  const first = result.content[0];
  if (!first || first.type !== "text") throw new Error(`${name} returned no text`);
  return first.text!;
};
const status = async (): Promise<Record<string, unknown>> => JSON.parse(await text("cotal_connection_status"));

const initial = await status();
check("the real MCP route reports the MeshAgent's live connected=true state", initial.connected === true, initial);
check("the status route reports the connector version this session runs", initial.connectorVersion === DOCS_VERSION, initial);
check("the first status has no synthesized lastDrainedAt", !("lastDrainedAt" in initial), initial);
check("the status route reports the live buffered count before the drain", initial.bufferedCount === 2, initial);
check("the status route counts only automatic deliveries before the drain", initial.automaticCount === 1, initial);
check(
  "the status route reports the oldest automatic local receive time",
  initial.oldestAutomaticAt === new Date(oldestAutomaticReceivedAt).toISOString(),
  initial,
);

const beforeDrain = Date.now();
await text("cotal_inbox");
const afterDrain = Date.now();
check(
  "a real inbox call clears the two buffered deliveries",
  agent.inboxCount() === 0 && acked.join(",") === "one,two",
  { buffered: agent.inboxCount(), acked },
);

const drained = await status();
const drainedAt = typeof drained.lastDrainedAt === "string" ? Date.parse(drained.lastDrainedAt) : Number.NaN;
check(
  "lastDrainedAt is measured by that successful non-empty inbox drain",
  Number.isFinite(drainedAt) && drainedAt >= beforeDrain && drainedAt <= afterDrain,
  { drainedAt: drained.lastDrainedAt, beforeDrain, afterDrain },
);
check("the status route reports the live buffered count after the drain", drained.bufferedCount === 0, drained);
check(
  "the status route clears automatic queue depth and oldest time after the drain",
  drained.automaticCount === 0 && !("oldestAutomaticAt" in drained),
  drained,
);

{
  // The connector's own holder: two starts fail, the second with a plain string, and the third one's pump waits.
  const refusals = ["the subject tip moved " + "x".repeat(2_000), "the subject tip moved again"];
  let pumping = false, finishPump = (): void => {};
  const pumped = new Promise<void>((resolve) => { finishPump = resolve; });
  const channel = new AguiEmitterHolder<unknown>(async () => {
    const refusal = refusals[0];
    if (refusal !== undefined) throw refusals.length === 2 ? new Error(refusal) : refusal;
    return { stopped: false, waitingTerminals: 0, openRunId: undefined, pump: () => { pumping = true; return pumped; }, seedLastTurn() {} } as unknown as AguiEmitter<unknown>;
  }, { onError: () => {}, sourceEnd: async () => "0", retryMs: 50 });
  agent.eventHolder = channel;
  const before = await status();
  check("a session whose event channel has not failed reports no event channel issue", !("eventChannelIssue" in before), before);
  const from = Date.now();
  channel.adopt("/transcript");
  await channel.settled();
  const seenBy = Date.now();
  const down = await status();
  const issue = down.eventChannelIssue as { since?: string; reason?: string } | undefined;
  const since = Date.parse(issue?.since ?? "");
  check("a failed event publisher is reported with the time of the failure and a reason marked as cut at 300 characters while the mesh stays ready",
    down.state === "ready" && since >= from && since <= seenBy && issue?.reason === `${refusals[0]!.slice(0, 300)}…`, down);
  refusals.shift();
  const until = async (done: () => boolean) => { for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setTimeout(r, 10)); };
  await until(() => channel.outage?.reason === refusals[0]);
  const still = (await status()).eventChannelIssue as { since?: string; reason?: string } | undefined;
  check("a failed restore keeps the start and reports the latest reason", still?.since === issue?.since && still?.reason === refusals[0], still);
  refusals.shift();
  await until(() => pumping);
  const recovering = (await status()).eventChannelIssue as { since?: string; reason?: string } | undefined;
  check("while the restart is still catching up, the issue stays with its first time", pumping && recovering?.since === issue?.since && recovering?.reason === "the subject tip moved again", recovering);
  finishPump();
  await until(() => channel.outage === undefined);
  const restored = await status();
  check("a restored event channel is no longer reported", channel.running && !("eventChannelIssue" in restored), restored);
  await channel.close();
}

async function checkRecordOutage(): Promise<void> {
  type Record = "start" | "first" | "second" | "ignored";
  const root = mkdtempSync(join(tmpdir(), "event-record-outage-"));
  const path = join(root, "transcript.jsonl");
  const walPath = join(root, "wal.json");
  const privateText = "synthetic private conversation text";
  const source = new JsonlFileSource<Record>(path);
  writeFileSync(path, "");
  const delays: number[] = [];
  const errors: string[] = [];
  const published: AguiEvent[] = [];
  let seq = 0;
  const endpoint = {
    principal: { owner: "local", actor: "status" }, actorIsEphemeral: false, maxPayload: 16_384,
    assertExpectationSemantics: async () => {},
    encodedSize: (value: unknown) => Buffer.byteLength(JSON.stringify(value)),
    multicastExpecting: async ({ parts }: { parts: Part[] }) => {
      published.push(...parts.flatMap((part) => parseAguiFrame(part).events));
      return { ack: { seq: ++seq, duplicate: false } };
    },
  };
  const threadId = "record-outage";
  const walOptions = { space: "connection-status", threadId, principal: "local.status", subjectMayExist: false };
  const subjectFrontier = memorySubjectFrontier();
  let starts = 0;
  let failAt: Record | undefined = "first";
  let failWithStart = false;
  const holder = new AguiEmitterHolder<Record>(async () => {
    // The failed batch is rebuilt with a new run ID on each attempt, as in Claude Code.
    const runId = `run-${++starts}`;
    const messageId = `${privateText}-${runId}`;
    const run = { threadId, runId, timestamp: 1 };
    const message = { messageId, timestamp: 1 };
    const map = (row: Record) => {
      if (row === "ignored") return null;
      const content = textMessageContent({ ...message, delta: row });
      const events = row === "start" ? [runStarted(run), textMessageStart(message)]
        : row === failAt ? [failWithStart ? runStarted(run) : runFinished(run)]
        : row === "second" ? [content, textMessageEnd(message), runFinished(run)] : [content];
      return { runId, events };
    };
    const wal = await EventWal.open(walPath, walOptions);
    return AguiEmitter.start({ endpoint, source, wal, subjectFrontier, map });
  }, {
    sourceEnd: () => source.end(),
    retryMs: 80_000,
    onError: (error, delay) => { errors.push(error.message); delays.push(delay ?? -1); },
  });
  const append = (...records: Record[]) => appendFileSync(path, records.map((row) => JSON.stringify(row) + "\n").join(""));
  const retry = async () => {
    mock.timers.tick(delays.at(-1) ?? 0);
    await holder.settled();
  };
  const issueOf = (state: Awaited<ReturnType<typeof status>>) => state.eventChannelIssue as { since: string; reason: string } | undefined;
  agent.eventHolder = holder;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    holder.flush(path);
    await holder.settled();
    const before = (await EventWal.open(walPath, walOptions)).frontier.sourceCursor;
    append("start", "first");
    const failedAfter = Date.now();
    holder.flush(path);
    await holder.settled();
    const failedBy = Date.now();
    const down = await status();
    const issue = issueOf(down);
    const since = Date.parse(issue?.since ?? "");
    check("a refused event record is visible while the mesh stays ready",
      down.state === "ready" && since >= failedAfter && since <= failedBy && !!issue?.reason, down);
    check("the event issue describes the refusal without copying message text from its diagnostic",
      errors[0]?.includes(privateText) && !!issue?.reason && !JSON.stringify(down).includes(privateText), { issue, errors });

    await retry();
    // The failing record is the last event unit, so this ignored line advances that unit's commit cursor.
    append("ignored");
    await retry();
    await retry();
    check("retries of the same record grow to the five-minute ceiling, even with new transcript lines",
      delays.join(",") === "80000,160000,300000,300000", { delays, errors });
    const unchanged = await EventWal.open(walPath, walOptions);
    check("the refused batch publishes nothing and leaves the durable cursor in place",
      published.length === 0 && unchanged.pending === null && unchanged.frontier.sourceCursor === before && before !== undefined);

    failWithStart = true;
    await retry();
    const changed = issueOf(await status());
    check("a different cause at the same record restarts the plain wait and updates the reason",
      delays.at(-1) === 80_000 && changed?.since === issue?.since && changed?.reason !== issue?.reason, { delays, issue, changed });
    await retry();
    append("second");
    failAt = "second";
    await retry();
    check("the same cause at a different record restarts the plain wait before any cursor can commit",
      delays.slice(-2).join(",") === "160000,80000" && issueOf(await status())?.since === issue?.since, { delays });

    failAt = undefined;
    await retry();
    const restored = await status();
    check("replaying the retained records successfully clears the issue",
      restored.state === "ready" && !("eventChannelIssue" in restored) &&
      published.flatMap((event) => event.type === "TEXT_MESSAGE_CONTENT" ? [event.delta] : []).join(",") === "first,second" &&
      published.at(-1)?.type === "RUN_FINISHED", { restored, published });
  } finally {
    await holder.close();
    mock.timers.reset();
    rmSync(root, { recursive: true, force: true });
  }
}

await checkRecordOutage();

{
  const privateText = "synthetic private event field name";
  const holder = new AguiEmitterHolder<never>(async () => {
    throw new AguiEmitterHalted("egress-extra-property", `unknown event field: ${privateText}`);
  }, { sourceEnd: async () => "0", onError: () => {} });
  agent.eventHolder = holder;
  try {
    holder.adopt("/transcript");
    await holder.settled();
    const snapshot = await status();
    const issue = snapshot.eventChannelIssue as { reason: string } | undefined;
    check("a frozen event frame refusal describes the egress problem without including the field name",
      snapshot.state === "ready" && !!issue?.reason.includes("unexpected field") && !JSON.stringify(snapshot).includes(privateText), snapshot);
  } finally {
    await holder.close();
  }
}

check("a bound session with a live transport reports ready", (await status()).state === "ready", await status());
check("a ready empty inbox can explain the prior hook handoff", (await text("cotal_inbox")) === "owned hook delivery receipt" && emptyReceiptCalls === 1);

// DEGRADED: bound, transport down. The single boolean this tool used to report was FALSE here, on
// the one row that actually needs attention, because it was derived from `connected` alone.
stage._transportConnected = false;
const degraded = await status();
const degradedEmpty = await text("cotal_inbox");
check("a degraded empty inbox warns before any hook receipt", degradedEmpty.includes("Mesh connection is not ready (degraded)") && !degradedEmpty.includes("owned hook delivery receipt") && emptyReceiptCalls === 1, degradedEmpty);
check(
  "bound with the transport down reports degraded, not connected and not disconnected",
  degraded.state === "degraded" && degraded.connected === true && degraded.transportConnected === false,
  degraded,
);

// CONNECTING: the transport is live before the Cotal bind finishes. The endpoint creates this
// window deliberately, emitting transport=true when connect() returns while the bind is still in
// progress, so this is a real state rather than one invented to fill the table.
stage._connected = false;
stage._transportConnected = true;
const connecting = await status();
check(
  "a live transport whose bind has not finished reports connecting",
  connecting.state === "connecting" && connecting.connected === false && connecting.transportConnected === true,
  connecting,
);

// DISCONNECTED, carrying the reason as a CURRENT problem.
stage._transportConnected = false;
stage.lastConnectionError = "socket closed";
const down = await status();
const disconnectedEmpty = await text("cotal_inbox");
check("a disconnected empty inbox cannot substitute a hook receipt", disconnectedEmpty.includes("Mesh connection is not ready (disconnected)") && !disconnectedEmpty.includes("owned hook delivery receipt") && emptyReceiptCalls === 1, disconnectedEmpty);
check(
  "neither bound nor transported reports disconnected, with the reason as a current issue",
  down.state === "disconnected" && down.connectionIssue === "socket closed" && !("lastConnectionIssue" in down),
  down,
);

// STOPPED: terminal and NOT a fault. stop() clears both liveness flags, so without `stopping` this
// is indistinguishable from the disconnected row above. The retained issue is a post-mortem here,
// and reporting it under the same key would tell a reader a cleanly stopped session is broken.
stage._stopping = true;
const stopped = await status();
check(
  "a deliberately stopped session reports stopped rather than disconnected",
  stopped.state === "stopped",
  stopped,
);
check(
  "a stopped session reports its retained failure as a post-mortem, not as a current issue",
  stopped.lastConnectionIssue === "socket closed" && !("connectionIssue" in stopped),
  stopped,
);

// The reported facts must be able to REPRODUCE the state, or they are decoration rather than a
// check on our derivation. Stopped and disconnected both read connected=false and
// transportConnected=false, so `stopping` is the only fact that separates them.
check(
  "the reported facts distinguish stopped from disconnected, which agree on both other facts",
  down.connected === false &&
    down.transportConnected === false &&
    down.stopping === false &&
    stopped.connected === false &&
    stopped.transportConnected === false &&
    stopped.stopping === true,
  { down, stopped },
);

// A HEAD-OF-QUEUE THAT NEVER MOVES (#1526). The reported session held 96 automatic deliveries with
// the oldest over two hours old, kept committing the traffic arriving on top of them, and reported
// `ready` for the whole hour it was watched. These cells are graded on the same MeshAgent through
// the same real MCP route; the queue is staged by writing the private buffer, because the live
// window is ten minutes by design and a smoke suite cannot wait it out.
//
// The refusing cell is the one that matters. Every cell above passed before this behaviour existed.
{
  // Its OWN agent and its own MCP pair. The session above has already drained its queue head, so
  // staging a wedge into it would be measuring that history rather than the behaviour under test.
  const wedgedConfig = { ...config, name: "wedged-agent" };
  const wedgedAgent = new MeshAgent(wedgedConfig);
  const wedgedStage = wedgedAgent as unknown as Stage;
  wedgedStage._connected = true;
  wedgedStage._transportConnected = true;
  const wedgedServer = new McpServer({ name: "connection-status-wedged", version: "0.0.0" });
  registerCotalTools(wedgedServer, wedgedAgent, wedgedConfig, "smoke");
  const [wedgedClientTransport, wedgedServerTransport] = InMemoryTransport.createLinkedPair();
  const wedgedClient = new Client({ name: "connection-status-wedged-client", version: "0.0.0" });
  await Promise.all([wedgedClient.connect(wedgedClientTransport), wedgedServer.connect(wedgedServerTransport)]);
  const wedgedStatus = async (): Promise<Record<string, unknown>> => {
    const result = await wedgedClient.callTool({ name: "cotal_connection_status", arguments: {} }) as { content: Array<{ type: string; text?: string }> };
    const first = result.content[0];
    if (!first || first.type !== "text") throw new Error("cotal_connection_status returned no text");
    return JSON.parse(first.text!);
  };

  type Slot = { item: InboxItem; ack: () => void; pullOnly: boolean; receivedAt: number };
  const slots = (wedgedAgent as unknown as { inboxState: unknown }).inboxState as unknown as { inbox: Slot[] };
  // Well past the ten-minute bound, at the scale the issue reports: an oldest entry over two hours old.
  const wedgedSince = Date.now() - AUTOMATIC_QUEUE_STALL_MS - 2 * 60 * 60_000;

  slots.inbox = [
    { item: item("wedged-head"), ack: () => {}, pullOnly: false, receivedAt: wedgedSince },
    { item: item("wedged-next"), ack: () => {}, pullOnly: false, receivedAt: wedgedSince + 1_000 },
  ];
  const wedged = await wedgedStatus();
  check(
    "a bound session with a live transport whose automatic head has never moved does NOT report ready",
    wedged.state === "stalled",
    wedged,
  );

  // The most reported case: the seat works in one long turn, and the delivery to that turn still holds the head.
  check("a stalled queue whose head no delivery holds gives no reason", !("stallReason" in wedged), wedged);
  const hold = (key: string): void => { if (!wedgedAgent.holdInFlight([key])) throw new Error(`${key} was not held`); };
  hold("wedged-next");
  const second = await wedgedStatus();
  check("a hold on a later message only is not given as the reason", second.state === "stalled" && !("stallReason" in second), second);
  hold("wedged-head");
  const delivering = await wedgedStatus();
  check(
    "a hold on the head is given as the reason, without a promise about its end, and the state stays stalled",
    delivering.state === "stalled" && delivering.stallReason === "This session is delivering the oldest waiting message. A long turn can keep it in the queue. "
      + "Reconnecting does not clear that hold. Use `cotal_inbox` with `peek: true` to see what waits.",
    delivering,
  );
  wedgedAgent.releaseInFlight(["wedged-head", "wedged-next"]);
  const released = await wedgedStatus();
  check("a head whose hold was released gives no reason", released.state === "stalled" && !("stallReason" in released), released);

  // THE REFUSING CELL. The seat keeps working: fresh traffic arrives and IS committed, turn after
  // turn, over a head it never delivers. Committing that fresh entry is real work and it moves
  // `lastAutomaticDrainedAt`, which is why a progress measure keyed on any automatic commit reports
  // this session `ready` indefinitely while its oldest messages age without bound.
  slots.inbox.push({ item: item("fresh-arrival"), ack: () => {}, pullOnly: false, receivedAt: Date.now() });
  wedgedAgent.drainInboxDeliveries(["fresh-arrival"]);
  const served = await wedgedStatus();
  check(
    "committing fresh arrivals over an undelivered head is NOT progress, so the session still refuses ready",
    served.state === "stalled",
    served,
  );
  // ...and the state is backed by facts a caller can check our reading against: the loose mark moved
  // with that commit while the head mark did not, which is the gap that names the fault.
  check(
    "the reported facts show the gap: the automatic mark moved for that commit while the head mark did not",
    typeof served.lastAutomaticDrainedAt === "string" && !("lastAutomaticHeadDrainedAt" in served) &&
      typeof served.automaticQueueStalledForMs === "number" &&
      served.automaticQueueStalledForMs >= AUTOMATIC_QUEUE_STALL_MS,
    served,
  );

  // THE ACCEPTING HALF, so this is not an agent that simply calls every queue stalled. Taking the
  // actual head is progress, and it restores ready even though the queue formed long ago.
  wedgedAgent.drainInboxDeliveries(["wedged-head"]);
  const afterHead = await wedgedStatus();
  check(
    "committing the head IS progress, so the same aged queue reports ready again",
    afterHead.state === "ready" && typeof afterHead.lastAutomaticHeadDrainedAt === "string",
    afterHead,
  );
  // And a queue that is merely deep was never a stall: depth is not the signal, age at the head is.
  slots.inbox = [{ item: item("busy"), ack: () => {}, pullOnly: false, receivedAt: Date.now() }];
  check("a freshly arrived automatic queue reports ready", (await wedgedStatus()).state === "ready", await wedgedStatus());
  await Promise.all([wedgedClient.close(), wedgedServer.close()]);
  await wedgedAgent.stop().catch(() => {});
}

await Promise.all([client.close(), server.close()]);

const EXPECTED_CELLS = 44;
const ran = pass + fail;
console.log(`\n${fail === 0 ? "PASS" : "FAIL"}: ${pass} passed, ${fail} failed`);
console.log(`SUITE COMPLETE: ${ran} cells`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE: ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  process.exitCode = 1;
} else process.exitCode = fail === 0 ? 0 : 1;
