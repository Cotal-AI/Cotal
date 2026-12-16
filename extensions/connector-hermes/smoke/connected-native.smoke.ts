import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { NativeLane } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { enableConnectedPlugin, writeConnectedOptIn } from "../src/connected-setup.js";
import { connectedStore } from "../src/connected-store.js";
import { hermesNative } from "../src/native.js";
import { createHermesMapper } from "../src/agui-map.js";

const { check, finish } = createSuite();
const mapper = createHermesMapper({ threadId: "fixture", mintRunId: () => "run" });
mapper({ harness: { k: "start", rid: "1", key: "turn", ts: 1 } });
const user = mapper({ harness: { k: "user", rid: "2", key: "turn", ts: 1, content: "person message" } });
const reply = mapper({ harness: { k: "assistant", rid: "3", key: "turn", ts: 2, content: "Hermes reply" } });
const end = mapper({ harness: { k: "done", rid: "4", key: "turn", ts: 2, outcome: "success" } });
check("completed connected turns publish paired user and assistant messages", user?.events.some((event) => event.type === "RUN_STARTED") === true &&
  user.events.some((event) => event.type === "TEXT_MESSAGE_START" && event.role === "user") &&
  reply?.events.some((event) => event.type === "TEXT_MESSAGE_START" && event.role === "assistant") === true &&
  end?.events.some((event) => event.type === "RUN_FINISHED") === true);
const withheld = createHermesMapper({ threadId: "fixture", mintRunId: () => "run", withholdText: true });
withheld({ harness: { k: "start", rid: "1", key: "turn", ts: 1 } });
const privateUser = withheld({ harness: { k: "user", rid: "2", key: "turn", ts: 1, content: "withheld-user" } });
const privateReply = withheld({ harness: { k: "assistant", rid: "3", key: "turn", ts: 2, content: "withheld-reply" } });
const privateEnd = withheld({ harness: { k: "done", rid: "4", key: "turn", ts: 2, outcome: "success" } });
check("withheld policy retains run status without message text", privateUser?.events.some((event) => event.type === "RUN_STARTED") === true &&
  privateEnd?.events.some((event) => event.type === "RUN_FINISHED") === true && !JSON.stringify([privateUser, privateReply, privateEnd]).includes("withheld-"));
const original = "# Keep this setting\nmodel: example # Keep inline\nplugins:\n  enabled:\n    - existing # Keep plugin\n  entries: {}\n";
const home = mkdtempSync(join(tmpdir(), "hermes-connected-"));
const fixture = new DatabaseSync(join(home, "state.db"));
try {
  const config = join(home, "config.yaml");
  writeFileSync(config, original);
  writeConnectedOptIn(config, original);
  const optedIn = readFileSync(config, "utf8");
  check("setup preserves bytes outside the plugin opt-in", optedIn.includes("    - cotal-connected\n") && optedIn.replace("    - cotal-connected\n", "") === original);
  check("setup opt-in is idempotent", enableConnectedPlugin(optedIn) === optedIn);
  fixture.exec(`CREATE TABLE sessions (id TEXT, source TEXT, session_key TEXT, cwd TEXT, title TEXT, started_at REAL, archived INTEGER, rewind_count INTEGER);
    CREATE TABLE gateway_routing (session_key TEXT, entry_json TEXT);
    CREATE TABLE messages (id INTEGER, session_id TEXT, role TEXT, content TEXT, timestamp REAL, active INTEGER);
    INSERT INTO sessions VALUES ('original', 'fixture', 'chat', '/fixture', 'Existing chat', 42, 0, 0),
      ('sibling', 'fixture', 'other', '/fixture', 'Other chat', 42, 0, 0), ('operator', 'cotal', 'operator', '/fixture', 'Operator', 42, 0, 0);
    INSERT INTO gateway_routing VALUES ('chat', '{"session_id":"original"}'), ('other', '{"session_id":"sibling"}'), ('operator', '{"session_id":"operator"}');
    INSERT INTO messages VALUES (1, 'original', 'user', 'existing marker', 42, 1), (2, 'sibling', 'user', 'foreign marker', 42, 1);`);
  const store = connectedStore(home);
  try {
    const dispatcher = hermesNative(() => ({ ask: (request, args) => store.ask("original", request, args) }), { connected: true });
    const lane = new NativeLane();
    lane.bindRuntime({ id: "connected", startedAt: 1 });
    lane.attach(dispatcher, true);
    const read = (kind: "catalog" | "sessions" | "history", resourceId?: string) => lane.read({ runtimeId: "connected", kind, ...(resourceId ? { resourceId } : {}) } as Parameters<NativeLane["read"]>[0],
      { deadlineMs: 30_000, receivedAt: performance.now() }, { self: false, caller: "owner.web", envelopeId: "fixture", runtimeId: "connected" });
    const catalog = await read("catalog");
    check("catalog offers only sessions and history and neither is writable", catalog.ok && JSON.stringify(catalog.data.items) === JSON.stringify([
      { kind: "sessions", writable: false }, { kind: "history", writable: false },
    ]));
    const sessions = await read("sessions");
    const row = sessions.ok && sessions.data.kind === "sessions" ? sessions.data.items[0] : undefined;
    check("owner gets only the bound native chat and an opaque ID", sessions.ok && sessions.data.items.length === 1 && row?.title === "Existing chat" && row.id !== "original");
    const history = row && await read("history", row.id);
    check("the existing chat's transcript excludes the sibling", !!history && history.ok && history.data.kind === "history" && history.data.items.length === 1 && history.data.items[0]?.text === "existing marker");
    const foreign = await read("history", "a".repeat(43));
    check("a foreign row is refused", !foreign.ok);
    check("synthetic operator session is excluded", (() => { try { store.current("operator"); return false; } catch { return true; } })());
    fixture.exec(`UPDATE gateway_routing SET entry_json = '{"session_id":"sibling"}' WHERE session_key = 'chat'`);
    const moved = await read("sessions");
    check("routing to a different session does not switch the connection", !moved.ok);
  } finally { store.close(); }
} finally {
  fixture.close();
  rmSync(home, { recursive: true, force: true });
}
finish();
