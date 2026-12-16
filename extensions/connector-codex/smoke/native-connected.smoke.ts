/**
 * Native controls of a personal Codex conversation the person opened themselves (native-connected.ts),
 * with no broker: the native lane over the connected dispatcher, against a stand-in for the second
 * `codex app-server` that answers from Codex's store as codex-cli 0.172.0 was measured to
 * (fixtures/native-0.172.json).
 *
 * Covered: the catalog names only the store-backed kinds, and only sessions writable; mcp, extensions,
 * tasks and hooks are not served, and neither plugin/installed nor skills/list is ever sent. Sessions list the conversation's own session first with no action, an other
 * saved session with archive, a running one with archive locked, an archived one with unarchive.
 * Archive and unarchive send `thread/archive` / `thread/unarchive` for that session only and read
 * applied on Codex's answer; Codex's error answer is refused; the own session, a wrong list and a
 * running session are refused before Codex is asked; the connected conversation's own session offers
 * neither and is refused; the agent itself is refused (owner only: the endpoint declares the native
 * commands `authorities: ["owner"]`, and the lane refuses the agent's own calls). A rename is
 * unimplemented. Only the allowed
 * reads and writes reach Codex, and `account/read` never refreshes a token.
 *
 * Run: tsx extensions/connector-codex/smoke/native-connected.smoke.ts
 */
import { readFileSync } from "node:fs";
import { AGENT_CONTRACTS, nativeRowDefect, type NativeControlsOutput } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { NativeLane } from "../../connector-core/dist/native-lane.js";
import { CONNECTED_READS, CONNECTED_WRITES, connectedCodexNative } from "../src/native-connected.js";

const { check, finish } = createSuite();
const fixtures = JSON.parse(readFileSync(new URL("./fixtures/native-0.172.json", import.meta.url), "utf8")) as Record<string, unknown>;
const THREAD = "01a230b4-ed6e-7782-b257-2ece1cccda41";
const CWD = "/home/someone/work";
const SAVED = "01a230c0-0000-7000-8000-00000000bbbb", RUNNING = "01a230c0-0000-7000-8000-00000000cccc";
const archivedTemplate = (structuredClone(fixtures["thread/list archived"]) as { data: Record<string, unknown>[] }).data[0]!;
const ARCHIVED = archivedTemplate.id as string;

class Refusal extends Error {}
const calls: { method: string; params: Record<string, unknown> }[] = [];
let writeAnswer: "ok" | "refuse" = "ok";
const fake = {
  async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    calls.push({ method, params });
    if (CONNECTED_WRITES.has(method)) {
      if (writeAnswer === "refuse") throw new Refusal();
      return {};
    }
    if (method === "thread/list") return params.archived ? structuredClone(fixtures["thread/list archived"]) : {
      data: [{ ...archivedTemplate, id: SAVED, name: "Saved one", status: { type: "notLoaded" } }, { ...archivedTemplate, id: RUNNING, name: "Running one", status: { type: "active", activeFlags: [] } }],
      nextCursor: null,
    };
    // Settings from the person's own config.toml: on a Manager-started agent these would be editable.
    if (method === "config/read") return { config: { model_verbosity: "low", check_for_update_on_startup: true }, origins: { model_verbosity: { name: { type: "user" } }, check_for_update_on_startup: { name: { type: "user" } } } };
    const a = fixtures[method];
    if (a === undefined) throw new Error(`unexpected ${method}`);
    return structuredClone(a);
  },
};
const lane = new NativeLane({ warn: () => {} });
lane.bindRuntime({ id: "rt-connected", startedAt: 1 });
lane.attach(connectedCodexNative(fake, THREAD, CWD, (e) => e instanceof Refusal), true);
const caller = { self: false, caller: "owner.web.uid", envelopeId: "env", runtimeId: "rt-connected" };
const budget = () => ({ deadlineMs: 30_000, receivedAt: performance.now() });
const read = (kind: string, extra: Record<string, unknown> = {}) => lane.read({ runtimeId: "rt-connected", kind, ...extra } as never, budget(), caller);
let n = 0;
const act = (revision: string, action: string, resourceId: string, args: Record<string, unknown> = {}) =>
  lane.act({ runtimeId: "rt-connected", revision, key: `connected-key-${String(++n).padStart(4, "0")}`, action, resourceId, args } as never, budget(), { ...caller, envelopeId: `env-${n}` });
type Sessions = Extract<NativeControlsOutput, { kind: "sessions" }>;

{
  const cat = await read("catalog");
  const items = cat.ok ? (cat.data as { items: { kind: string; writable: boolean }[] }).items : [];
  check("the catalog names the store-backed kinds only, sessions writable",
    JSON.stringify(items) === JSON.stringify(["sessions", "history", "accounts", "limits", "settings"].map((kind) => ({ kind, writable: kind === "sessions" }))), items);
  for (const kind of ["mcp", "extensions", "tasks", "hooks", "checkpoints"]) {
    const r = await read(kind);
    check(`${kind} is not served for a connected conversation`, !r.ok && r.code === "unimplemented", r);
  }
}
{
  const r = await read("sessions");
  const page = (r.ok ? r.data : undefined) as Sessions | undefined;
  const items = page?.items ?? [];
  const by = (t: string) => items.find((x) => x.title === t);
  const own = items.find((x) => x.current), saved = by("Saved one"), running = by("Running one"), archived = items.find((x) => x.state === "archived");
  check("sessions: own first with no action, saved with archive, running with archive locked, archived with unarchive; rows pass the schema",
    AGENT_CONTRACTS["native-controls"].output.validate(page) && items.every((x) => !nativeRowDefect("sessions", x)) && items[0]?.current === true && own?.actions.length === 0
    && saved?.actions[0]?.action === "session-archive" && saved.actions[0].availability === "enabled"
    && running?.actions[0]?.availability === "locked" && archived?.actions[0]?.action === "session-unarchive", items);
  const writes = () => calls.filter((c) => CONNECTED_WRITES.has(c.method));
  const a = await act(page!.revision, "session-archive", saved!.id);
  check("archive: thread/archive for that session only, applied on Codex's answer",
    a.ok && a.data.state.status === "applied" && writes().length === 1 && JSON.stringify(writes()[0]!.params) === JSON.stringify({ threadId: SAVED }), { a, w: writes() });
  const p2 = (await read("sessions")) as { ok: true; data: Sessions };
  const ownArchive = await act(p2.data.revision, "session-archive", p2.data.items.find((x) => x.current)!.id);
  const wrong = await act(p2.data.revision, "session-archive", p2.data.items.find((x) => x.state === "archived")!.id);
  const busy = await act(p2.data.revision, "session-archive", p2.data.items.find((x) => x.title === "Running one")!.id);
  check("archive: the own session, an archived row and a running session are refused before Codex is asked",
    [ownArchive, wrong, busy].every((x) => !x.ok || x.data.state.status === "refused") && writes().length === 1, { ownArchive, wrong, busy });
  const p3 = (await read("sessions")) as { ok: true; data: Sessions };
  const un = await act(p3.data.revision, "session-unarchive", p3.data.items.find((x) => x.state === "archived")!.id);
  check("unarchive: thread/unarchive for that session, applied", un.ok && un.data.state.status === "applied" && writes().at(-1)?.method === "thread/unarchive" && writes().at(-1)?.params.threadId === ARCHIVED, un);
  writeAnswer = "refuse";
  const p4 = (await read("sessions")) as { ok: true; data: Sessions };
  const refused = await act(p4.data.revision, "session-archive", p4.data.items.find((x) => x.title === "Saved one")!.id);
  check("archive: Codex's error answer is refused", refused.ok && refused.data.state.status === "refused", refused);
  const p5 = (await read("sessions")) as { ok: true; data: Sessions };
  const ownRow = p5.data.items.find((x) => x.current)!;
  const before = writes().length;
  const attachedArchive = await act(p5.data.revision, "session-archive", ownRow.id);
  const attachedUnarchive = await act(p5.data.revision, "session-unarchive", ownRow.id);
  check("the attached conversation's own session offers neither archive nor unarchive, and both are refused without asking Codex",
    ownRow.actions.length === 0 && [attachedArchive, attachedUnarchive].every((x) => !x.ok || x.data.state.status === "refused") && writes().length === before, { attachedArchive, attachedUnarchive });
  const selfCall = await lane.act({ runtimeId: "rt-connected", revision: p5.data.revision, key: "connected-self-0001", action: "session-archive", resourceId: p5.data.items.find((x) => x.title === "Saved one")!.id, args: {} } as never, budget(), { ...caller, self: true, envelopeId: "env-self" });
  const selfUn = await lane.act({ runtimeId: "rt-connected", revision: p5.data.revision, key: "connected-self-0002", action: "session-unarchive", resourceId: p5.data.items.find((x) => x.state === "archived")!.id, args: {} } as never, budget(), { ...caller, self: true, envelopeId: "env-self-2" });
  check("archive and unarchive by the agent itself are refused permission-denied without asking Codex",
    !selfCall.ok && selfCall.code === "permission-denied" && !selfUn.ok && selfUn.code === "permission-denied" && writes().length === before, { selfCall, selfUn });
  writeAnswer = "ok";
  const rename = await act(p4.data.revision, "session-rename", p4.data.items.find((x) => x.current)!.id, { title: "New name" });
  check("rename of the connected conversation is unimplemented", !rename.ok && rename.code === "unimplemented", rename);
  const hist = await read("history", { resourceId: p4.data.items.find((x) => x.current)!.id });
  check("history of a listed session reads through thread/items/list", hist.ok && calls.some((c) => c.method === "thread/items/list" && c.params.threadId === THREAD), hist);
}
for (const kind of ["accounts", "settings"]) {
  const r = await read(kind);
  check(`${kind}: served, and no row offers an action`, r.ok && (r.data as { items: { actions: unknown[] }[] }).items.every((x) => x.actions.length === 0), r);
}
{
  // Settings from the person's own config.toml read as values only: never editable, never written.
  const r = await read("settings");
  const rows = r.ok ? (r.data as { items: { setting: string; editable: boolean; actions: unknown[]; choices?: unknown }[] }).items : [];
  check("settings from the person's own config.toml are shown, never editable, and offer no setting-set",
    rows.length === 2 && rows.every((x) => !x.editable && x.actions.length === 0 && x.choices === undefined), rows);
  const revision = r.ok ? (r.data as { revision: string }).revision : "";
  const firstId = r.ok ? (r.data as { items: { id: string }[] }).items[0]?.id ?? "" : "";
  const set = await act(revision, "setting-set", firstId, { value: "high" });
  check("setting-set is unimplemented for a connected conversation", !set.ok && set.code === "unimplemented", set);
}
check("plugin/installed and skills/list were never sent", calls.every((c) => c.method !== "plugin/installed" && c.method !== "skills/list"));
check("only the allowed reads and writes reached Codex", calls.every((c) => CONNECTED_READS.has(c.method) || CONNECTED_WRITES.has(c.method)), [...new Set(calls.map((c) => c.method))]);
check("account/read never asked for a token refresh", calls.filter((c) => c.method === "account/read").every((c) => c.params.refreshToken === false));
finish();
