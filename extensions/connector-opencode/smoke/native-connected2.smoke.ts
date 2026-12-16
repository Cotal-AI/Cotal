/**
 * Native controls of an OpenCode chat the person opened themselves (native-connected2.ts), with no
 * broker: the native lane over the connected dispatcher, against a stand-in for the plugin context
 * OpenCode 2.4.3 hands the connected plugin. The stand-in throws on any call the dispatcher must
 * never make, so a config read, an MCP write, a credential call or a plugin update fails the suite.
 *
 * Covered: the catalog names only the context-backed kinds; checkpoints, tasks, settings, accounts
 * and limits are not served, and hooks do not apply (both unimplemented). Sessions list the chat's own session first with
 * rename, a saved one with archive, a running one with archive locked, an archived one with unarchive,
 * all in the chat's directory. Rename sends one `session.update` with the title for the chat's own
 * session and refuses an empty title; archive and unarchive send one `session.update` for that session
 * only; the own session, a running session and a row already in that state are refused before
 * anything is written. The agent itself is refused (owner only). History of the chat's own session
 * comes from `session.context` and says so when it starts at a compaction; another session's history
 * is refused. extensions (plugins and skills) and rules are read-only; mcp offers only Sign in, locked
 * with the reason a Manager seat gives a placement with no private credential store, and refused.
 * Other actions are unimplemented.
 *
 * Run: tsx extensions/connector-opencode/smoke/native-connected2.smoke.ts
 */
import { AGENT_CONTRACTS, nativeRowDefect, type NativeControlsOutput } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { NativeLane } from "../../connector-core/dist/native-lane.js";
import { connectedOpenCodeNative, type ConnectedOpenCode } from "../src/native-connected2.js";

const { check, finish } = createSuite();
const DIR = "/home/someone/work";
const OWN = "ses_own0000000000000000000a", SAVED = "ses_saved00000000000000000b", RUNNING = "ses_run000000000000000000c", ARCHIVED = "ses_arch00000000000000000d";
const at = (n: number) => 1_765_000_000_000 + n;
const session = (id: string, title: string, time: Record<string, number>) => ({ id, title, time: { created: at(0), updated: at(1), ...time }, location: { directory: DIR }, permissions: id === OWN ? [{ action: "bash", resource: "*", effect: "ask" }] : undefined });
const store = new Map<string, ReturnType<typeof session>>([
  [OWN, session(OWN, "My chat", {})],
  [SAVED, session(SAVED, "Saved one", { idle: at(5) })],
  [RUNNING, session(RUNNING, "Running one", { idle: at(1), busy: at(9) })],
  [ARCHIVED, session(ARCHIVED, "Old one", { archived: at(3) })],
]);
let compacted = false;
const calls: { call: string; input: unknown }[] = [];
const writes = () => calls.filter((c) => c.call === "session.update");
const fake: ConnectedOpenCode & Record<string, unknown> = {
  session: {
    async get(input) { calls.push({ call: "session.get", input }); const s = store.get(input.sessionID); if (!s) throw new Error("not found"); return structuredClone(s); },
    async list(input) {
      calls.push({ call: "session.list", input });
      return { data: [...store.values()].filter((s) => s.location.directory === input.directory && ("archived" in s.time) === input.archived).map((s) => structuredClone(s)), cursor: {} };
    },
    async context(input) {
      calls.push({ call: "session.context", input });
      return [
        ...(compacted ? [{ id: "msg_0001", type: "compaction", time: { created: at(1) } }] : []),
        { id: "msg_0002", type: "user", text: "Hello", time: { created: at(2) } },
        { id: "msg_0003", type: "assistant", content: [{ type: "text", text: "Hi there" }], time: { created: at(3) } },
      ];
    },
    async update(input) {
      calls.push({ call: "session.update", input });
      const s = store.get(input.sessionID)!;
      if (input.title !== undefined) s.title = input.title;
      if (input.archived === true) (s.time as Record<string, number>).archived = at(20);
      if (input.archived === false) delete (s.time as Record<string, number>).archived;
      return undefined;
    },
  },
  mcp: { async list(input) { calls.push({ call: "mcp.list", input }); return { location: { directory: DIR }, data: [{ name: "github", status: { status: "connected" } }, { name: "linear", status: { status: "needs_auth" }, integrationID: "mcp_0123456789abcdef" }] }; } },
  plugin: { async list(input) { calls.push({ call: "plugin.list", input }); return { location: { directory: DIR }, data: [{ id: "cotal", source: { type: "local" }, state: { status: "active" } }] }; } },
  skill: { async list(input) { calls.push({ call: "skill.list", input }); return { location: { directory: DIR }, data: [{ id: "review", name: "review", path: "/x/SKILL.md", content: "x" }] }; } },
};
// Any call outside the context the dispatcher may use fails loudly.
const forbidden = ["config", "credential", "integration"];
for (const name of forbidden) Object.defineProperty(fake, name, { get() { calls.push({ call: `${name}.*`, input: undefined }); throw new Error(`${name} must not be touched`); } });

const lane = new NativeLane({ warn: () => {} });
lane.bindRuntime({ id: "rt-oc", startedAt: 1 });
lane.attach(connectedOpenCodeNative(fake, OWN, DIR), true);
const caller = { self: false, caller: "owner.web.uid", envelopeId: "env", runtimeId: "rt-oc" };
const budget = () => ({ deadlineMs: 30_000, receivedAt: performance.now() });
const read = (kind: string, extra: Record<string, unknown> = {}) => lane.read({ runtimeId: "rt-oc", kind, ...extra } as never, budget(), caller);
let n = 0;
const act = (revision: string, action: string, resourceId: string, args: Record<string, unknown> = {}, self = false) =>
  lane.act({ runtimeId: "rt-oc", revision, key: `oc-connected-key-${String(++n).padStart(4, "0")}`, action, resourceId, args } as never, budget(), { ...caller, self, envelopeId: `env-${n}` });
type Sessions = Extract<NativeControlsOutput, { kind: "sessions" }>;
const sessions = async () => ((await read("sessions")) as { ok: true; data: Sessions }).data;
const refused = (r: Awaited<ReturnType<typeof act>>) => !r.ok || r.data.state.status === "refused";

{
  const cat = await read("catalog");
  const items = cat.ok ? (cat.data as { items: { kind: string; writable: boolean }[] }).items : [];
  // mcp lists Sign in, locked, as the Manager seat does for a placement with no private credential store.
  check("the catalog names the context-backed kinds only, sessions and mcp writable",
    JSON.stringify(items) === JSON.stringify(["mcp", "extensions", "sessions", "history", "rules"].map((kind) => ({ kind, writable: kind === "sessions" || kind === "mcp" }))), items);
  for (const kind of ["checkpoints", "tasks", "settings", "accounts", "limits", "hooks"]) {
    const r = await read(kind);
    check(`${kind} is ${kind === "hooks" ? "not applicable" : "not served"} for a connected chat`, !r.ok && r.code === "unimplemented", r);
  }
}
{
  const page = await sessions();
  const items = page.items;
  const by = (t: string) => items.find((x) => x.title === t);
  check("sessions: own first with rename, saved with archive, running with archive locked, archived with unarchive; rows pass the schema",
    AGENT_CONTRACTS["native-controls"].output.validate(page) && items.every((x) => !nativeRowDefect("sessions", x)) && items[0]?.current === true
    && items[0]?.actions[0]?.action === "session-rename" && by("Saved one")?.actions[0]?.action === "session-archive" && by("Saved one")?.actions[0]?.availability === "enabled"
    && by("Running one")?.actions[0]?.availability === "locked" && by("Old one")?.actions[0]?.action === "session-unarchive", items);
  check("sessions list only root sessions of the chat's directory, newest first",
    calls.filter((c) => c.call === "session.list").every((c) => { const i = c.input as Record<string, unknown>; return i.directory === DIR && i.parentID === null && i.order === "desc"; }), calls);
}
{
  const page = await sessions();
  const own = page.items.find((x) => x.current)!;
  const empty = await act(page.revision, "session-rename", own.id, { title: "  " });
  check("rename: an empty title is refused before anything is written", refused(empty) && writes().length === 0, empty);
  const renamed = await act(page.revision, "session-rename", own.id, { title: "New name" });
  check("rename: one session.update with the title for the chat's own session",
    renamed.ok && renamed.data.state.status === "applied" && writes().length === 1 && JSON.stringify(writes()[0]!.input) === JSON.stringify({ sessionID: OWN, title: "New name" }), { renamed, w: writes() });
  const p2 = await sessions();
  const otherRename = await act(p2.revision, "session-rename", p2.items.find((x) => x.title === "Saved one")!.id, { title: "x" });
  check("rename of another session is refused", refused(otherRename) && writes().length === 1, otherRename);
}
{
  const page = await sessions();
  const before = writes().length;
  const archived = await act(page.revision, "session-archive", page.items.find((x) => x.title === "Saved one")!.id);
  check("archive: one session.update with archived for that session only",
    archived.ok && archived.data.state.status === "applied" && writes().length === before + 1 && JSON.stringify(writes().at(-1)!.input) === JSON.stringify({ sessionID: SAVED, archived: true }), { archived, w: writes() });
  const p2 = await sessions();
  const own = await act(p2.revision, "session-archive", p2.items.find((x) => x.current)!.id);
  const busy = await act(p2.revision, "session-archive", p2.items.find((x) => x.title === "Running one")!.id);
  const again = await act(p2.revision, "session-unarchive", p2.items.find((x) => x.title === "New name")!.id);
  check("archive: the chat's own session, a running session and a row in the wrong state are refused before anything is written",
    [own, busy, again].every(refused) && writes().length === before + 1, { own, busy, again });
  const p3 = await sessions();
  const un = await act(p3.revision, "session-unarchive", p3.items.find((x) => x.title === "Old one")!.id);
  check("unarchive: one session.update for that session", un.ok && un.data.state.status === "applied" && JSON.stringify(writes().at(-1)!.input) === JSON.stringify({ sessionID: ARCHIVED, archived: false }), un);
  const p4 = await sessions();
  const count = writes().length;
  const self = await act(p4.revision, "session-archive", p4.items.find((x) => x.title === "Saved one")!.id, {}, true);
  const selfRename = await act(p4.revision, "session-rename", p4.items.find((x) => x.current)!.id, { title: "x" }, true);
  check("the agent itself is refused permission-denied, and nothing is written",
    !self.ok && self.code === "permission-denied" && !selfRename.ok && selfRename.code === "permission-denied" && writes().length === count, { self, selfRename });
  for (const action of ["setting-set", "mcp-disable", "mcp-remove", "checkpoint-restore", "task-stop", "rule-remove", "extension-install", "account-sign-out"]) {
    const r = await act(p4.revision, action, p4.items[0]!.id);
    check(`${action} is unimplemented for a connected chat`, !r.ok && r.code === "unimplemented" && writes().length === count, r);
  }
}
{
  const page = await sessions();
  const own = page.items.find((x) => x.current)!;
  const hist = await read("history", { resourceId: own.id });
  const rows = hist.ok ? (hist.data as { items: { role: string; text: string }[] }).items : [];
  check("history of the chat's own session comes from session.context, user then assistant",
    hist.ok && rows.map((r) => r.role).join(",") === "user,assistant" && rows[0]?.text === "Hello" && calls.some((c) => c.call === "session.context"), hist);
  compacted = true;
  const p2 = await sessions();
  const after = await read("history", { resourceId: p2.items.find((x) => x.current)!.id });
  const first = after.ok ? (after.data as { items: { role: string; text: string }[] }).items[0] : undefined;
  check("history that starts at a compaction says so in its first row", first?.role === "system" && /compacted/i.test(first.text), after);
  const other = await read("history", { resourceId: p2.items.find((x) => x.title === "Saved one")!.id });
  check("history of another session is not read", !other.ok, other);
}
for (const kind of ["extensions", "rules"]) {
  const r = await read(kind);
  const items = r.ok ? (r.data as { items: { actions: unknown[] }[] }).items : [];
  check(`${kind}: served read-only, every row passes the schema and offers no action`,
    r.ok && items.length > 0 && items.every((x) => x.actions.length === 0 && !nativeRowDefect(kind as never, x as never)), r);
}
{
  const r = await read("mcp");
  type Offer = { action: string; availability: string; reason?: string };
  const items = r.ok ? (r.data as { revision: string; items: { id: string; title: string; actions: Offer[] }[] }).items : [];
  const github = items.find((x) => x.title === "github"), linear = items.find((x) => x.title === "linear");
  check("mcp: rows pass the schema; a connected server offers nothing; one that needs sign-in shows only Sign in, locked with the placement reason",
    r.ok && items.every((x) => !nativeRowDefect("mcp", x as never)) && github?.actions.length === 0 && linear?.actions.length === 1
    && linear.actions[0]?.action === "mcp-sign-in" && linear.actions[0].availability === "locked" && /private credential store/.test(linear.actions[0].reason ?? ""), items);
  const count = writes().length;
  const signIn = await act((r as { ok: true; data: { revision: string } }).data.revision, "mcp-sign-in", linear!.id);
  check("mcp: Sign in is refused as locked, and nothing is written", refused(signIn) && writes().length === count, signIn);
}
{
  const ext = await read("extensions");
  const items = ext.ok ? (ext.data as { items: { category: string }[] }).items : [];
  check("extensions lists the plugins and the skills", items.some((x) => x.category === "plugin") && items.some((x) => x.category === "skill"), items);
}
check("plugin, skill and MCP reads name the chat's directory", calls.filter((c) => ["mcp.list", "plugin.list", "skill.list"].includes(c.call)).every((c) => JSON.stringify(c.input) === JSON.stringify({ location: { directory: DIR } })));
check("no config, credential or integration call was made", calls.every((c) => !forbidden.some((f) => c.call.startsWith(`${f}.`))), [...new Set(calls.map((c) => c.call))]);
finish();
