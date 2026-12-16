import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeLane } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { enableConnectedPlugin, writeConnectedOptIn } from "../src/connected-setup.js";
import { hermesNative } from "../src/native.js";
import { createHermesMapper } from "../src/agui-map.js";

const { check, finish } = createSuite();
const eventsOf = (result: ReturnType<ReturnType<typeof createHermesMapper>>) => result && "events" in result ? result.events : [];
const mapper = createHermesMapper({ threadId: "fixture", mintRunId: () => "run" });
mapper({ harness: { k: "start", rid: "1", key: "turn", ts: 1 } });
const user = eventsOf(mapper({ harness: { k: "user", rid: "2", key: "turn", ts: 1, content: "person message" } }));
const reply = eventsOf(mapper({ harness: { k: "assistant", rid: "3", key: "turn", ts: 2, content: "Hermes reply" } }));
const end = eventsOf(mapper({ harness: { k: "done", rid: "4", key: "turn", ts: 2, outcome: "success" } }));
check("completed connected turns publish paired user and assistant messages", user.some((event) => event.type === "RUN_STARTED") &&
  user.some((event) => event.type === "TEXT_MESSAGE_START" && event.role === "user") &&
  reply.some((event) => event.type === "TEXT_MESSAGE_START" && event.role === "assistant") &&
  end.some((event) => event.type === "RUN_FINISHED"));
const withheld = createHermesMapper({ threadId: "fixture", mintRunId: () => "run", withholdText: true });
withheld({ harness: { k: "start", rid: "1", key: "turn", ts: 1 } });
const privateUser = withheld({ harness: { k: "user", rid: "2", key: "turn", ts: 1, content: "withheld-user" } });
const privateReply = withheld({ harness: { k: "assistant", rid: "3", key: "turn", ts: 2, content: "withheld-reply" } });
const privateEnd = withheld({ harness: { k: "done", rid: "4", key: "turn", ts: 2, outcome: "success" } });
check("withheld policy retains run status without message text", eventsOf(privateUser).some((event) => event.type === "RUN_STARTED") &&
  eventsOf(privateEnd).some((event) => event.type === "RUN_FINISHED") && !JSON.stringify([privateUser, privateReply, privateEnd]).includes("withheld-"));
const original = "# Keep this setting\nmodel: example # Keep inline\nplugins:\n  enabled:\n    - existing # Keep plugin\n  entries: {}\n";
const home = mkdtempSync(join(tmpdir(), "hermes-connected-"));
try {
  const config = join(home, "config.yaml");
  writeFileSync(config, original);
  writeConnectedOptIn(config, original);
  const optedIn = readFileSync(config, "utf8");
  check("setup preserves bytes outside the plugin opt-in", optedIn.includes("    - cotal-connected\n") && optedIn.replace("    - cotal-connected\n", "") === original);
  check("setup opt-in is idempotent", enableConnectedPlugin(optedIn) === optedIn);
  let bound = true;
  const dispatcher = hermesNative(() => ({ async ask(request, args) {
    if (request !== "native" || !bound) throw new Error("fixture native routing no longer matches");
    if (args?.kind === "sessions") return { rows: [{ key: "original", title: "Existing chat", current: true, updatedAt: 42 }] };
    if (args?.kind !== "history" || args.key !== "original") throw new Error("fixture was asked for another session");
    return { total: 1, version: "fixture-version", rows: [{ key: "1", text: "existing marker", role: "user", at: 42 }] };
  } }), { connected: true });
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
  bound = false;
  const moved = await read("sessions");
  check("routing to a different session does not switch the connection", !moved.ok);
} finally {
  rmSync(home, { recursive: true, force: true });
}
finish();
