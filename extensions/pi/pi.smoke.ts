import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { LAUNCH_MATERIAL_ENV, readLaunchMaterial, type PresenceCondition } from "@cotal-ai/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { ExactDrainResult, InboxItem, InboxScope, MeshAgent } from "@cotal-ai/connector-core";
import { applyAguiEgressPolicy } from "@cotal-ai/connector-core";
import { PiDriver, type CotalBatchDetails, type PiContextLike, type PiHost } from "./src/driver.js";
import { askPi } from "./src/rpc-once.js";
import cotalMesh, { persistSessionId, supervisedProjectTrust } from "./src/extension.js";
import { InboxTurn } from "./src/inbox-turn.js";
import { piConnector } from "./src/connector.js";
import { readyToWrap, wrapped } from "./src/wrap.js";
import { createPiMapper, type PiSessionEntry } from "./src/agui-map.js";
/** The unit a record mapped to, or `null`: a turn the mapper opens no run for maps to none. */
const unitOf = <U extends { runId: string }>(r: U | { turn: true } | null): U | null => (r !== null && "runId" in r ? r : null);
import { PiSessionSource } from "./src/agui-source.js";

let checks = 0;
const ok = (condition: unknown, message: string): void => {
  assert.ok(condition, message);
  checks++;
};

if (process.platform === "win32") {
  const root = mkdtempSync(join(tmpdir(), "cotal-pi-managed-launch-"));
  try {
    const install = join(root, "agent", "install"), current = join(install, "current-version");
    const shim = join(root, "agent", "bin", "pi.cmd");
    mkdirSync(dirname(shim), { recursive: true });
    writeFileSync(shim, "@exit /b 99\r\n");
    for (const version of ["1.12.0", "1.12.1"]) {
      const modules = join(install, "releases", version, "node_modules");
      const pkg = join(modules, "@earendil-works", "pi-coding-agent");
      mkdirSync(pkg, { recursive: true });
      mkdirSync(join(modules, ".bin"));
      writeFileSync(join(modules, ".bin", "pi.cmd"), "@exit /b 99\r\n");
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, bin: { pi: "cli.mjs" } }));
      writeFileSync(join(pkg, "cli.mjs"), `const about = {version:${JSON.stringify(version)}, options: process.env.NODE_OPTIONS ?? null, install: process.env.PI_MANAGED_INSTALL_ROOT};
if (process.argv.includes("rpc")) process.stdin.once("data", line => console.log(JSON.stringify({type: "response", id: JSON.parse(line).id, success: true, data: about})));
else console.log(JSON.stringify(about));`);
    }
    writeFileSync(join(install, "managed-install.json"), JSON.stringify({ kind: "pi-managed-install", schemaVersion: 1, layout: "releases-v1", entrypoint: { type: "script", path: shim } }));
    const opts = { space: "smoke", name: "pi-windows", events: false, resolvedBinaries: { pi: shim } };
    for (const version of ["1.12.0", "1.12.1"]) {
      writeFileSync(current, `${version}\r\n`);
      let nodeSelected = false;
      const launch = piConnector.buildLaunch({ ...opts, ...(version === "1.12.1" ? { reopenSession: "session-from-sleep", seatNode: () => { nodeSelected = true; return process.execPath; } } : {}) });
      try {
        ok(launch.command === process.execPath, "the managed Windows launch uses Cotal's Node");
        const preload = pathToFileURL(realpathSync(join(import.meta.dirname, "dist", "spawn-discovery.js"))).href;
        ok(Object.values(launch.env ?? {}).some(value => value.startsWith(`--import=${preload}`)), "the package CLI receives the discovery preload");
        const result = spawnSync(launch.command, launch.args, { env: launch.env, encoding: "utf8", timeout: 5000 });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { version, options: null, install });
        if (version === "1.12.1") ok(nodeSelected && launch.args.includes("session-from-sleep"), "reopen selects the host Node and the new Pi release while keeping the saved session");
      } finally { for (const path of launch.artifacts ?? []) rmSync(path, { recursive: true, force: true }); }
    }
    const upper = piConnector.buildLaunch({ ...opts, resolvedBinaries: { pi: join(dirname(shim), "pi.CMD") } });
    try { ok(upper.command === process.execPath && upper.args[0]?.endsWith("cli.mjs"), "Windows managed Pi accepts the pi.CMD spelling from PATHEXT"); }
    finally { for (const path of upper.artifacts ?? []) rmSync(path, { recursive: true, force: true }); }
    const asked = await askPi({ bin: shim, args: ["--offline"], env: { SystemRoot: process.env.SystemRoot! }, boundMs: 10_000 }, ask => ask({ type: "get_state" }));
    ok("reply" in asked && (asked.reply.data as unknown as Record<string, unknown>).version === "1.12.1" && (asked.reply.data as unknown as Record<string, unknown>).install === install,
      `a short question reaches the selected release, not the command file: ${JSON.stringify(asked)}`);

    writeFileSync(current, "missing-release\r\n");
    assert.throws(() => piConnector.buildLaunch(opts), /reinstall Pi with its official Windows installer/);
    const other = join(root, "other", "bin", "pi.cmd");
    mkdirSync(dirname(other), { recursive: true });
    mkdirSync(join(root, "other", "install"));
    writeFileSync(other, "@exit /b 0\r\n");
    const foreign = piConnector.buildLaunch({ ...opts, resolvedBinaries: { pi: other } });
    try { ok(foreign.command === other && foreign.args[0] === "--extension", "a `bin` beside an `install` of another package manager keeps its launch path"); }
    finally { for (const path of foreign.artifacts ?? []) rmSync(path, { recursive: true, force: true }); }
    writeFileSync(join(dirname(other), "pi-launcher.js"), "");
    assert.throws(() => piConnector.buildLaunch({ ...opts, resolvedBinaries: { pi: other } }), /reinstall Pi with its official Windows installer/);
    checks++;
    const npm = join(root, "npm", "pi.cmd");
    const launch = piConnector.buildLaunch({ ...opts, resolvedBinaries: { pi: npm } });
    try { ok(launch.command === npm && launch.args[0] === "--extension", "ordinary npm Pi keeps its launch path"); }
    finally { for (const path of launch.artifacts ?? []) rmSync(path, { recursive: true, force: true }); }
  } finally { rmSync(root, { recursive: true, force: true }); }
} else console.log("  · skipped: managed Pi launcher lookup as pi.CMD (Windows only)");

// Regression: this exact Cotal inbox line killed a real Pi seat on a live host.
// JS sees 120 characters; the two check marks occupy two terminal cells each, so
// Pi sees 122 columns. The old `.length` wrapper emitted it unchanged at width 120.
{
  const width = 120;
  const crashLine =
    "**CI at `84bf0a2e…`: `docs` ✅, both CodeQL ✅; `unit`, `live` and all four smoke shards still running.** The `docs` check";
  ok(crashLine.length === width, "the live crash fixture exactly fills the old JS-length budget");
  ok(visibleWidth(crashLine) === 122, "Pi measures the live crash fixture two columns over the terminal");
  await readyToWrap();
  const rendered = wrapped(crashLine).render(width);
  ok(rendered.length > 1, "the terminal-width wrapper splits the line that the JS-length wrapper missed");
  ok(rendered.every((line) => visibleWidth(line) <= width), "every rendered Cotal line fits Pi's terminal-width invariant");
  ok(rendered.join(" ") === crashLine, "wrapping preserves the complete peer message");
}

function item(id: string, overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id,
    recvKey: id,
    ts: new Date().toISOString(),
    fromId: `sender-${id}`,
    fromName: "sender",
    kind: "dm",
    historical: false,
    mentionsMe: false,
    text: id,
    ...overrides,
  } as InboxItem;
}

class FakeMesh {
  id = "self";
  attention: "open" | "dnd" | "focus" = "open";
  items: InboxItem[] = [];
  drained: string[] = [];
  statuses: Array<{ status: string; activity?: string }> = [];
  conditions: Array<PresenceCondition | null> = [];
  modes = new Map<string, "quiet" | "muted">();
  pullOnly = new Set<string>();

  peekInbox(scope: InboxScope = "all"): InboxItem[] {
    return this.items.filter((value) => scope === "all" || (scope === "pull-only") === this.pullOnly.has(value.id));
  }

  // No role request is held here, so the preview is the inbox and a take changes nothing.
  inboxPreview(scope: InboxScope = "all"): InboxItem[] {
    return this.peekInbox(scope);
  }

  async takeChosen(scope: InboxScope, choose: (preview: InboxItem[]) => readonly InboxItem[]): Promise<InboxItem[]> {
    return [...choose(this.peekInbox(scope))];
  }

  drainInbox(limit?: number): InboxItem[] {
    const count = limit && limit > 0 ? Math.min(limit, this.items.length) : this.items.length;
    const drained = this.items.splice(0, count);
    this.drained.push(...drained.map((value) => value.id));
    return drained;
  }

  drainInboxDeliveries(keys: readonly string[]): ExactDrainResult {
    const wanted = new Set(keys);
    const drained = this.items.filter((value) => wanted.has(value.recvKey));
    this.items = this.items.filter((value) => !wanted.has(value.recvKey));
    this.drained.push(...drained.map((value) => value.id));
    for (const value of drained) this.pullOnly.delete(value.id);
    const present = new Set(drained.map((value) => value.recvKey));
    return { items: drained, missingKeys: [...wanted].filter((key) => !present.has(key)) };
  }

  channelMode(channel?: string): "quiet" | "muted" | undefined {
    return channel ? this.modes.get(channel) : undefined;
  }

  /** Receive keys the driver holds in flight, and whether the next hold hits the ceiling. */
  held = new Set<string>();
  refuseHolds = false;

  holdInFlight(keys: readonly string[]): boolean {
    if (this.refuseHolds) return false;
    for (const key of keys) this.held.add(key);
    return true;
  }

  releaseInFlight(keys: readonly string[]): void {
    for (const key of keys) this.held.delete(key);
  }

  // The run-turn intake is two-phase on the real agent (peek is pure, commit arms). Nothing here
  // drives a turn, so the peek is empty and a commit would be a defect worth failing on.
  peekPendingTurns(): { text: string; goalIds: string[] } | undefined {
    return undefined;
  }

  commitSurfacedTurns(goalIds: readonly string[]): void {
    throw new Error(`FakeMesh: no turn was surfaced, so nothing can be committed: ${goalIds.join(",")}`);
  }

  /** The run turns shown to the seat now, and those an `idle` ended. */
  shown: string[] = [];
  ends: string[] = [];

  shownTurns(): string[] {
    return this.shown;
  }

  async setStatus(status: string, activity?: string, _failure?: string, turns: readonly string[] = this.shown): Promise<void> {
    if (status === "idle") this.ends.push(...turns);
    await new Promise((resolve) => setTimeout(resolve, status === "working" && activity === "thinking" ? 3 : 0));
    this.statuses.push({ status, activity });
  }

  async setCondition(condition: PresenceCondition | null): Promise<void> {
    this.conditions.push(condition);
  }
}

class FakeHost implements PiHost {
  sent: Array<{ content: string; details: CotalBatchDetails }> = [];

  sendMessage(message: { content: string; details: CotalBatchDetails }): void {
    this.sent.push({ content: message.content, details: message.details });
  }
}

function context(signal?: AbortSignal): PiContextLike & { idle: boolean; notifications: string[]; shutdowns: number } {
  const value = {
    signal,
    idle: false,
    notifications: [] as string[],
    shutdowns: 0,
    hasUI: true,
    ui: {
      notify(message: string): void {
        value.notifications.push(message);
      },
    },
    isIdle(): boolean {
      return value.idle;
    },
    shutdown(): void {
      value.shutdowns++;
    },
    abort(): void {},
  };
  return value;
}

function startBatch(driver: PiDriver, host: FakeHost): CotalBatchDetails {
  const details = host.sent.at(-1)?.details;
  assert.ok(details);
  driver.onMessageStart({ role: "custom", customType: "cotal-inbox", details });
  return details;
}

function confirm(driver: PiDriver, details: CotalBatchDetails): void {
  driver.onContext([{ role: "custom", customType: "cotal-inbox", details }]);
  driver.onProviderResponse(200);
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// The persistent Pi JSONL is the data path. A session whose replies streamed nothing maps from its
// saved records alone, so these cells read them without a delta journal.
const savedMapper = (threadId: string) => {
  const map = createPiMapper(threadId);
  return (entry: PiSessionEntry) => map({ harness: entry });
};
{
  const root = mkdtempSync(join(tmpdir(), "cotal-pi-native-source-"));
  const path = join(root, "session.jsonl");
  const entry = (id: string, role: string, message: Record<string, unknown>) =>
    JSON.stringify({ type: "message", id, timestamp: "2026-01-01T00:00:00.000Z", message: { role, timestamp: 1_767_225_600_000, ...message } }) + "\n";
  try {
    const source = new PiSessionSource(path);
    writeFileSync(path, JSON.stringify({ type: "session", id: "native" }) + "\n" + entry("user", "user", { content: "private human and peer text" }) +
      entry("a1", "assistant", { content: [{ type: "text", text: "completed native answer" }, { type: "toolCall", id: "call-1", name: "bash" }], stopReason: "toolUse" }) +
      entry("result", "toolResult", { toolCallId: "call-1", content: [{ type: "text", text: "private result" }] }) +
      entry("a2", "assistant", { content: [{ type: "text", text: "done" }], stopReason: "stop" }) +
      JSON.stringify({ type: "compaction", id: "not-a-turn" }) + "\n" +
      entry("partial", "assistant", { content: [{ type: "text", text: "uncommitted" }] }).slice(0, -1));
    const read = await source.read("pi:first-file");
    ok(read.records.length === 6, "first-file sentinel reads complete native JSONL lines but not trailing partial line");
    const map = savedMapper("native");
    const events = read.records.flatMap(({ value }) => unitOf(map(value))?.events ?? []);
    ok(events.map((event) => event.type).join() ===
      "RUN_STARTED,TEXT_MESSAGE_START,TEXT_MESSAGE_CONTENT,TEXT_MESSAGE_END,TOOL_CALL_START,TOOL_CALL_ARGS,TOOL_CALL_END,TOOL_CALL_RESULT,CUSTOM,TEXT_MESSAGE_START,TEXT_MESSAGE_CONTENT,TEXT_MESSAGE_END,RUN_FINISHED",
      "native assistant and tool records produce ordered, balanced AG-UI events without invented compaction turns");
    ok(!JSON.stringify(applyAguiEgressPolicy(events)).includes("private"), "mixed-authorship user content and tool output never enter the public event plane");
    ok((await source.read(read.cursor)).records.length === 0, "the durable cursor never rereads an acknowledged native message");
    ok((await new PiSessionSource(path).read(undefined)).records.length === 0, "an existing resumed transcript begins at its end, not old history");
    const boundaryMap = savedMapper("resumed");
    ok(boundaryMap({ type: "message", id: "orphan", message: { role: "toolResult", toolCallId: "old-call" } }) === null,
      "a result for a call before the adopted boundary is not emitted as an orphan tool end");
    const failedMap = savedMapper("failed");
    const failure = unitOf(failedMap({ type: "message", id: "error-call", timestamp: "2026-01-01T00:00:00.000Z", message: {
      role: "assistant", timestamp: 1_767_225_600_000, content: [{ type: "toolCall", id: "err-tool", name: "bash" }], stopReason: "error",
    } }));
    ok(failure?.events.map((event) => event.type).join() === "RUN_STARTED,TOOL_CALL_START,TOOL_CALL_ARGS,TOOL_CALL_END,RUN_ERROR",
      "failed assistant closes native tool brackets before the run error");
    const recovered = unitOf(failedMap({ type: "message", id: "later", timestamp: "2026-01-01T00:00:01.000Z", message: {
      role: "assistant", timestamp: 1_767_225_601_000, content: [{ type: "text", text: "later answer" }], stopReason: "stop",
    } }));
    ok(recovered?.events[0]?.type === "RUN_STARTED" && recovered.events.at(-1)?.type === "RUN_FINISHED",
      "a native error does not silence the next completed turn");
    const aborted = unitOf(savedMapper("aborted")({ type: "message", id: "abort-call", timestamp: "2026-01-01T00:00:00.000Z", message: {
      role: "assistant", timestamp: 1_767_225_600_000, content: [{ type: "toolCall", id: "abort-tool", name: "bash" }], stopReason: "aborted",
    } }));
    ok(aborted?.events.map((event) => event.type).join() === "RUN_STARTED,TOOL_CALL_START,TOOL_CALL_ARGS,TOOL_CALL_END,RUN_FINISHED" &&
      JSON.stringify((aborted.events.at(-1) as { outcome?: unknown }).outcome) ===
        JSON.stringify({ type: "interrupt", interrupts: [{ id: "abort-call", reason: "aborted" }] }),
      "an aborted assistant closes its native tool calls and ends its run as an interrupt, not an error");
    // The shape Pi 0.84.3 wrote live when Escape landed during a bash call: the tool result, then a
    // reply recorded as an error with the platform's AbortError text and no content.
    const toolAbortMap = savedMapper("tool-abort");
    const toolAbort = [
      { type: "message", id: "tool-turn", message: { role: "assistant", timestamp: 1_767_225_600_000, content: [{ type: "toolCall", id: "loop", name: "bash" }], stopReason: "toolUse" } },
      { type: "message", id: "tool-result", message: { role: "toolResult", timestamp: 1_767_225_601_000, toolCallId: "loop" } },
      { type: "message", id: "after-abort", message: { role: "assistant", timestamp: 1_767_225_602_000, content: [], stopReason: "error", errorMessage: "This operation was aborted" } },
    ].flatMap((value) => unitOf(toolAbortMap(value))?.events ?? []);
    ok(toolAbort.map((event) => event.type).join() === "RUN_STARTED,TOOL_CALL_START,TOOL_CALL_ARGS,TOOL_CALL_END,TOOL_CALL_RESULT,CUSTOM,RUN_FINISHED" &&
      JSON.stringify((toolAbort.at(-1) as { outcome?: unknown }).outcome) ===
        JSON.stringify({ type: "interrupt", interrupts: [{ id: "after-abort", reason: "aborted" }] }),
      "an error carrying the AbortError text after an aborted tool ends its run as an interrupt");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

{
  const root = mkdtempSync(join(tmpdir(), "cotal-pi-fork-source-"));
  try {
    const original = SessionManager.create(root, join(root, "sessions"));
    const sourcePath = original.getSessionFile()!;
    original.appendMessage({ role: "user", content: "copied user-only history", timestamp: Date.now() });
    ok(!existsSync(sourcePath), "Pi defers user-only session file before assistant persistence");
    // Pi's cross-project fork requires a physical source, which a user-only session has not yet
    // written. A native branch is the relevant deferred-file path for that history.
    const userEntry = original.getEntries().find((entry) => entry.type === "message");
    assert.ok(userEntry);
    original.createBranchedSession(userEntry.id);
    ok(original.getSessionFile() !== sourcePath, "Pi native branch gives copied user-only history a new session path");
    ok(!existsSync(original.getSessionFile()!), "Pi branch with copied user-only history also defers its file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// Exact-id commit, zero guard, eviction, interleaving, and late duplicate behavior.
{
  const mesh = new FakeMesh();
  const ledger = new InboxTurn(mesh);
  ledger.commitConfirmed([]);
  ok(mesh.drained.length === 0, "an empty commit must never call drainInbox(0)");

  mesh.items = [item("m2"), item("new")];
  const evicted = ledger.commitConfirmed(["m1", "m2"]);
  ok(evicted.drained === 1 && mesh.drained.at(-1) === "m2", "an older evicted id may precede an exact-id commit");

  mesh.items = [item("unrelated"), item("m4")];
  const exact = ledger.commitConfirmed(["m3", "m4"]);
  ok(exact.drained === 1 && exact.tombstoned === 1, "exact completion drains only the present confirmed id");
  ok(mesh.items[0]?.id === "unrelated", "exact completion never drains an unrelated physical prefix");

  mesh.items = [];
  ledger.commitConfirmed(["late"]);
  mesh.items.push(item("late"));
  ok(ledger.discardTombstoned() === 1, "a late duplicate of an absent confirmed id is not surfaced twice");

  mesh.items = [item("quiet", { kind: "channel", channel: "quiet" }), item("dm")];
  mesh.pullOnly.add("quiet");
  ledger.commitConfirmed(["buried-late"]);
  mesh.items.splice(1, 0, item("buried-late"));
  ok(ledger.discardTombstoned() === 1, "a pull-only item cannot bury a tombstoned late duplicate");
  ok(
    mesh.items.map((value) => value.id).join() === "quiet,dm" && mesh.peekInbox("automatic")[0]?.id === "dm",
    "exact tombstone cleanup preserves quiet traffic and leaves later automatic work deliverable",
  );
}

// Queue/start/provider confirmation is not acknowledgement; terminal completion is.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  ok(mesh.drained.length === 0, "custom message_start is queue confirmation, not acknowledgement");
  confirm(driver, details);
  ok(mesh.drained.length === 0, "provider acceptance alone waits for a terminal agent boundary");
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  ok(mesh.drained.join() === "m1", "a clean terminal boundary drains the exact confirmed prefix");
  ok(mesh.held.size === 0, "the commit releases the batch it held in flight");
}

// A turn's end that waits for an earlier presence write ends the run turns that were shown by then, and no later one.
{
  const mesh = new FakeMesh();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(new FakeHost());
  ctx.idle = true;
  driver.onSessionStart(ctx);
  driver.onAgentStart(ctx);
  mesh.shown = ["first"];
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  driver.onAgentStart(ctx);
  mesh.shown = ["second"];
  await new Promise((resolve) => setTimeout(resolve, 20));
  ok(mesh.ends.length > 0 && mesh.ends.every((id) => id === "first"), `a turn's end names the run turns shown when it ended: ${mesh.ends.join()}`);
}

// A dispatched batch is held in flight until its turn commits it; at the hold ceiling nothing goes out.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(host);
  mesh.refuseHolds = true;
  driver.onSessionStart(context());
  ok(host.sent.length === 0 && mesh.drained.length === 0, "a batch the agent cannot hold in flight is deferred, not dispatched");
  mesh.refuseHolds = false;
  driver.onIncoming();
  ok(host.sent.at(-1)?.details.ids.join() === "m1" && mesh.held.has(item("m1").recvKey), "once holds are available the batch is dispatched and held");
}

// Real Pi may expose the request context before all extensions observe message_start.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = host.sent.at(-1)?.details;
  assert.ok(details);
  driver.onAgentStart(ctx);
  driver.onContext([{ role: "custom", customType: "cotal-inbox", details }]);
  driver.onMessageStart({ role: "custom", customType: "cotal-inbox", details });
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  ok(
    mesh.drained.join() === "m1",
    "a clean terminal boundary confirms exact context even when context precedes message_start and no response hook fires",
  );
}

// Own channel echoes are dropped, while self-selected anycast remains valid directed traffic.
{
  const mesh = new FakeMesh();
  mesh.items = [
    item("echo", { kind: "channel", channel: "general", fromId: "self" }),
    item("self-anycast", { kind: "anycast", service: "worker", fromId: "self" }),
  ];
  const host = new FakeHost();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(context());
  ok(mesh.drained[0] === "echo", "only an own channel multicast is treated as an echo");
  ok(host.sent[0]?.details.ids.join() === "self-anycast", "self-selected anycast is surfaced");
}

// A batch carrying a held role request takes only that batch, then goes out (SPEC §8.1).
{
  class HeldMesh extends FakeMesh {
    gated: InboxItem[] = [];
    chosen: string[][] = [];

    override inboxPreview(scope: InboxScope = "all"): InboxItem[] {
      return [...this.peekInbox(scope), ...(scope === "pull-only" ? [] : this.gated)];
    }

    override async takeChosen(scope: InboxScope, choose: (preview: InboxItem[]) => readonly InboxItem[]): Promise<InboxItem[]> {
      const picked = choose(this.inboxPreview(scope));
      this.chosen.push(picked.map((value) => value.recvKey));
      const keys = new Set(picked.map((value) => value.recvKey));
      this.items.push(...this.gated.filter((value) => keys.has(value.recvKey)));
      this.gated = this.gated.filter((value) => !keys.has(value.recvKey));
      return [...picked];
    }
  }
  const mesh = new HeldMesh();
  mesh.items = [item("dm")];
  mesh.gated = Array.from({ length: 40 }, (_, i) => item(`req${i}`, { kind: "anycast", service: "worker" }));
  const host = new FakeHost();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(context());
  ok(host.sent.length === 0, "a batch holding a role request waits for its take before it goes out");
  await new Promise((resolve) => setImmediate(resolve));
  ok(mesh.chosen.length === 1 && mesh.chosen[0]!.length === 32, "the take covers only the 32 messages the batch carries");
  ok(mesh.gated.length === 9, "the role requests past the batch stay held and untaken");
  ok(
    host.sent.length === 1 && host.sent[0]!.details.ids.length === 32 && host.sent[0]!.details.ids[0] === "dm",
    "the batch goes out once taken, carrying what it took",
  );
  ok(host.sent[0]!.details.ids.every((id) => mesh.held.has(id)), "a batch that goes out on its take is held for its turn like any other");
}

// A full batch seats a role request ahead of the channel posts that arrived before it, so the request
// does not wait behind chatter for a later turn.
{
  class HeldMesh extends FakeMesh {
    gated: InboxItem[] = [];
    chosen: string[][] = [];

    override inboxPreview(scope: InboxScope = "all"): InboxItem[] {
      return [...this.peekInbox(scope), ...(scope === "pull-only" ? [] : this.gated)];
    }

    override async takeChosen(scope: InboxScope, choose: (preview: InboxItem[]) => readonly InboxItem[]): Promise<InboxItem[]> {
      const picked = choose(this.inboxPreview(scope));
      this.chosen.push(picked.map((value) => value.recvKey));
      const keys = new Set(picked.map((value) => value.recvKey));
      this.items.push(...this.gated.filter((value) => keys.has(value.recvKey)));
      this.gated = this.gated.filter((value) => !keys.has(value.recvKey));
      return [...picked];
    }
  }
  const mesh = new HeldMesh();
  mesh.attention = "dnd";
  const posts = Array.from({ length: 40 }, (_, i) => `post${i}`);
  mesh.items = posts.map((id) => item(id, { kind: "channel", channel: "team" }));
  mesh.gated = [item("req", { kind: "anycast", service: "worker" })];
  const host = new FakeHost();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(context());
  await new Promise((resolve) => setImmediate(resolve));
  const ids = host.sent[0]?.details.ids ?? [];
  ok(
    host.sent.length === 1 && ids.length === 32 && ids.includes("req") && mesh.chosen[0]?.includes("req"),
    "a full batch takes and carries a role request that arrived after more channel posts than fit",
  );
  ok(ids.join() === [...posts.slice(0, 31), "req"].join(), "the batch keeps arrival order and leaves out the latest channel posts");

  // A DM between the posts and the request keeps its seat, so a post gives way to both.
  const mixed = new HeldMesh();
  mixed.attention = "dnd";
  mixed.items = [...posts.slice(0, 31).map((id) => item(id, { kind: "channel", channel: "team" })), item("dm")];
  mixed.gated = [item("req", { kind: "anycast", service: "worker" })];
  const mixedHost = new FakeHost();
  const mixedDriver = new PiDriver(mixed as unknown as MeshAgent);
  mixedDriver.bind(mixedHost);
  mixedDriver.onSessionStart(context());
  await new Promise((resolve) => setImmediate(resolve));
  ok(
    mixedHost.sent[0]?.details.ids.join() === [...posts.slice(0, 30), "dm", "req"].join(),
    "a full batch fits a DM and a role request that arrived after the channel posts",
  );
}

// A take that leaves a batch with nothing that wakes, and a user turn that starts during a take.
{
  class TakingMesh extends FakeMesh {
    gated: InboxItem[] = [];
    /** "out" is a take still waiting for its answer when the read's wait runs out: the request stays
     *  held and offered, as the real agent's does. */
    outcome: (key: string) => "taken" | "refused" | "out" = () => "taken";
    /** How long a read waits on a take that is still out. */
    waitMs = 10;
    takes = 0;
    /** Role requests that arrive while a take is out. */
    arriving: InboxItem[] = [];
    /** Resolves when the take may answer. */
    answer: Promise<void> = Promise.resolve();

    override inboxPreview(scope: InboxScope = "all"): InboxItem[] {
      return [...this.peekInbox(scope), ...(scope === "pull-only" ? [] : this.gated)];
    }

    override async takeChosen(scope: InboxScope, choose: (preview: InboxItem[]) => readonly InboxItem[]): Promise<InboxItem[]> {
      this.takes++;
      const picked = choose(this.inboxPreview(scope));
      await this.answer;
      for (const value of picked) {
        if (!this.gated.includes(value)) continue;
        const how = this.outcome(value.recvKey);
        if (how === "out") await new Promise((resolve) => setTimeout(resolve, this.waitMs));
        if (how !== "out") this.gated = this.gated.filter((other) => other !== value);
        if (how === "taken") this.items.push(value);
      }
      this.gated.push(...this.arriving.splice(0));
      const showable = new Set(this.peekInbox(scope).map((value) => value.recvKey));
      return picked.filter((value) => showable.has(value.recvKey));
    }
  }
  const chatter = item("c1", { kind: "channel", channel: "team" });
  const request = (id: string) => item(id, { kind: "anycast", service: "worker" });

  {
    const mesh = new TakingMesh();
    mesh.attention = "dnd";
    mesh.items = [chatter];
    mesh.gated = [request("r1")];
    mesh.outcome = () => "out";
    const host = new FakeHost();
    const driver = new PiDriver(mesh as unknown as MeshAgent);
    driver.bind(host);
    driver.onSessionStart(context());
    await new Promise((resolve) => setTimeout(resolve, 100));
    driver.requestShutdown();
    ok(host.sent.length === 0, "in dnd a batch whose role request's take is still out does not go out with only chatter");
    ok(mesh.takes >= 2 && mesh.takes <= 12, "and the request is chosen again once each wait on its take runs out");
  }
  {
    const mesh = new TakingMesh();
    mesh.attention = "dnd";
    mesh.items = [chatter];
    mesh.gated = [request("r1")];
    mesh.outcome = (key) => (key === "r1" ? "refused" : "taken");
    mesh.arriving = [request("r2")];
    const host = new FakeHost();
    const driver = new PiDriver(mesh as unknown as MeshAgent);
    driver.bind(host);
    driver.onSessionStart(context());
    await tick();
    await tick();
    ok(
      host.sent.length === 1 && host.sent[0]!.details.ids.join() === "c1,r2",
      "in dnd when a refused take leaves only chatter, the batch is chosen again with the request that arrived meanwhile",
    );
  }
  {
    const mesh = new TakingMesh();
    mesh.attention = "dnd";
    mesh.gated = [request("r1")];
    mesh.outcome = () => "refused";
    let answer!: () => void;
    mesh.answer = new Promise((resolve) => { answer = resolve; });
    const host = new FakeHost();
    const ctx = context();
    const driver = new PiDriver(mesh as unknown as MeshAgent);
    driver.bind(host);
    driver.onSessionStart(ctx);
    mesh.items.push(chatter);
    driver.onAgentStart(ctx);
    answer();
    await tick();
    await tick();
    ok(
      host.sent.length === 1 && host.sent[0]!.details.ids.join() === "c1",
      "a user turn that starts during a take still carries the chatter once the take is refused",
    );
  }
  {
    // A redelivery between a take's answer and its batch sends the request back to wait for a take
    // of the new copy.
    const mesh = new TakingMesh();
    mesh.items = [item("d1")];
    mesh.gated = [request("r1")];
    const takeChosen = mesh.takeChosen.bind(mesh);
    mesh.takeChosen = async (scope, choose) => {
      const shown = await takeChosen(scope, choose);
      mesh.items = mesh.items.filter((value) => value.recvKey !== "r1");
      mesh.gated.push(request("r1"));
      return shown;
    };
    const host = new FakeHost();
    const driver = new PiDriver(mesh as unknown as MeshAgent);
    driver.bind(host);
    driver.onSessionStart(context());
    await tick();
    await tick();
    ok(
      host.sent.length === 1 && host.sent[0]!.details.ids.join() === "d1",
      "a taken batch sends nothing a redelivery sent back to wait for its take",
    );
  }
}

// A buried own echo cannot let older pull-only traffic block a later DM.
{
  const mesh = new FakeMesh();
  mesh.items = [
    item("quiet", { kind: "channel", channel: "quiet" }),
    item("echo", { kind: "channel", channel: "general", fromId: "self" }),
    item("dm"),
  ];
  mesh.pullOnly.add("quiet");
  const host = new FakeHost();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(context());
  ok(mesh.drained.includes("echo"), "a buried own echo is discarded by exact id");
  ok(host.sent[0]?.details.ids.join() === "dm", "the DM passes older pull-only traffic and the buried echo");
  ok(mesh.items.some((value) => value.id === "quiet"), "quiet ambient remains buffered for explicit pull");
}

// Pi wake decisions use the receive-time lane, never the channel's current mode.
{
  const automatic = new FakeMesh();
  automatic.items = [item("auto", { kind: "channel", channel: "changing" })];
  automatic.modes.set("changing", "quiet");
  const automaticHost = new FakeHost();
  const automaticDriver = new PiDriver(automatic as unknown as MeshAgent);
  automaticDriver.bind(automaticHost);
  automaticDriver.onSessionStart(context());
  ok(automaticHost.sent[0]?.details.ids.join() === "auto", "normal→quiet does not strand receive-time automatic Pi traffic");

  const pulled = new FakeMesh();
  pulled.items = [item("pull", { kind: "channel", channel: "changing" })];
  pulled.pullOnly.add("pull");
  const pullHost = new FakeHost();
  const pullDriver = new PiDriver(pulled as unknown as MeshAgent);
  pullDriver.bind(pullHost);
  pullDriver.onSessionStart(context());
  ok(pullHost.sent.length === 0, "quiet→normal does not release receive-time pull-only Pi traffic");
}

// Mention and DM arrivals serialize behind one unconfirmed trigger.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(context());
  mesh.items.push(item("m2"));
  driver.onIncoming();
  driver.onMentionWake(item("mention", { kind: "channel", channel: "general", mentionsMe: true }));
  ok(host.sent.length === 1, "new traffic and a mention cannot race a second unconfirmed trigger");
}

// A mention wake names a blank sender by id. A name that still has other characters stays.
{
  const wake = (over: Partial<InboxItem>) => {
    const mesh = new FakeMesh();
    const host = new FakeHost();
    const driver = new PiDriver(mesh as unknown as MeshAgent, 30);
    driver.bind(host);
    driver.onSessionStart(context());
    driver.onMentionWake(item("blank", { kind: "channel", channel: "general", fromId: "local.blank", mentionsMe: true, ...over }));
    return host.sent[0]?.content ?? "";
  };
  ok(wake({ fromName: " " }).includes("by local.blank while"), "a whitespace mention sender is named by id");
  ok(wake({ fromName: "" }).includes("by local.blank while"), "an empty mention sender is named by id");
  const broken = wake({ fromName: "\n" });
  ok(broken.includes("by local.blank while") && !broken.includes("\n"), "a newline mention sender is named by id on one line");
  ok(wake({ fromName: "  ", fromRole: "worker" }).includes("by local.blank/worker (unverified role) while"), "a whitespace mention sender keeps its unverified role beside the id");
  ok(wake({ fromName: " ada" }).includes("by  ada (unverified name) while"), "a mention sender with a leading space keeps that unverified name");
}

// Abort retains even provider-confirmed work, holds new traffic, then a clean continuation commits.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const controller = new AbortController();
  const ctx = context(controller.signal);
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  controller.abort();
  driver.onAgentEnd([{ role: "assistant", stopReason: "aborted" }], ctx);
  ok(driver.state === "held" && mesh.drained.length === 0, "abort retains confirmed work and enters held");
  mesh.items.push(item("m2"));
  driver.onIncoming();
  ok(host.sent.length === 1, "new traffic cannot auto-replay while held");
  const continuation = context();
  driver.onAgentStart(continuation);
  ok(host.sent.length === 2 && host.sent[1]?.details.ids.join() === "m2", "the next human turn carries held backlog");
  const next = startBatch(driver, host);
  confirm(driver, next);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], continuation);
  ok(mesh.drained.join() === "m1,m2", "the later clean boundary commits retained and continued work once");
}

// An unconfirmed abort retains the same association and a later human provider call can confirm it.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const controller = new AbortController();
  const ctx = context(controller.signal);
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  controller.abort();
  driver.onAgentEnd([{ role: "assistant", stopReason: "aborted" }], ctx);
  ok(mesh.drained.length === 0, "abort before provider confirmation acknowledges nothing");
  const recovery = context();
  driver.onAgentStart(recovery);
  confirm(driver, details);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], recovery);
  ok(mesh.drained.join() === "m1", "late confirmation resolves the retained association without re-dispatch");
}

// Error retention does not race a later overflow event, even across event-loop delays.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const controller = new AbortController();
  const ctx = context(controller.signal);
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  controller.abort();
  driver.onAgentEnd([{ role: "assistant", stopReason: "error" }], ctx);
  await new Promise((resolve) => setTimeout(resolve, 10));
  ok(driver.state === "held" && mesh.drained.length === 0, "an error end retains confirmed work without timer inference");
  driver.onBeforeCompact("overflow", true);
  await tick();
  ok(mesh.drained.length === 0, "a later overflow retry still cannot commit the retained batch");
  const retry = context();
  driver.onAgentStart(retry);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], retry);
  ok(mesh.drained.join() === "m1", "the successful overflow continuation commits once");
}

// A non-overflow provider error may auto-retry after backoff without a before_compact event.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onContext([{ role: "custom", customType: "cotal-inbox", details }]);
  driver.onAgentEnd([{ role: "assistant", stopReason: "error" }], ctx);
  await driver.flushPresence();
  ok(driver.state === "held" && mesh.drained.length === 0, "an error waits without acknowledging before Pi's retry decision");
  const retry = context();
  driver.onAgentStart(retry);
  confirm(driver, details);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], retry);
  ok(mesh.drained.join() === "m1" && driver.state === "idle", "the automatic retry commits only at its later clean boundary");
}

// An unconfirmed error stays held while Pi may still repeat the request itself, before the bounded
// continuation fires (see the bounded-continuation cells below for what happens once it does).
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd([{ role: "assistant", stopReason: "error" }], ctx);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await driver.flushPresence();
  ok(
    driver.state === "held" && mesh.drained.length === 0 && mesh.statuses.at(-1)?.status === "waiting",
    "an error before the wait elapses stays held and visible without time-based acknowledgement",
  );
  driver.requestShutdown();
}

/** A driver that continues a failed turn after `wait` ms, and one failed turn on it. A context of Pi's is idle here
 *  unless a cell says that Pi still goes on by itself. */
const continuing = (mesh: FakeMesh, wait = 40): PiDriver => new PiDriver(mesh as unknown as MeshAgent, 200, undefined, undefined, wait);
const settled = (): ReturnType<typeof context> => Object.assign(context(), { idle: true });
const failedEnd = [{ role: "assistant", stopReason: "error" }];
const cleanEnd = [{ role: "assistant", stopReason: "stop" }];
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const saysGoOn = (sent?: { content: string }): boolean => /Go on where it stopped/.test(sent?.content ?? "");

// Issue #726 acceptance: a non-terminal error with one unconfirmed batch continues without external
// input. Pi's session holds the message by then, so the continuation carries the word to go on.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1", { text: "body m1" })];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd(failedEnd, ctx);
  ok(driver.state === "held" && host.sent.length === 1, "a non-terminal error holds before the bounded continuation fires");
  await pause(120);
  ok(host.sent.length === 2 && host.sent[1]?.details.ids.join() === "m1", "the bounded continuation goes on with the retained batch once the wait is over");
  ok(
    saysGoOn(host.sent[1]) && !host.sent[1]!.content.includes("body m1") && host.sent[0]!.content.includes("body m1"),
    "a message Pi's session holds is not sent a second time",
  );
  // A continuation whose turn ends cleanly commits the retained batch once and returns to idle,
  // exactly as an externally-triggered continuation already does.
  const continuation = settled();
  driver.onAgentStart(continuation);
  confirm(driver, startBatch(driver, host));
  driver.onAgentEnd(cleanEnd, continuation);
  ok(
    mesh.drained.join() === "m1" && driver.state === "idle",
    "a clean bounded continuation commits the retained batch once and returns to idle",
  );
}

// The model takes the message, works, and a later request of the same turn fails. The seat goes on,
// and takes what waits once that turn is through.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1", { text: "body m1" })];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  driver.onToolStart("bash");
  driver.onToolEnd();
  driver.onAgentEnd(failedEnd, ctx);
  mesh.items.push(item("m2", { text: "body m2" }));
  driver.onIncoming();
  ok(driver.state === "held" && host.sent.length === 1, "a turn that fails after its message was taken is held first");
  await pause(120);
  ok(host.sent.length === 2 && saysGoOn(host.sent[1]) && !host.sent[1]!.content.includes("body"), "a turn that fails after its message was taken is continued");
  const continuation = settled();
  driver.onAgentStart(continuation);
  driver.onMessageStart({ role: "custom", customType: "cotal-inbox", details: host.sent[1]!.details });
  ok(host.sent.at(-1)?.details.ids.join() === "m2", "a message that came during the hold goes into the continued turn");
  confirm(driver, startBatch(driver, host));
  driver.onAgentEnd(cleanEnd, continuation);
  ok(mesh.drained.join() === "m1,m2" && driver.state === "idle", "the continued turn commits both messages at its clean end");
}

// Pi repeats most failed requests itself. The driver leaves that to Pi and counts only its own attempts.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh, 80);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd(failedEnd, ctx);
  for (let own = 0; own < 3; own++) {
    await pause(30);
    const repeat = settled();
    driver.onAgentStart(repeat);
    driver.onAgentEnd(failedEnd, repeat);
  }
  ok(host.sent.length === 1, "nothing is sent beside a repeat that Pi makes itself");
  for (let attempt = 0; attempt < 3; attempt++) {
    await pause(160);
    const turn = settled();
    driver.onAgentStart(turn);
    driver.onAgentEnd(failedEnd, turn);
  }
  ok(host.sent.length === 3 && host.sent.slice(1).every(saysGoOn), "Pi's own repeats use up none of the driver's two attempts");
  driver.requestShutdown();
}

// Newer Pi reports itself busy until its last repeat is through, however long it waits in between.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = continuing(mesh, 20);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd(failedEnd, ctx);
  await pause(150);
  ok(host.sent.length === 1, "a Pi that is not idle yet is left to go on by itself");
  ctx.idle = true;
  await pause(100);
  ok(host.sent.length === 2, "the driver goes on once Pi is idle");
  driver.requestShutdown();
}

// A compaction for the failed turn takes longer than a repeat, and Pi goes on itself after it.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh, 30);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd(failedEnd, ctx);
  driver.onBeforeCompact("overflow", true);
  await pause(150);
  ok(host.sent.length === 1, "nothing is sent while Pi compacts for the failed turn");
  await pause(400);
  ok(host.sent.length === 2, "a compaction that led to nothing does not hold the seat for good");
  driver.requestShutdown();
}

// A message steered into the turn that Pi had not taken when it failed is sent with its content,
// after the word to go on with the first.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1", { text: "body m1" })];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  mesh.items.push(item("m2", { text: "body m2" }));
  driver.onIncoming();
  driver.onAgentEnd(failedEnd, ctx);
  await pause(120);
  const sent = host.sent.at(-1);
  ok(
    host.sent.length === 3 && sent?.details.ids.join() === "m2" && saysGoOn(sent) && sent.content.includes("body m2") && !sent.content.includes("body m1"),
    "a message Pi's session does not hold yet is sent in full with the word to go on",
  );
  driver.requestShutdown();
}

// A new session in the same Pi holds nothing of the last one. A reload keeps the session.
for (const replaced of [true, false]) {
  const mesh = new FakeMesh();
  mesh.items = [item("m1", { text: "body m1" })];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd(failedEnd, ctx);
  driver.onSessionShutdown();
  await pause(70);
  ok(host.sent.length === 1, "nothing is sent while Pi changes the session");
  driver.onSessionStart(settled(), replaced);
  await pause(120);
  const sent = host.sent[1]?.content ?? "";
  ok(
    host.sent.length === 2 && sent.includes("body m1") === replaced && saysGoOn(host.sent[1]) === !replaced,
    replaced ? "a session that replaced the failed one gets the message in full" : "a reloaded session is told to go on",
  );
  driver.requestShutdown();
}

// Two messages went into the turn that failed. The session that replaced it gets both.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1", { text: "body m1" })];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const first = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, first);
  mesh.items.push(item("m2", { text: "body m2" }));
  driver.onIncoming();
  confirm(driver, startBatch(driver, host));
  driver.onAgentEnd(failedEnd, ctx);
  driver.onSessionShutdown();
  const next = settled();
  driver.onSessionStart(next, true);
  await pause(120);
  const sent = host.sent[2];
  ok(
    host.sent.length === 3 && sent!.content.includes("body m1") && sent!.content.includes("body m2") && !saysGoOn(sent),
    "a session that replaced the failed one gets every message of the turn in full, once",
  );
  ok(mesh.drained.length === 0 && [...mesh.held].sort().join() === "m1,m2", "none of them counts as done before that session took it");
  driver.onAgentStart(next);
  confirm(driver, startBatch(driver, host));
  driver.onAgentEnd(cleanEnd, next);
  ok(mesh.drained.join() === "m1,m2" && driver.state === "idle" && mesh.held.size === 0, "they are committed at the end of its turn");
}

// The person who stopped the turn and began a new session decides when the agent goes on.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1", { text: "body m1" })];
  const host = new FakeHost();
  const stop = new AbortController();
  const ctx = Object.assign(settled(), { signal: stop.signal });
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  stop.abort();
  driver.onAgentEnd([{ role: "assistant", stopReason: "aborted" }], ctx);
  driver.onSessionShutdown();
  const next = settled();
  driver.onSessionStart(next, true);
  await pause(120);
  ok(host.sent.length === 1 && driver.state === "held", "a stopped turn is not taken up again in a new session by itself");
  driver.onAgentStart(next);
  ok(host.sent.length === 2 && host.sent[1]!.content.includes("body m1") && mesh.drained.length === 0, "the next turn the person starts there carries the message in full");
  confirm(driver, startBatch(driver, host));
  driver.onAgentEnd(cleanEnd, next);
  ok(mesh.drained.join() === "m1" && driver.state === "idle", "and commits it");
}

// A mention in focus is a hint without a message of its own, so the new session needs the hint again.
{
  const mesh = new FakeMesh();
  mesh.attention = "focus";
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  driver.onMentionWake(item("m1", { kind: "channel", channel: "ops", mentionsMe: true }));
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  driver.onAgentEnd(failedEnd, ctx);
  driver.onSessionShutdown();
  driver.onSessionStart(settled(), true);
  await pause(120);
  ok(host.sent.length === 2 && host.sent[1]!.content === host.sent[0]!.content && /@mentioned on #ops/.test(host.sent[1]!.content), "a session that replaced the failed one gets the mention hint again");
  driver.requestShutdown();
}

// Attempts spent: the same failure on every continuation ends in held with a presence and held
// reason naming intervention and the attempt count; fresh input plus onIncoming still cannot send.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd(failedEnd, ctx);
  for (let attempt = 0; attempt < 2; attempt++) {
    await pause(120);
    const retry = settled();
    driver.onAgentStart(retry);
    driver.onAgentEnd(failedEnd, retry);
  }
  await driver.flushPresence();
  ok(driver.state === "held", "attempts spent still ends in a safe held state");
  const heldReason = driver.reason ?? "";
  ok(/2 automatic continuation attempts/.test(heldReason), "the held reason names the spent attempt count");
  ok(/intervention/i.test(heldReason), "the held reason names intervention rather than promising a continuation");
  const lastPresence = mesh.statuses.at(-1);
  ok(
    lastPresence?.status === "waiting" && /intervention/i.test(lastPresence.activity ?? ""),
    "the presence line also names intervention once attempts are spent",
  );
  const sentBeforeFreshInput = host.sent.length;
  mesh.items.push(item("m2"));
  driver.onIncoming();
  await pause(120);
  ok(sentBeforeFreshInput === 3 && host.sent.length === 3, "fresh input cannot dispatch once the continuation budget is spent");
}

// The error Pi reported reaches the person at the terminal, on one bounded line: a turn that fails
// because Pi has no model provider says so there. The held reason goes to the whole space and says
// only that the turn ended with an error.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  const failed = { role: "assistant", stopReason: "error", errorMessage: "Unknown provider:\n  unknown" };
  driver.onAgentStart(ctx);
  driver.onAgentEnd([failed], ctx);
  ok((driver.reason ?? "").startsWith("Pi turn ended with error; "), "a retained turn's held reason says how it ended");
  ok(ctx.notifications.at(-1)?.endsWith(" completes. Pi's error: Unknown provider: unknown"), "the terminal's notice carries Pi's error on one line");
  let last = ctx;
  for (let attempt = 0; attempt < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    last = settled();
    driver.onAgentStart(last);
    driver.onAgentEnd([failed], last);
  }
  await driver.flushPresence();
  ok(
    (driver.reason ?? "").startsWith("Pi turn ended with error after 2 automatic continuation attempts; "),
    "the spent-attempts held reason says how the turn ended",
  );
  ok(last.notifications.at(-1)?.endsWith(" replace the seat. Pi's error: Unknown provider: unknown"), "the last notice carries Pi's error too");
  ok(!JSON.stringify([mesh.statuses, mesh.conditions]).includes("Unknown provider"), "presence holds none of Pi's error");

  const longMesh = new FakeMesh();
  longMesh.items = [item("m1")];
  const long = new PiDriver(longMesh as unknown as MeshAgent, 200);
  const longHost = new FakeHost();
  const longCtx = context();
  long.bind(longHost);
  long.onSessionStart(longCtx);
  startBatch(long, longHost);
  long.onAgentStart(longCtx);
  long.onAgentEnd([{ role: "assistant", stopReason: "error", errorMessage: `\u001b[2J${"x".repeat(5000)}` }], longCtx);
  const notice = longCtx.notifications.at(-1) ?? "";
  ok(
    notice.includes("… (5004 characters)") && notice.includes("\\u001b[2J") && !notice.includes("\u001b"),
    "a long error is bounded, and its control character is escaped rather than reaching the terminal",
  );
  long.requestShutdown();
}

// A message Pi refuses to take holds the delivery. Presence says that, and Pi's words stay at its terminal.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 200);
  driver.bind({ sendMessage() { throw new Error("no model:\n key sk-made-up-4f1c refused at gateway.example.internal:8443"); } });
  driver.onSessionStart(ctx);
  await driver.flushPresence();
  ok(driver.state === "held" && mesh.statuses.at(-1)?.activity === "Pi rejected Cotal dispatch", "a dispatch Pi refuses is held, and presence says only that");
  ok(!JSON.stringify([mesh.statuses, mesh.conditions]).includes("sk-made-up"), "presence holds none of Pi's words");
  ok(ctx.notifications.at(-1) === "Cotal delivery held: Pi rejected Cotal dispatch. Pi's error: no model: key sk-made-up-4f1c refused at gateway.example.internal:8443",
    "the terminal's notice carries them on one line");
  driver.requestShutdown();
}

// A failed turn is relayed as the presence condition observers read for it (SPEC §6), without Pi's
// own error. Without it a failed turn read as plain `waiting` (a held batch) or plain `idle`
// (no batch) everywhere presence is shown. An aborted turn is someone's Stop, not a failure.
{
  const strip = (c: PresenceCondition | null | undefined) => (c ? { code: c.code, source: c.source, message: c.message, since: typeof c.since } : c);
  const failed = { role: "assistant", stopReason: "error", errorMessage: '401 {"error":"key sk-made-up-4f1c of ada@example.com refused at gateway.example.internal:8443","prompt":"tell nobody about the merger"}' };
  const expected = { code: "failed", source: "error", message: "The turn failed.", since: "number" };

  const held = new FakeMesh();
  held.items = [item("m1")];
  const heldHost = new FakeHost();
  const heldCtx = context();
  const heldDriver = new PiDriver(held as unknown as MeshAgent, 200);
  heldDriver.bind(heldHost);
  heldDriver.onSessionStart(heldCtx);
  startBatch(heldDriver, heldHost);
  heldDriver.onAgentStart(heldCtx);
  heldDriver.onAgentEnd([failed], heldCtx);
  await heldDriver.flushPresence();
  assert.deepEqual(held.conditions.map(strip), [expected], "a held failed turn relays exactly one failed condition");
  checks++;
  ok(held.statuses.at(-1)?.status === "waiting", "the held failed turn still reads waiting beside its condition");
  const published = JSON.stringify([held.statuses, held.conditions]);
  ok(["sk-made-up", "ada@example.com", "gateway.example", "8443", "merger"].every((word) => !published.includes(word)),
    "neither holds a word of the provider's answer");
  heldDriver.requestShutdown();

  const bare = new FakeMesh();
  const bareCtx = context();
  const bareDriver = new PiDriver(bare as unknown as MeshAgent, 200);
  bareDriver.bind(new FakeHost());
  bareDriver.onSessionStart(bareCtx);
  bareDriver.onAgentStart(bareCtx);
  bareDriver.onAgentEnd([{ role: "assistant", stopReason: "error" }], bareCtx);
  await bareDriver.flushPresence();
  assert.deepEqual(bare.conditions.map(strip), [expected], "a failed turn with no batch and no error text relays the same condition");
  checks++;
  bareDriver.requestShutdown();

  for (const end of [{ role: "assistant", stopReason: "aborted" }, { role: "assistant", stopReason: "stop" }]) {
    const quiet = new FakeMesh();
    const quietCtx = context();
    const quietDriver = new PiDriver(quiet as unknown as MeshAgent, 200);
    quietDriver.bind(new FakeHost());
    quietDriver.onSessionStart(quietCtx);
    quietDriver.onAgentStart(quietCtx);
    quietDriver.onAgentEnd([end], quietCtx);
    quietCtx.idle = true;
    await quietDriver.flushPresence();
    ok(quiet.conditions.length === 0, `a turn that ended on ${end.stopReason} relays no condition`);
    quietDriver.requestShutdown();
  }
}

// Controls that must not weaken: zero batches still returns to idle on the same error boundary.
{
  const mesh = new FakeMesh();
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 200);
  driver.bind(host);
  driver.onSessionStart(ctx);
  driver.onAgentStart(ctx);
  driver.onAgentEnd([{ role: "assistant", stopReason: "error" }], ctx);
  ok(driver.state === "idle", "an error with zero batches still returns to idle, never a retry");
}

// Pi's extension runner builds a new context for every event, so a turn's start and end never share
// one. A turn with no Cotal batch, aborted by its user or ended on an error, still publishes idle.
for (const stopReason of ["aborted", "error"]) {
  const mesh = new FakeMesh();
  const host = new FakeHost();
  const controller = new AbortController();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 200);
  driver.bind(host);
  driver.onSessionStart(context());
  driver.onAgentStart(context(controller.signal));
  if (stopReason === "aborted") controller.abort();
  const end = context();
  end.idle = true;
  driver.onAgentEnd([{ role: "assistant", stopReason }], end);
  await driver.flushPresence();
  ok(mesh.statuses.at(-1)?.status === "idle", `a ${stopReason} turn with no Cotal batch publishes idle from its own end context`);
}

// Controls that must not weaken: a user abort holds without any automatic retry, even past the
// wait.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const controller = new AbortController();
  const ctx = context(controller.signal);
  ctx.idle = true;
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  controller.abort();
  driver.onAgentEnd([{ role: "assistant", stopReason: "aborted" }], ctx);
  ok(driver.state === "held" && host.sent.length === 1, "an abort holds immediately without a retry");
  await new Promise((resolve) => setTimeout(resolve, 120));
  ok(host.sent.length === 1, "an abort still has not auto-replayed past the wait");
}

// Controls that must not weaken: an external onAgentStart still releases the spent (post-budget)
// held state, exactly as it releases a plain hold.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = settled();
  const driver = continuing(mesh);
  driver.bind(host);
  driver.onSessionStart(ctx);
  startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onAgentEnd([{ role: "assistant", stopReason: "error" }], ctx);
  for (let attempt = 0; attempt < 2; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const retry = settled();
    driver.onAgentStart(retry);
    driver.onAgentEnd([{ role: "assistant", stopReason: "error" }], retry);
  }
  ok(driver.state === "held" && host.sent.length === 3, "the spent state before external intervention is held");
  const rescue = context();
  driver.onAgentStart(rescue);
  ok(driver.state !== "held", "an external onAgentStart releases the spent state exactly as it releases a plain hold");
}

// Managed shutdown is absorbing even when Pi reports late lifecycle events.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  await driver.flushPresence();
  const statusesBefore = mesh.statuses.length;
  driver.requestShutdown();
  driver.onAgentStart(ctx);
  driver.onContext([{ role: "custom", customType: "cotal-inbox", details }]);
  driver.onProviderResponse(200);
  driver.onToolStart("bash");
  driver.onToolEnd();
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  driver.onBeforeCompact("overflow", true);
  await driver.flushPresence();
  ok(ctx.shutdowns === 2, "shutdown reaches both the active context and any late agent start");
  ok(driver.state === "shuttingDown" && mesh.drained.length === 0, "late lifecycle cannot acknowledge or escape shutdown");
  ok(mesh.statuses.length === statusesBefore, "late lifecycle cannot publish presence after shutdown");

  const between = new PiDriver(new FakeMesh() as unknown as MeshAgent);
  between.requestShutdown();
  const replacement = context();
  between.onSessionStart(replacement);
  ok(replacement.shutdowns === 1 && between.state === "shuttingDown", "shutdown between sessions closes the replacement context");
}

// Unknown future stop reasons fail closed until an exact clean stop proves terminality.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  driver.onAgentEnd([{ role: "assistant", stopReason: "future-reason" }], ctx);
  ok(driver.state === "held" && mesh.drained.length === 0, "a non-stop boundary cannot acknowledge confirmed work");
  const continuation = context();
  driver.onAgentStart(continuation);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], continuation);
  ok(mesh.drained.join() === "m1", "an exact later stop resolves an unknown retained boundary");
}

// Known non-overflow terminal reasons commit and keep the headless peer live.
for (const assistant of [
  { role: "assistant", stopReason: "length", usage: { output: 12 } },
  { role: "assistant", stopReason: "toolUse" },
]) {
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  mesh.items.push(item("m2"));
  driver.onAgentEnd([assistant], ctx);
  ok(mesh.drained.join() === "m1", `${assistant.stopReason} commits the confirmed terminal batch`);
  ok(host.sent.length === 2 && host.sent[1]?.details.ids.join() === "m2", `${assistant.stopReason} keeps dispatch live`);
}

// Pi's zero-output length overflow is not terminal and must wait for continuation.
{
  const mesh = new FakeMesh();
  mesh.items = [item("m1")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, details);
  driver.onAgentEnd([{ role: "assistant", stopReason: "length", usage: { output: 0 } }], ctx);
  ok(driver.state === "held" && mesh.drained.length === 0, "zero-output length retains the overflow batch");
  driver.onBeforeCompact("overflow", true);
  const continuation = context();
  driver.onAgentStart(continuation);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], continuation);
  ok(mesh.drained.join() === "m1", "the overflow-length continuation commits at its terminal boundary");
}

// Dispatch-start watchdog holds association and blocks competing delivery; late lifecycle still wins.
{
  const mesh = new FakeMesh();
  mesh.items = [item("slow")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 5);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const details = host.sent[0]!.details;
  // Wait well past the 5ms watchdog so it has reliably FIRED before the assertion — a 10ms wait races
  // the 5ms timer on Windows' coarse (~15ms) granularity, where both round to the same tick.
  await new Promise((resolve) => setTimeout(resolve, 120));
  ok(driver.state === "held" && mesh.drained.length === 0, "watchdog expiry holds without acknowledgement");
  mesh.items.push(item("new"));
  driver.onIncoming();
  ok(host.sent.length === 1, "watchdog hold blocks a competing dispatch");
  driver.onMessageStart({ role: "custom", customType: "cotal-inbox", details });
  confirm(driver, details);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  ok(mesh.drained.join() === "slow", "late lifecycle confirmation remains associated with the original batch");
}

// A steer into a running turn starts after the running tool, so the start watchdog does not hold it.
{
  const mesh = new FakeMesh();
  mesh.items = [item("first")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 5);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const first = startBatch(driver, host);
  driver.onAgentStart(ctx);
  confirm(driver, first);
  driver.onToolStart("bash");
  mesh.items.push(item("steer"));
  driver.onIncoming();
  ok(host.sent.at(-1)?.details.ids.join() === "steer", "a message that arrives during a tool is steered into the run");
  await new Promise((resolve) => setTimeout(resolve, 120));
  ok(driver.state !== "held", "a steer waiting behind a running tool is not held by the start watchdog");
  driver.onToolEnd();
  confirm(driver, startBatch(driver, host));
  mesh.items.push(item("later"));
  driver.onIncoming();
  ok(host.sent.at(-1)?.details.ids.join() === "later", "a later message still steers into the same run");
  confirm(driver, startBatch(driver, host));
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  ok(mesh.drained.join() === "first,steer,later", "the run's terminal boundary commits every steered batch");
}

// Without a provider response hook, a tool start confirms the answered request's batches, so the next
// batch steers in during the run instead of waiting for it to end.
{
  const mesh = new FakeMesh();
  mesh.items = [item("first")];
  const host = new FakeHost();
  const ctx = context();
  const driver = new PiDriver(mesh as unknown as MeshAgent, 20);
  driver.bind(host);
  driver.onSessionStart(ctx);
  const first = startBatch(driver, host);
  driver.onAgentStart(ctx);
  driver.onContext([{ role: "custom", customType: "cotal-inbox", details: first }]);
  mesh.items.push(item("second"));
  driver.onIncoming();
  ok(host.sent.length === 1, "a batch in a request with no answer yet still holds back the next one");
  driver.onToolStart("bash");
  ok(host.sent.at(-1)?.details.ids.join() === "second", "a tool start confirms the answered batch and the next one steers in");
  driver.onToolEnd();
  const second = startBatch(driver, host);
  driver.onContext([{ role: "custom", customType: "cotal-inbox", details: second }]);
  driver.onAgentEnd([{ role: "assistant", stopReason: "stop" }], ctx);
  ok(mesh.drained.join() === "first,second", "the run's terminal boundary commits both batches");
}

// Presence writes complete in callback invocation order despite asynchronous operations.
{
  const mesh = new FakeMesh();
  const driver = new PiDriver(mesh as unknown as MeshAgent);
  const ctx = context();
  driver.bind(new FakeHost());
  driver.onSessionStart(ctx);
  driver.onAgentStart(ctx);
  driver.onToolStart("bash");
  driver.onToolEnd();
  await driver.flushPresence();
  ok(
    mesh.statuses.map(({ status, activity }) => `${status}:${activity ?? ""}`).join("|") ===
      "working:thinking|working:running bash|working:thinking",
    "presence writes preserve lifecycle invocation order",
  );
}

// The session-state carrier follows in-process /resume: each session_start atomically replaces the
// current id, so a later process crash reopens the session the user actually switched to.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-pi-session-state-"));
  const state = join(root, "session.json");
  const previous = process.env.COTAL_PI_SESSION_STATE;
  process.env.COTAL_PI_SESSION_STATE = state;
  persistSessionId("01999999-9999-7999-8999-000000000001");
  ok(JSON.parse(readFileSync(state, "utf8")).sessionId.endsWith("0001"), "session state records the initial Pi session");
  persistSessionId("01999999-9999-7999-8999-000000000002");
  ok(JSON.parse(readFileSync(state, "utf8")).sessionId.endsWith("0002"), "session state follows an in-process Pi /resume");
  persistSessionId("01999999-9999-7999-8999-000000000002", "quit");
  ok(JSON.parse(readFileSync(state, "utf8")).status === "quit", "a deliberate Pi quit is distinguished from a crash");
  if (process.platform !== "win32") ok((statSync(state).mode & 0o077) === 0, "session state is owner-only on POSIX");
  else checks++;
  if (previous === undefined) delete process.env.COTAL_PI_SESSION_STATE;
  else process.env.COTAL_PI_SESSION_STATE = previous;

  const project = join(root, "project");
  const agentDir = join(project, ".cotal", "agents");
  mkdirSync(agentDir, { recursive: true });
  const oldAgentFile = process.env.COTAL_AGENT_FILE;
  const oldName = process.env.COTAL_NAME;
  const oldUid = process.env.COTAL_LIFECYCLE_UID;
  process.env.COTAL_AGENT_FILE = join(agentDir, "legacy.md");
  process.env.COTAL_NAME = "legacy";
  process.env.COTAL_LIFECYCLE_UID = "12345678901234567890123456";
  persistSessionId("01999999-9999-7999-8999-000000000003");
  const derived = join(project, ".cotal", "pi-sessions", "legacy-12345678901234567890123456.json");
  ok(JSON.parse(readFileSync(derived, "utf8")).sessionId.endsWith("0003"), "an already-running pre-upgrade seat derives its lifecycle-keyed session state path");
  if (oldAgentFile === undefined) delete process.env.COTAL_AGENT_FILE; else process.env.COTAL_AGENT_FILE = oldAgentFile;
  if (oldName === undefined) delete process.env.COTAL_NAME; else process.env.COTAL_NAME = oldName;
  if (oldUid === undefined) delete process.env.COTAL_LIFECYCLE_UID; else process.env.COTAL_LIFECYCLE_UID = oldUid;
  rmSync(root, { recursive: true, force: true });
}

// A supervised Pi seat preserves saved trust, but an undecided project is explicitly untrusted for
// this run and leaves both a visible instruction and a prompt-specific manager state record.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-pi-project-trust-"));
  const agentDir = join(root, "pi-agent");
  const state = join(root, "session.json");
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  const previousState = process.env.COTAL_PI_SESSION_STATE;
  const previousError = console.error;
  const diagnostics: string[] = [];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.COTAL_PI_SESSION_STATE = state;
  console.error = (...args: unknown[]) => diagnostics.push(args.map(String).join(" "));
  try {
    ok((await supervisedProjectTrust(project)).trusted === "no", "an undecided supervised project is untrusted for this run");
    const pending = JSON.parse(readFileSync(state, "utf8"));
    ok(
      pending.status === "prompt" && pending.prompt === "Trust project folder?" && pending.cwd === project,
      "an undecided supervised project records the exact native prompt and directory",
    );
    ok(
      diagnostics.some((line) => line.includes("[cotal-pi/trust]") && line.includes(project) && line.includes("Run pi once")),
      "the skipped project resources are visible with foreground trust guidance",
    );

    const trustStore = new ProjectTrustStore(agentDir);
    trustStore.set(project, true);
    diagnostics.length = 0;
    ok((await supervisedProjectTrust(project)).trusted === "undecided", "a saved trusted project remains Pi's decision");
    ok(diagnostics.length === 0, "a saved trust decision emits no skipped-resource notice");
    trustStore.set(project, false);
    diagnostics.length = 0;
    ok((await supervisedProjectTrust(project)).trusted === "undecided", "a saved denied project also remains Pi's decision");
    ok(
      diagnostics.some((line) => line.includes("saved trust decision denies") && line.includes(project)),
      "a saved denial keeps skipped project resources visible",
    );
  } finally {
    console.error = previousError;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    if (previousState === undefined) delete process.env.COTAL_PI_SESSION_STATE;
    else process.env.COTAL_PI_SESSION_STATE = previousState;
    rmSync(root, { recursive: true, force: true });
  }
}

// Extension activation: unrelated operator settings are inert; partial managed control fails loud.
{
  const keys = [
    "COTAL_NAME",
    "COTAL_AGENT_FILE",
    "COTAL_LINK",
    "COTAL_HOME",
    "COTAL_DEFAULT_AGENT",
    "COTAL_CONTROL_SOCKET",
    "COTAL_CONTROL_KEY",
    "COTAL_LAUNCH_MATERIAL",
    "COTAL_SPACE",
    "COTAL_ID",
  ] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.COTAL_HOME = "/tmp/operator-setting";
  process.env.COTAL_DEFAULT_AGENT = "pi";
  await cotalMesh({} as ExtensionAPI);
  checks++;

  process.env.COTAL_NAME = "partial-control";
  process.env.COTAL_CONTROL_SOCKET = join(tmpdir(), "cotal-partial.sock");
  const compatibleApi = {
    sendMessage(): void {},
    registerMessageRenderer(): void {},
    registerTool(): void {},
    on(): void {},
  } as unknown as ExtensionAPI;
  await assert.rejects(() => cotalMesh(compatibleApi), /COTAL_CONTROL_SOCKET is set but no control key could be resolved/);
  checks++;

  // Managed reload has already consumed its launch material. It must bind the existing
  // authenticated runtime, not parse the now deliberately incomplete launch environment.
  const symbol = Symbol.for("cotal.pi.runtimes");
  const root = globalThis as typeof globalThis & { [symbol]?: Map<string, unknown> };
  const previous = root[symbol];
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  let starts = 0;
  const replaced: (boolean | undefined)[] = [];
  const runtime = {
    config: { name: "partial-control", space: "reload-fixture", id: "reload-actor", subscribe: [], allowSubscribe: [], allowPublish: [] },
    mesh: {},
    driver: {
      bind(): void {},
      onSessionStart(_context: unknown, another?: boolean): void { starts++; replaced.push(another); },
    },
  };
  root[symbol] = new Map([["reload-fixture\0reload-actor", runtime]]);
  process.env.COTAL_SPACE = "reload-fixture";
  process.env.COTAL_ID = "reload-actor";
  try {
    await cotalMesh({ ...compatibleApi, on(name: string, handler: (...args: unknown[]) => unknown): void {
      handlers.set(name, handler);
    } } as unknown as ExtensionAPI);
    await handlers.get("session_start")?.({ reason: "reload" }, {
      sessionManager: { getSessionId: () => "reloaded-session", getSessionFile: () => undefined },
    });
    ok(starts === 1, "managed reload rebinds the cached driver after launch material was scrubbed");
    for (const id of ["reloaded-session", "another-session"])
      await handlers.get("session_start")?.({ reason: "resume" }, { sessionManager: { getSessionId: () => id, getSessionFile: () => undefined } });
    ok(starts === 3 && replaced[1] === false, "resuming the session that is open keeps what it holds, so nothing is sent to it a second time");
    ok(replaced[2] === true, "resuming another session sends that one what the last one held");
  } finally {
    if (previous) root[symbol] = previous;
    else delete root[symbol];
    delete process.env.COTAL_SPACE;
    delete process.env.COTAL_ID;
  }
  for (const key of keys) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// buildLaunch keeps contributor model/persona precedence and rejects every unsupported surface.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-pi-launch-"));
  const agentFile = join(root, "agent.md");
  writeFileSync(agentFile, "---\nname: pi-test\nmodel: file/model\n---\nPersona body\n");
  const previousGroq = process.env.GROQ_API_KEY;
  const previousSecret = process.env.UNRELATED_SECRET;
  process.env.GROQ_API_KEY = "groq-test";
  process.env.UNRELATED_SECRET = "must-not-forward";
  try {
    const launch = piConnector.buildLaunch({
      space: "test",
      name: "pi-test",
      model: "flag/model",
      configPath: agentFile,
      workspaceRoot: root,
      cwd: root,
      userAuth: { owner: "owner", actor: "actor", sentinelCredsPath: "/tmp/sentinel", bearerCmd: ["token"] },
    });
    ok(launch.args.includes("flag/model") && !launch.args.includes("file/model"), "spawn model overrides the agent file model");
    const personaFile = launch.args[launch.args.indexOf("--append-system-prompt") + 1]!;
    ok(readFileSync(personaFile, "utf8") === "Persona body" && launch.artifacts?.includes(dirname(personaFile)) === true,
      "the frontmatter-stripped persona is forwarded by a file that the launcher owns");
    // `LaunchSpec.env` is optional on the interface; a managed Pi launch always carries one, so
    // bind it once and assert that, rather than reading through an optional at every cell.
    const env = launch.env;
    assert.ok(env, "a managed Pi launch carries a child env");
    ok(typeof piConnector.eventChannel === "function", "Pi declares the shared event channel for grant minting");
    ok(env.COTAL_EVENTS === "1" && env.COTAL_WORKSPACE_ROOT === root, "managed Pi arms durable events at the stable workspace root");
    assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi" }), /workspaceRoot/);
    checks++;
    const withoutEvents = piConnector.buildLaunch({ space: "test", name: "pi", events: false });
    ok(withoutEvents.env?.COTAL_EVENTS === undefined && withoutEvents.env?.COTAL_WORKSPACE_ROOT === undefined,
      "explicit no-events leaves the event plane unarmed");
    // The user-mode identity is forwarded through the launch material, not the environment: the
    // sentinel creds path and the bearer command are this mode's credential, and a shell the seat
    // runs has no more business holding them than it has holding a creds file.
    ok(
      env.COTAL_OWNER === undefined && env.COTAL_ACTOR === undefined,
      "user-mode identity is NOT in the seat environment",
    );
    ok(
      readLaunchMaterial(env[LAUNCH_MATERIAL_ENV]).userAuth?.owner === "owner",
      "user-mode identity is forwarded through the launch material",
    );
    ok(env.GROQ_API_KEY === "groq-test", "the declared provider key reaches Pi");
    ok(env.UNRELATED_SECRET === undefined, "an unrelated operator variable is withheld");
    ok(!("COTAL_CREDS" in env) && !("COTAL_LIFECYCLE_UID" in env), "ambient per-session COTAL_* is withheld");
    const withFloor = piConnector.buildLaunch({
      space: "test",
      name: "pi-test",
      configPath: agentFile,
      workspaceRoot: root,
      lifecycleUid: "life",
      backfillFloor: 42,
      events: false,
    });
    ok(withFloor.env?.COTAL_BACKFILL_FLOOR === "42", "backfill floor forwarded");
    ok(!("COTAL_BACKFILL_FLOOR" in env), "no floor requested means no floor in the child env");
    ok(Boolean(launch.control?.path && launch.control.token), "managed Pi launches expose cooperative control");
    const freshSessionAt = launch.args.indexOf("--session-id");
    ok(
      freshSessionAt >= 0 && /^[0-9a-f-]{36}$/.test(launch.args[freshSessionAt + 1] ?? "") &&
        env.COTAL_PI_EXPECTED_SESSION === launch.args[freshSessionAt + 1],
      "a fresh managed Pi seat gets an exact recoverable session id before its first turn",
    );
    ok(env.COTAL_PI_FRESH_SESSION === "1", "fresh managed Pi seat carries explicit native freshness marker");
    ok(env.COTAL_PI_SUPERVISED_CWD === root, "managed Pi marks its authorized cwd for native project-trust handling");
    ok(env.COTAL_SEAT_CWD === root && withoutEvents.env?.COTAL_SEAT_CWD === undefined, "the folder a managed Pi seat starts in rides too, and a launch without one names none");
    ok(
      typeof launch.sessionStatePath === "string" && env.COTAL_PI_SESSION_STATE === launch.sessionStatePath,
      "managed Pi launch env carries the exact session-state path",
    );
    ok(launch.args.some((arg) => arg.endsWith("spawn-entry.js")), "managed Pi launches use the dedicated bundled entry");
    rmSync(dirname(personaFile), { recursive: true, force: true });

    assert.throws(
      () => piConnector.buildLaunch({ space: "test", name: "pi", events: false, creds: "creds", userAuth: { owner: "o", actor: "a", sentinelCredsPath: "s", bearerCmd: ["b"] } }),
      /mutually exclusive/,
    );
    ok(piConnector.supportsResume === true, "Pi declares operator fork-resume support");
    for (const resume of ["--help", "-v", "-"]) {
      assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", resume, events: false }), /session id cannot start with '-'/);
      checks++;
    }
    const stateBeforePreview = join(root, ".cotal", "pi-sessions", "preview-life.json");
    mkdirSync(dirname(stateBeforePreview), { recursive: true });
    writeFileSync(stateBeforePreview, "keep this session");
    const preview = piConnector.buildLaunch({ space: "test", name: "preview", lifecycleUid: "life", workspaceRoot: root, events: false, validateOnly: true });
    ok(!preview.artifacts?.length && readFileSync(stateBeforePreview, "utf8") === "keep this session", "validation creates no artifacts and preserves existing session state");
    ok(piConnector.supportsSessionContinuation === true, "Pi declares exact-session crash continuation support");
    ok(piConnector.supportsSleep === true, "Pi declares sleep support");
    const forked = piConnector.buildLaunch({ space: "test", name: "pi", resume: "session weird;$(nope)", events: false });
    const forkAt = forked.args.indexOf("--fork");
    ok(forkAt >= 0 && forked.args[forkAt + 1] === "session weird;$(nope)", "Pi resume renders one opaque --fork argv token");
    ok(!forked.args.includes("--session-id"), "Pi fork resume never reuses the source session id");
    ok(forked.env?.COTAL_PI_FRESH_SESSION === undefined, "Pi fork never claims a fresh managed native session");
    const continued = piConnector.buildLaunch({ space: "test", name: "pi", continueSession: "session-current", events: false });
    const sessionAt = continued.args.indexOf("--session-id");
    ok(sessionAt >= 0 && continued.args[sessionAt + 1] === "session-current", "Pi crash recovery reopens the exact current session id");
    ok(!continued.args.includes("--fork"), "Pi crash continuation never forks the session again");
    ok(continued.env?.COTAL_PI_FRESH_SESSION === undefined, "Pi crash continuation never claims a fresh managed native session");
    assert.throws(
      () => piConnector.buildLaunch({ space: "test", name: "pi", resume: "source", continueSession: "current" }),
      /mutually exclusive/,
    );
    checks += 6;
    // A variant is pi's thinking level, rendered as `--thinking` beside `--model`. A `:<level>`
    // suffix would name another model when the id has a colon, as this OpenRouter id does.
    ok(piConnector.supportsModelVariant === true, "Pi declares model variant support");
    const colonId = "openrouter/anthropic/claude-opus-4.6:batch";
    const thinking = piConnector.buildLaunch({ space: "test", name: "pi", model: colonId, variant: "high", prompt: "go", events: false });
    ok(
      thinking.args.slice(-5).join(" ") === `--model ${colonId} --thinking high go` && thinking.env?.COTAL_VARIANT === "high",
      "a variant renders --thinking after the model, which stays as given, and labels the seat",
    );
    ok(!thinking.args.some((arg) => arg.endsWith(":high")), "a variant never becomes a model suffix");
    for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
      const args = piConnector.buildLaunch({ space: "test", name: "pi", variant: level, events: false }).args;
      ok(args.at(-2) === "--thinking" && args.at(-1) === level, `pi's ${level} level renders as --thinking ${level}`);
    }
    // pi applies `--thinking` over a session's saved level, as `--model` over its saved model, so a
    // restarted or resumed seat runs the level it was launched with.
    for (const session of [{ resume: "source" }, { continueSession: "current" }, { reopenSession: "current" }]) {
      const args = piConnector.buildLaunch({ space: "test", name: "pi", ...session, variant: "high", events: false }).args;
      ok(args.at(-2) === "--thinking" && args.at(-1) === "high", `a ${Object.keys(session)[0]} launch passes its level again`);
    }
    const plain = piConnector.buildLaunch({ space: "test", name: "pi", model: "flag/model", events: false });
    ok(!plain.args.includes("--thinking") && plain.env?.COTAL_VARIANT === undefined, "no variant renders no --thinking and no label");
    for (const variant of ["turbo", "HIGH", ""]) {
      assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", variant, events: false }), /is not one pi takes \(off, minimal, low, medium, high, xhigh, max\)/);
      checks++;
    }
    assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", mcpServers: { x: { command: "x" } } }), /MCP/);
    assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", launchOptions: { offline: true } }), /launch options/);
    // `--prompt` is Pi's positional initial message: delivered as the LAST argument (Pi's parser
    // takes any bare argument as a message, so it must follow every value-taking flag), and a
    // prompt Pi would misread (empty, an option, a file reference) refuses the launch.
    const prompted = piConnector.buildLaunch({ space: "test", name: "pi", model: "flag/model", prompt: "  say hello  ", events: false });
    ok(prompted.args[prompted.args.length - 1] === "say hello", "the initial prompt is Pi's last positional argument, trimmed");
    ok(prompted.args.indexOf("--model") === prompted.args.length - 3, "the prompt follows the value-taking flags");
    assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", prompt: "   ", events: false }), /empty/);
    assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", prompt: "-p run", events: false }), /cannot start with/);
    assert.throws(() => piConnector.buildLaunch({ space: "test", name: "pi", prompt: "@notes.md summarize", events: false }), /cannot start with/);
    const unprompted = piConnector.buildLaunch({ space: "test", name: "pi", model: "flag/model", events: false }).args;
    ok(unprompted[unprompted.length - 1] === "flag/model", "no prompt, no positional argument: the last argument is still the model value");
    ok(
      piConnector.buildLaunch({ space: "test", name: "pi", events: false }).env?.COTAL_PI_SUPERVISED_CWD === undefined,
      "a foreground Pi launch keeps the native interactive project-trust flow",
    );
    checks += 11;
  } finally {
    if (previousGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previousGroq;
    if (previousSecret === undefined) delete process.env.UNRELATED_SECRET;
    else process.env.UNRELATED_SECRET = previousSecret;
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`pi smoke: ${checks} checks passed`);
