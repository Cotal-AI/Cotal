/**
 * MCP changes on a Claude Code seat (SPEC 13.22, revision 17): session changes against a fake control
 * pipe that answers `mcp_set_servers` and `mcp_status` as Claude Code does, and saved changes against
 * a real seat MCP file and the real launch copy. Every case runs with its control in the same run;
 * secret-shaped values are canaries. The store checks need a POSIX host.
 *
 * Run: pnpm smoke:claude-mcp-change
 */
import { chmodSync, chownSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, McpRefused, NativeLane, type NativeReadPage, type NativeReadQuery } from "@cotal-ai/connector-core";
import { claudeMcp, claudeServerConfig, setServersVerdict, type LiveServer } from "../src/mcp-change.js";
import { mcpInventory, structuredNative } from "../src/structured-native.js";
import { SEAT_MCP_FILE_MAX_BYTES, SeatMcpUnsafe, readSeatMcp, seatMcpPath, writeSeatMcp } from "../src/seat-mcp-file.js";
import { SEAT_MCP_EXCLUSIVE_ENV, SEAT_MCP_FILE_ENV, seatMcpAbsence, seatMcpFromEnv, seatMcpLaunch } from "../src/seat-mcp-launch.js";
import { savedMcpRows, type SavedServer } from "../src/seat-mcp-rows.js";
import { storedEntryVerdict } from "../src/claude-mcp-config.js";
import { interactiveNative } from "../src/interactive-native.js";
import { interactiveSeatConsent } from "../src/seat-consent.js";
import { claudeConnector } from "../src/extension.js";
import { CONTROL_PROTOCOL_VERSION, LAUNCH_MATERIAL_ENV, discardLaunchArtifacts, discardLaunchMaterial, writeLaunchMaterial } from "@cotal-ai/core";

const { check, finish } = createSuite();
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const defn = (name = "docs", over: Record<string, unknown> = {}) => ({
  name, server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } }, ...over,
});
const open = () => {};
const create = (name = "docs", replace?: string, fence = open) =>
  ({ key: key(1), op: "create" as const, persistence: "session" as const, definition: new Confidential(defn(name) as never), fence, expired: () => false, ...(replace ? { replace } : {}) });
const remove = (resourceId: string) => ({ key: key(2), op: "remove" as const, persistence: "session" as const, resourceId, fence: open, expired: () => false });
const refusal = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => e instanceof McpRefused ? e.reason : "unknown");

/** A fake Claude Code: a static set of loaded servers plus the dynamic set `mcp_set_servers` holds. */
function fakeClaude(loaded: LiveServer[] = []) {
  const dynamic = new Set<string>();
  const sent: string[][] = [];
  const h = {
    sent, dynamic,
    refuse: new Set<string>(),
    failConnect: new Set<string>(),
    keepOnRemove: new Set<string>(),
    hang: false as boolean,
    inventory: true as boolean,
    rows: new Map<string, LiveServer>(),
    async ask(r: { subtype: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
      if (r.subtype === "mcp_status")
        return h.inventory ? { mcpServers: [...loaded, ...[...dynamic].map((name) => ({ name, status: "connected", scope: "dynamic" }))] } : {};
      const want = Object.keys(r.servers as object);
      sent.push(want);
      if (h.hang) throw new Error("no answer in time");
      const added: string[] = [], removed: string[] = [], errors: Record<string, string> = {};
      // As the SDK reports it: a refused server is in errors only; one that registered but failed to
      // connect is in added and errors both.
      for (const n of want) if (!dynamic.has(n)) {
        if (h.refuse.has(n)) errors[n] = "refused";
        else { dynamic.add(n); added.push(n); if (h.failConnect.has(n)) errors[n] = "connect failed"; }
      }
      for (const n of [...dynamic]) if (!want.includes(n)) { if (h.keepOnRemove.has(n)) errors[n] = "busy"; else { dynamic.delete(n); removed.push(n); } }
      return { added, removed, errors };
    },
  };
  return h;
}
function seat(loaded: LiveServer[] = [], exclusive = false) {
  const f = fakeClaude(loaded);
  const d = claudeMcp({
    exclusive,
    ask: (r) => f.ask(r),
    row: (id) => f.rows.get(id),
    live: async () => mcpInventory(await f.ask({ subtype: "mcp_status" })),
  });
  return { f, d };
}

console.log("\nclaude session");
{
  const { f, d } = seat();
  const ev = await d.apply(create());
  check("a session create sends the seat's own set and is proved live once Claude Code adds it",
    ev.live === "proved" && f.sent.at(-1)?.join() === "docs" && d.owned().has("docs"), { ev, sent: f.sent });
  f.rows.set("row-docs", { name: "docs", scope: "dynamic", status: "connected" });
  const gone = await d.apply(remove("row-docs"));
  check("a remove of the seat's own entry is proved absent", gone.live === "proved" && !d.owned().has("docs") && !f.dynamic.has("docs"));
}
{
  const { f, d } = seat();
  f.refuse.add("bad");
  const refused = await refusal(d.apply(create("bad")));
  const after = await d.apply(create("good"));
  check("a create refused in errors only is refused, is not kept, and is not submitted again with the next change",
    refused === "field-unsupported" && !d.owned().has("bad") && after.live === "proved" && f.sent.at(-1)?.join() === "good", { refused, sent: f.sent });
}
{
  const { f, d } = seat();
  await d.apply(create("held"));
  f.rows.set("row-held", { name: "held", scope: "dynamic", status: "connected" });
  f.keepOnRemove.add("held");
  const refused = await refusal(d.apply(remove("row-held")));
  const kept = d.owned().has("held");
  f.keepOnRemove.clear();
  const retried = await d.apply(remove("row-held"));
  check("a remove Claude Code refuses in errors is refused and keeps the entry, so it can be removed later (control: the retry removes it)",
    refused === "field-unsupported" && kept && retried.live === "proved" && !d.owned().has("held"), { refused, retried });
}
{
  const { f, d } = seat();
  f.hang = true;
  const lost = await refusal(d.apply(create("lost")));
  f.hang = false;
  const sentBefore = f.sent.length;
  const next = await refusal(d.apply(create("next")));
  const fresh = seat();
  const control = await fresh.d.apply(create("next"));
  check("after a reply Cotal cannot read, no set from the stale snapshot is sent: the next change is refused, the cells name a restart (control: a fresh seat sends it)",
    lost === "unknown" && next === "locked" && f.sent.length === sentBefore && control.live === "proved"
    && d.cells().templates.every((t) => typeof t.availability === "object" && /restart the agent/.test(t.availability.locked)), { lost, next });
}
{
  const { f, d } = seat();
  f.failConnect.add("flaky");
  const ev = await d.apply(create("flaky"));
  f.rows.set("row-flaky", { name: "flaky", scope: "dynamic", status: "failed" });
  const gone = await d.apply(remove("row-flaky"));
  check("a server in both added and errors is registered with its connection failed, kept in the set, and removable",
    ev.live === "proved" && ev.connection === "failed" && gone.live === "proved" && !d.owned().has("flaky"), { ev, gone });
}
{
  const { f, d } = seat([{ name: "docs", scope: "project", status: "connected" }]);
  f.rows.set("row-project-docs", { name: "docs", scope: "project", status: "connected" });
  const sameName = await refusal(d.apply(create("docs")));
  const replaceOther = await refusal(d.apply(create("docs", "row-project-docs")));
  const other = await d.apply(create("other"));
  check("a same-name server in another scope refuses a create, also with replace naming that row; another name is created",
    sameName === "exists" && replaceOther === "stale-replace" && other.live === "proved" && f.sent.every((s) => !s.includes("docs")), { sameName, replaceOther });
  const projectRemove = await refusal(d.apply(remove("row-project-docs")));
  check("a remove of a row Cotal did not add is refused, and nothing is sent", projectRemove === "locked" && f.sent.length === 1);
}
{
  const { f, d } = seat();
  f.inventory = false;
  const r = await refusal(d.apply(create()));
  check("no inventory is unknown, never empty: nothing is sent", r === "unknown" && f.sent.length === 0);
  check("mcpInventory reads a missing list as undefined and an empty one as empty",
    mcpInventory({}) === undefined && mcpInventory({ mcpServers: [] })?.length === 0);
  check("a malformed inventory entry makes the whole inventory unknown, never a list without that server (control: a well-formed one reads)",
    mcpInventory({ mcpServers: [{ name: "a" }, { status: "connected" }] }) === undefined && mcpInventory({ mcpServers: [{ name: "a" }] })?.length === 1);
}
{
  const { f, d } = seat([{ name: "cotal", scope: "dynamic", status: "connected" }]);
  f.rows.set("row-cotal", { name: "cotal", scope: "dynamic", status: "connected" });
  f.rows.set("row-docs", { name: "docs", scope: "dynamic", status: "connected" });
  await d.apply(create("docs"));
  const reserved = await refusal(d.apply(remove("row-cotal")));
  const plain = await d.apply(remove("row-docs"));
  check("removing cotal is refused; removing docs, a non-reserved name, is applied", reserved === "locked" && plain.live === "proved", { reserved });
}

{
  const { f, d } = seat();
  const shut = await refusal(d.apply(create("late", undefined, () => { throw new McpRefused("consent"); })));
  check("the fence runs after the inventory read and before mcp_set_servers: a refusing fence sends nothing",
    shut === "consent" && f.sent.length === 0 && !d.owned().has("late"), shut);
}

{
  const excl = seat([], true);
  const r = await refusal(excl.d.apply(create("blocked")));
  const ordinary = seat();
  const ok = await ordinary.d.apply(create("allowed"));
  check("an exclusive structured seat takes no server added from Cloud: create is locked with the exclusive-MCP reason and nothing is sent; control: a non-exclusive seat creates",
    r === "locked" && excl.f.sent.length === 0
    && excl.d.cells().templates.every((t) => typeof t.availability === "object" && /exclusive MCP/.test(t.availability.locked) && t.persistence.length === 0)
    && ok.live === "proved" && ordinary.d.cells().templates.every((t) => t.availability === "enabled"), { r, sent: excl.f.sent.length });
}

console.log("\nclaude cells");
{
  const { d } = seat();
  const cells = d.cells();
  check("templates offer session now only, with no reference and no cwd",
    cells.templates.every((t) => t.availability === "enabled" && t.persistence.map((p) => `${p.value}:${p.effect}`).join() === "session:now" && t.fields.ref.length === 0 && !t.fields.cwd));
  check("enable and disable are locked with the per-project reason; remove is offered",
    cells.changes.filter((c) => c.op !== "remove").every((c) => typeof c.availability === "object" && /per project/.test(c.availability.locked))
    && cells.changes.find((c) => c.op === "remove")?.availability === "enabled");
  let refused: unknown;
  try { claudeServerConfig(defn("a", { server: { transport: "http", url: "https://a.test", headers: { X: { value: "${HOME}" } } } }) as never); } catch (e) { refused = e; }
  let refRefused: unknown;
  try { claudeServerConfig({ name: "a", server: { transport: "stdio", command: "s", env: { T: { ref: "MY_T" } } } }); } catch (e) { refRefused = e; }
  check("a value with ${ and a reference are refused field-unsupported; a literal value maps",
    refused instanceof McpRefused && refused.reason === "field-unsupported" && refRefused instanceof McpRefused
    && (claudeServerConfig({ name: "a", server: { transport: "stdio", command: "s", env: { T: { value: "v" } } } }) as { env: Record<string, string> }).env.T === "v");
  const verdicts = {
    errorsOnly: setServersVerdict({ errors: { a: "x" } }, "a"),
    errorsWithLists: setServersVerdict({ added: [], removed: [], errors: { a: "x" } }, "a"),
    addedAndErrors: setServersVerdict({ added: ["a"], removed: [], errors: { a: "x" } }, "a"),
    added: setServersVerdict({ added: ["a"], removed: [] }, "a"),
    removed: setServersVerdict({ added: [], removed: ["a"] }, "a"),
    noLists: setServersVerdict({}, "a"),
  };
  check("setServersVerdict: errors without the lists is error, added plus errors is added-failed, then added, then removed; a reply without lists is silent",
    verdicts.errorsOnly === "error" && verdicts.errorsWithLists === "error" && verdicts.addedAndErrors === "added-failed"
    && verdicts.added === "added" && verdicts.removed === "removed" && verdicts.noLists === "silent", verdicts);
}
console.log("\nclaude seat file");
const UID = "a".repeat(26);
const tempsIn = (dir: string) => readdirSync(dir).filter((n) => n.endsWith(".tmp")).length;
const noop = () => {};
const hooksFor = (check: (b: { servers: Record<string, unknown> }) => void = noop) =>
  ({ check, fence: noop, busy: () => new McpRefused("busy"), full: () => new McpRefused("full") });
/** A seat with a seat file, its launch report and a fake live inventory. */
function fileSeat(o: { loaded?: LiveServer[]; envAllow?: string[]; session?: boolean; consent?: boolean; operator?: string[]; complete?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-seat-"));
  const artifacts: string[] = [];
  const childEnv = { MY_TOKEN: "x" };
  const launched = () => seatMcpLaunch({ workspaceRoot: root, lifecycleUid: UID, envAllow: o.envAllow ?? ["MY_TOKEN"], childEnv,
    exclusive: false, consent: o.consent ?? true, operator: o.operator ?? ["cotal"] }, artifacts)!;
  const launch = launched();
  const env = { ...launch.env, COTAL_WORKSPACE_ROOT: root, COTAL_LIFECYCLE_UID: UID };
  const saved = seatMcpFromEnv(env)!;
  const live = [...(o.loaded ?? [])];
  const f = fakeClaude(o.loaded ?? []);
  const salt = Buffer.alloc(32, 7);
  let ids = new Map<string, SavedServer>();
  const view = () => { ids = new Map(); return savedMcpRows(saved, live, salt, ids); };
  const rowOf = (name: string) => view().find((x) => x.title === name)?.id;
  const d = claudeMcp({ row: (id) => f.rows.get(id), savedRow: (id) => ids.get(id), live: async () => live, saved,
    complete: () => o.complete !== false, ...(o.session ? { ask: (r) => f.ask(r) } : {}) });
  return { root, path: saved.path, saved, live, d, f, rowOf, launch, launched, artifacts };
}
const savedCreate = (name = "docs", replace?: string, fence: (o?: { runs?: boolean }) => void = open, server?: unknown) =>
  ({ key: key(3), op: "create" as const, persistence: "saved" as const, definition: new Confidential({ ...defn(name), ...(server ? { server } : {}) } as never), fence, expired: () => false, ...(replace ? { replace } : {}) });
const savedRemove = (resourceId: string, fence = open) => ({ key: key(4), op: "remove" as const, persistence: "saved" as const, resourceId, fence, expired: () => false });
const held = (path: string) => readSeatMcp(path).servers;
/** A direct dispatcher read the way the lane admits it: the page, then its commit. */
const admitted = async (d: { read(q: NativeReadQuery): Promise<NativeReadPage> }, q: NativeReadQuery): Promise<NativeReadPage> => {
  const page = await d.read(q);
  page.commit?.();
  return page;
};
/** Write a fixture's raw bytes as the seat file, making the seat's private folders first with the
 *  modes the reader requires, so a case reaches its assertions. */
const plant = (path: string, text: string) => {
  mkdirSync(join(path, "..", ".."), { recursive: true, mode: 0o700 });
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { mode: 0o600 });
};
{
  const s = fileSeat();
  check("a launch with no saved servers writes no seat file and passes no copy; the seat env names the seat file",
    !existsSync(s.path) && s.launch.args.length === 0 && s.saved.path === seatMcpPath(s.root, UID), s.launch.args);
  const ev = await s.d.apply(savedCreate());
  check("a saved create writes only the seat file, 0600 in 0700 folders, is durable proved and live next-start",
    ev.durable === "proved" && ev.live === "next-start" && (held(s.path).docs as { headers?: Record<string, string> }).headers?.Authorization === `Bearer ${CANARY}`
    && (statSync(s.path).mode & 0o077) === 0 && (statSync(join(s.path, "..")).mode & 0o077) === 0 && (statSync(join(s.path, "..", "..")).mode & 0o077) === 0, ev);
  check("no temporary file is left beside it", tempsIn(join(s.path, "..")) === 0);
  check("the person's own Claude config is never touched", !existsSync(join(s.root, ".claude.json")) && !existsSync(join(s.path, "..", ".claude.json")));
  const again = s.launched();
  const copy = again.args[again.args.indexOf("--mcp-config") + 1]!;
  check("the next launch passes a private copy with the entry, never the seat file itself",
    again.args[0] === "--mcp-config" && copy !== s.path && !again.args.includes(s.path) && (statSync(copy).mode & 0o077) === 0
    && Object.keys(JSON.parse(readFileSync(copy, "utf8")).mcpServers).join() === "docs", again.args);
  discardLaunchArtifacts(s.artifacts);
}
{
  const s = fileSeat();
  await s.d.apply(savedCreate("constructor", undefined, open, { transport: "stdio", command: "srv" }));
  const created = Object.hasOwn(held(s.path), "constructor");
  const gone = await s.d.apply(savedRemove(s.rowOf("constructor")!));
  check("an entry named constructor is created, then removed, and the remove is proved", created && gone.durable === "proved" && !Object.hasOwn(held(s.path), "constructor"), gone);
}
{
  const s = fileSeat();
  const ok = await s.d.apply(savedCreate("withref", undefined, open, { transport: "stdio", command: "srv", env: { T: { ref: "MY_TOKEN" } } }));
  const refused = await refusal(s.d.apply(savedCreate("other", undefined, open, { transport: "stdio", command: "srv", env: { T: { ref: "HOME" } } })));
  check("a reference to an approved spawn.env name the child receives is written as ${NAME}; any other reference is refused field-unsupported",
    ok.durable === "proved" && (held(s.path).withref as { env: Record<string, string> }).env.T === "${MY_TOKEN}" && refused === "field-unsupported" && !("other" in held(s.path)), refused);
  const unset = fileSeat({ envAllow: ["NOT_SET_HERE"] });
  check("a reference is offered only for a name the child environment holds (control: MY_TOKEN, which it holds, is offered)",
    unset.d.cells().templates.every((t) => t.fields.ref.length === 0) && s.d.cells().templates.some((t) => t.fields.ref.join() === "saved"));
  check("a COTAL_ name is never an approved reference", !fileSeat({ envAllow: ["COTAL_HOME", "MY_TOKEN"] }).saved.refs.has("COTAL_HOME"));
}
{
  const s = fileSeat({ session: true });
  const both = s.d.cells().templates[0]!;
  check("a structured seat with both offers shows ref [saved]: a session change takes no reference",
    both.persistence.map((p) => p.value).join() === "session,saved" && both.fields.ref.join() === "saved", both);
  await s.d.apply(create("sessiononly"));
  await s.d.apply(savedCreate("savedonly"));
  const clash = await refusal(s.d.apply(create("savedonly")));
  check("session and saved each write their own place, and a saved entry reserves its name against a session create",
    s.f.dynamic.has("sessiononly") && !("sessiononly" in held(s.path)) && "savedonly" in held(s.path) && !s.f.dynamic.has("savedonly") && clash === "exists", clash);
}
{
  const s = fileSeat({ loaded: [{ name: "docs", scope: "project", status: "connected" }], operator: ["cotal", "shared"] });
  const sameName = await refusal(s.d.apply(savedCreate("docs")));
  const declared = await refusal(s.d.apply(savedCreate("shared")));
  check("a saved create refuses a name Claude Code runs and a name the launch passes itself",
    sameName === "exists" && declared === "exists" && !("docs" in held(s.path)) && !("shared" in held(s.path)), { sameName, declared });
}
{
  const s = fileSeat({ loaded: [{ name: "mine", scope: "dynamic", status: "connected" }] });
  writeSeatMcp(s.path, "mine", { type: "stdio", command: "srv", args: [] }, hooksFor());
  s.f.rows.set("live-mine", { name: "mine", scope: "dynamic", status: "connected" });
  const viaLive = await refusal(s.d.apply(savedRemove("live-mine")));
  const viaSaved = await s.d.apply(savedRemove(s.rowOf("mine")!));
  check("a live dynamic row named like a saved entry is no saved remove target (control: the saved row of that entry removes it)",
    viaLive === "not-found" && viaSaved.durable === "proved" && !("mine" in held(s.path)), { viaLive, viaSaved });
}
{
  const s = fileSeat();
  await s.d.apply(savedCreate("one"));
  const old = s.rowOf("one")!;
  await s.d.apply(savedCreate("two"));
  const stale = await refusal(s.d.apply(savedRemove(old)));
  const fresh = await s.d.apply(savedRemove(s.rowOf("one")!));
  check("saved rows bind the file's digest: a row read before the file changed is refused stale (control: a fresh row removes)",
    stale === "stale" && fresh.durable === "proved", { stale });
  await s.d.apply(savedCreate("rep"));
  const rowRep = s.rowOf("rep")!;
  const replaced = await s.d.apply(savedCreate("rep", rowRep, open, { transport: "stdio", command: "v2" }));
  check("replace aimed at a saved row replaces that entry", replaced.durable === "proved" && (held(s.path).rep as { command: string }).command === "v2");
}
{
  const s = fileSeat();
  writeSeatMcp(s.path, "cotal", { type: "stdio", command: "x", args: [] }, hooksFor());
  const reserved = await refusal(s.d.apply(savedRemove(s.rowOf("cotal")!)));
  const reservedCreate = await refusal(s.d.apply(savedCreate("cotal-x")));
  check("a reserved name is never removed or created in the seat file", reserved === "locked" && reservedCreate === "locked" && "cotal" in held(s.path), { reserved, reservedCreate });
}
{
  const s = fileSeat();
  const pad = "x".repeat(4000);
  let n = 0;
  // Fill to within 1 KiB of the cap. Then an 8 KB entry passes it, and a small one stays under it.
  for (;;) {
    const body = JSON.stringify({ mcpServers: { ...held(s.path), [`f${n}`]: { type: "stdio", command: pad, args: [] } } }, null, 2).length;
    if (body > SEAT_MCP_FILE_MAX_BYTES - 1024) break;
    writeSeatMcp(s.path, `f${n++}`, { type: "stdio", command: pad, args: [] }, hooksFor());
  }
  const before = readSeatMcp(s.path).digest;
  const full = await refusal(s.d.apply(savedCreate("over", undefined, open, { transport: "stdio", command: "o", args: [pad, pad] })));
  const unchanged = readSeatMcp(s.path).digest === before;
  const fits = await s.d.apply(savedCreate("tiny", undefined, open, { transport: "stdio", command: "t" }));
  check("a write that would pass 256 KiB is refused full and leaves the file unchanged (control: a write just under the cap applies)",
    full === "full" && unchanged && fits.durable === "proved" && "tiny" in held(s.path), { full, n });
}
{
  const s = fileSeat();
  const fenced = await refusal(s.d.apply(savedCreate("late", undefined, () => { throw new McpRefused("consent"); })));
  check("the fence runs immediately before the rename: a refusing fence writes nothing and leaves no temporary file",
    fenced === "consent" && !existsSync(s.path) && tempsIn(join(s.path, "..")) === 0, fenced);
  let runs: boolean | undefined;
  const consentOff = (o?: { runs?: boolean }) => { runs = o?.runs; if (o?.runs) throw new McpRefused("consent"); };
  const off = await refusal(s.d.apply(savedCreate("noconsent", undefined, consentOff)));
  const on = await s.d.apply(savedCreate("consented"));
  check("a saved create asks the fence whether a server may run, so consent off refuses it; control: with consent it is written",
    off === "consent" && runs === true && on.durable === "proved", { off, runs });
  const busy = (() => {
    try {
      writeSeatMcp(s.path, "x", { type: "stdio", command: "z", args: [] }, hooksFor(() => { writeFileSync(s.path, JSON.stringify({ mcpServers: { changed: {} } })); }));
      return "written";
    } catch (e) { return e instanceof McpRefused ? e.reason : "other"; }
  })();
  check("a file that changed between the read and the rename is refused busy and nothing is written", busy === "busy" && !("x" in held(s.path)), busy);
}
console.log("\nclaude seat store boundary");
{
  const s = fileSeat();
  await s.d.apply(savedCreate("base"));
  const stores = join(s.path, "..", "..");
  chmodSync(join(s.path, ".."), 0o750);
  const grouped = await refusal(s.d.apply(savedCreate("g1")));
  const launchGrouped = s.launched();
  chmodSync(join(s.path, ".."), 0o700);
  const restored = await s.d.apply(savedCreate("g2"));
  check("a store folder with group bits refuses the write and the launch passes no copy (control: the real 0700 chain writes)",
    grouped === "locked" && launchGrouped.args.length === 0 && restored.durable === "proved" && (statSync(stores).mode & 0o077) === 0, { grouped });
  chmodSync(stores, 0o755);
  const shared755 = await s.d.apply(savedCreate("g3"));
  chmodSync(stores, 0o775);
  const groupWrite = await refusal(s.d.apply(savedCreate("g4")));
  chmodSync(stores, 0o757);
  const otherWrite = await refusal(s.d.apply(savedCreate("g5")));
  chmodSync(stores, 0o700);
  check("seat-stores at 0755, as OpenCode makes it, passes; the same folder at 0775 or 0757 refuses the write",
    shared755.durable === "proved" && groupWrite === "locked" && otherWrite === "locked" && !("g4" in held(s.path)) && !("g5" in held(s.path)), { groupWrite, otherWrite });
  if (process.getuid?.() === 0) {
    const foreign = fileSeat();
    await foreign.d.apply(savedCreate("base"));
    chownSync(join(foreign.path, "..", ".."), 1, 1);
    const owned = await refusal(foreign.d.apply(savedCreate("f1")));
    check("a seat-stores folder another user owns refuses the write", owned === "locked", owned);
  } else console.log("  (skipped: a seat-stores folder owned by another user needs root to set up)");
  const linked = fileSeat();
  const real = mkdtempSync(join(tmpdir(), "cotal-claude-real-stores-"));
  const linkedStores = join(linked.path, "..", "..");
  mkdirSync(join(linkedStores, ".."), { recursive: true });
  symlinkSync(real, linkedStores);
  const viaLink = await refusal(linked.d.apply(savedCreate("l1")));
  check("a seat-stores folder that is a link refuses the write and nothing lands behind it", viaLink === "locked" && readdirSync(real).length === 0, viaLink);
  discardLaunchArtifacts(s.artifacts);
}
{
  const s = fileSeat();
  await s.d.apply(savedCreate("base"));
  const read = readSeatMcp(s.path);
  linkSync(s.path, join(s.path, "..", "second-name"));
  let twoLinks = "read";
  try { readSeatMcp(s.path); } catch { twoLinks = "refused"; }
  rmSync(join(s.path, "..", "second-name"));
  chmodSync(s.path, 0o640);
  let groupBits = "read";
  try { readSeatMcp(s.path); } catch { groupBits = "refused"; }
  const unsafeWrite = await refusal(s.d.apply(savedCreate("onwide")));
  check("a file with two links or group bits is refused, and never repaired in place (control: a 0600 single-link file is read)",
    "base" in read.servers && twoLinks === "refused" && groupBits === "refused" && unsafeWrite === "locked" && (statSync(s.path).mode & 0o077) !== 0, { twoLinks, groupBits });
  const target = join(s.path, "..", "elsewhere.json");
  writeFileSync(target, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
  const linkedFile = join(s.path, "..", "linked.json");
  symlinkSync(target, linkedFile);
  let linkRead = "ok";
  try { readSeatMcp(linkedFile); } catch { linkRead = "refused"; }
  check("a link in place of the file is refused", linkRead === "refused");
}
console.log("\nclaude launch copy");
{
  const s = fileSeat();
  writeSeatMcp(s.path, "approved", { type: "stdio", command: "srv", args: [], env: { T: "${MY_TOKEN}" } }, hooksFor());
  writeSeatMcp(s.path, "revoked", { type: "stdio", command: "srv", args: [], env: { T: "${GONE_TOKEN}" } }, hooksFor());
  writeSeatMcp(s.path, "shared", { type: "stdio", command: "srv", args: [] }, hooksFor());
  writeSeatMcp(s.path, "plain", { type: "stdio", command: "srv", args: [] }, hooksFor());
  writeSeatMcp(s.path, "remote", { type: "http", url: "http://mcp.example.test/x" }, hooksFor());
  const artifacts: string[] = [];
  const launch = seatMcpLaunch({ workspaceRoot: s.root, lifecycleUid: UID, envAllow: ["MY_TOKEN"], childEnv: { MY_TOKEN: "x" }, exclusive: false,
    consent: true, operator: ["cotal", "shared"] }, artifacts)!;
  const copy = Object.keys(JSON.parse(readFileSync(launch.args[1]!, "utf8")).mcpServers).sort().join();
  const seatEnv = { ...launch.env, COTAL_WORKSPACE_ROOT: s.root, COTAL_LIFECYCLE_UID: UID };
  const report = seatMcpFromEnv(seatEnv)!.report!;
  check("an entry naming a revoked variable is left out of the copy and its report says so (control: one naming an approved, set variable is in it)",
    copy === "approved,plain" && "left" in report.entries.revoked! && (report.entries.revoked as { left: string }).left === "ref", { copy, report });
  check("an entry named like a server the launch passes is left out (control: a distinct name is in the copy)",
    (report.entries.shared as { left?: string }).left === "operator" && copy.includes("plain"));
  check("an http entry that does not name this computer is left out by the rules in force now",
    (report.entries.remote as { left?: string }).left === "rules");
  const rows = savedMcpRows({ path: s.path, report }, [], Buffer.alloc(32, 1), new Map());
  check("each saved row is listed whether or not it was loaded, and says why one was not",
    rows.length === 5 && /variable this launch does not pass/.test(rows.find((r) => r.title === "revoked")!.description!)
    && /passed to Claude Code at this start/.test(rows.find((r) => r.title === "plain")!.description!), rows.map((r) => r.description));
  const offArtifacts: string[] = [];
  const off = seatMcpLaunch({ workspaceRoot: s.root, lifecycleUid: UID, envAllow: ["MY_TOKEN"], childEnv: { MY_TOKEN: "x" }, exclusive: false,
    consent: false, operator: ["cotal"] }, offArtifacts)!;
  // The off launch names only cotal as its own, so no fixture entry is operator-named there. An entry
  // the rules refuse shows rules whatever the consent; every other one shows consent.
  const offEntries = seatMcpFromEnv({ ...off.env, COTAL_WORKSPACE_ROOT: s.root, COTAL_LIFECYCLE_UID: UID })!.report!.entries;
  const why = (name: string) => (offEntries[name] as { left?: string } | undefined)?.left;
  check("with the consent off no copy is passed and each saved row says why: remote is rules, the rest consent (control: with it on, the copy is passed)",
    off.args.length === 0 && launch.args.length === 2 && why("remote") === "rules"
    && ["approved", "revoked", "shared", "plain"].every((n) => why(n) === "consent"), offEntries);
  discardLaunchArtifacts([...artifacts, ...offArtifacts]);
}
{
  const noFile = claudeMcp({ row: () => undefined, live: async () => [], noSaved: seatMcpAbsence({})! });
  check("a Claude with no seat file (a person's own connected Claude) offers nothing, and names why",
    noFile.cells().templates.every((t) => typeof t.availability === "object" && /not launched by Cotal/.test(t.availability.locked)));
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-pin-"));
  const good = { COTAL_CLAUDE_SEAT_MCP: seatMcpPath(root, UID)!, COTAL_WORKSPACE_ROOT: root, COTAL_LIFECYCLE_UID: UID };
  check("the seat accepts its file path only when it equals the path of its workspace root and lifecycle, and an exclusive marker wins",
    seatMcpFromEnv(good)?.path === good.COTAL_CLAUDE_SEAT_MCP && seatMcpFromEnv({ ...good, COTAL_CLAUDE_SEAT_MCP: join(root, "elsewhere.json") }) === undefined
    && seatMcpFromEnv({ ...good, [SEAT_MCP_EXCLUSIVE_ENV]: "1" }) === undefined && seatMcpFromEnv({}) === undefined);
  check("the seat file's name never feeds the launch's environment selection",
    !readFileSync(new URL("../src/user-mcp.ts", import.meta.url), "utf8").includes("seat-mcp")
    && !readFileSync(new URL("../src/setup.ts", import.meta.url), "utf8").includes("seat-mcp"));
}
{
  const s = fileSeat({ complete: false });
  const r = await refusal(s.d.apply(savedCreate("blind")));
  const cells = s.d.cells();
  check("with an incomplete live list a saved create is not offered and is refused, while saved remove stays offered",
    r === "locked" && cells.templates.every((t) => t.persistence.length === 0) && cells.changes.find((c) => c.op === "remove")!.persistence.some((p) => p.value === "saved"), r);
}

console.log("\nclaude stored entries, scopes and views");
{
  // P2: the create schema judges a stored entry too.
  const s = fileSeat();
  const atLimit = "c".repeat(1024), over = "c".repeat(1025);
  writeSeatMcp(s.path, "atlimit", { type: "stdio", command: atLimit, args: [] }, hooksFor());
  writeSeatMcp(s.path, "toolong", { type: "stdio", command: over, args: [] }, hooksFor());
  const artifacts: string[] = [];
  const launch = seatMcpLaunch({ workspaceRoot: s.root, lifecycleUid: UID, envAllow: [], childEnv: {}, exclusive: false, consent: true, operator: ["cotal"] }, artifacts)!;
  const report = seatMcpFromEnv({ ...launch.env, COTAL_WORKSPACE_ROOT: s.root, COTAL_LIFECYCLE_UID: UID })!.report!;
  check("a stored stdio command over the create schema's length limit is left out under rules (control: one at the limit passes)",
    (report.entries.toolong as { left?: string }).left === "rules" && "passed" in report.entries.atlimit!, report.entries);
  discardLaunchArtifacts(artifacts);
}
{
  // P3: only the launch copy's own scope counts as the saved copy.
  const s = fileSeat();
  await s.d.apply(savedCreate("mine"));
  const relaunch = s.launched();
  const env = { ...relaunch.env, COTAL_WORKSPACE_ROOT: s.root, COTAL_LIFECYCLE_UID: UID };
  const saved = seatMcpFromEnv(env)!;
  const salt = Buffer.alloc(32, 3);
  const run = async (scope: string) => {
    const live: LiveServer[] = [{ name: "mine", scope, status: "connected" }];
    const ids = new Map<string, SavedServer>();
    const rows = savedMcpRows(saved, live, salt, ids);
    const d = claudeMcp({ row: () => undefined, savedRow: (id) => ids.get(id), live: async () => live, complete: () => true, saved });
    const id = rows.find((r) => r.title === "mine")!.id;
    return { r: await refusal(d.apply(savedCreate("mine", id, open, { transport: "stdio", command: `v-${scope}` }))), text: rows.find((r) => r.title === "mine")!.description };
  };
  const sdk = await run("sdk");
  const own = await run("dynamic");
  check("a same-name live row in scope sdk refuses the saved replace and the row says another server may be running (control: the copy's own dynamic row allows it)",
    sdk.r === "stale-replace" && /another source/.test(sdk.text!) && own.r === "ok", { sdk, own });
  discardLaunchArtifacts(s.artifacts);
}
{
  // P4 and X1: one bad entry costs only itself; __proto__ is an own key.
  const s = fileSeat();
  writeSeatMcp(s.path, "good", { type: "stdio", command: "srv", args: [] }, hooksFor());
  const raw = JSON.parse(readFileSync(s.path, "utf8")) as { mcpServers: Record<string, unknown> };
  const text = JSON.stringify({ mcpServers: { ...raw.mcpServers, "bad value": 7 } }).replace('"mcpServers":{', '"mcpServers":{"__proto__":{"type":"stdio","command":"x","args":[]},');
  plant(s.path, text);
  const artifacts: string[] = [];
  const launch = seatMcpLaunch({ workspaceRoot: s.root, lifecycleUid: UID, envAllow: [], childEnv: {}, exclusive: false, consent: true, operator: ["cotal"] }, artifacts)!;
  const copy = launch.args.length ? Object.keys(JSON.parse(readFileSync(launch.args[1]!, "utf8")).mcpServers).join() : "";
  const report = seatMcpFromEnv({ ...launch.env, COTAL_WORKSPACE_ROOT: s.root, COTAL_LIFECYCLE_UID: UID })!.report!;
  const ids = new Map<string, SavedServer>();
  const rows = savedMcpRows({ path: s.path, report }, [], Buffer.alloc(32, 4), ids);
  const bad = rows.find((r) => r.title === "unreadable saved server" && [...ids.entries()].some(([id, v]) => id === r.id && v.name === "bad value"))!;
  const d = claudeMcp({ row: () => undefined, savedRow: (id) => ids.get(id), live: async () => [], saved: { path: s.path, refs: new Set(), report } });
  const removed = await d.apply(savedRemove(bad.id));
  check("a file with one non-object value and one valid entry passes the valid one, and shows the bad one under a safe title, removable",
    copy === "good" && (report.entries["bad value"] as { left?: string }).left === "rules" && removed.durable === "proved"
    && !Object.hasOwn(readSeatMcp(s.path).servers, "bad value") && !JSON.stringify(rows).includes("bad value"), { copy, removed });
  check("an entry named __proto__ is an own row of the report, left out under rules, beside the valid entry",
    Object.hasOwn(report.entries, "__proto__") && (Object.getOwnPropertyDescriptor(report.entries, "__proto__")!.value as { left?: string }).left === "rules"
    && "passed" in report.entries.good! && Object.keys(report.entries).sort().join() === "__proto__,bad value,good", Object.keys(report.entries));
  const cyclic: Record<string, unknown> = { type: "stdio" };
  cyclic.self = cyclic;
  check("a stored value that makes canonicalization throw gives rules, not a throw", storedEntryVerdict("loop", cyclic, new Set()) === "rules");
  discardLaunchArtifacts(artifacts);
}
{
  // P5: saved rows without a live list, and completeness from every read.
  const s = fileSeat();
  await s.d.apply(savedCreate("kept"));
  let servers: { name: string; scope: string; state: "connected" }[] | undefined;
  let serversComplete: true | undefined;
  const feed = {
    unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {},
    request: async (a: { op: string; id?: string }) => ({ id: a.id, op: "policy", effective: {}, rules: [], hooks: [], session: "s",
      ...(servers ? { servers } : {}), ...(serversComplete ? { serversComplete } : {}) }),
  };
  const native = interactiveNative(() => feed as never, undefined, s.saved);
  let notified = 0;
  native.watchNative?.(() => { notified++; });
  await new Promise((r) => setTimeout(r, 20));
  const page = await admitted(native, { kind: "mcp", limit: 20 });
  const keptRow = page.items.find((r) => r.title === "kept");
  const d = claudeMcp({ row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: native.mcpComplete, saved: s.saved });
  const removed = keptRow ? await d.apply(savedRemove(keptRow.id)) : undefined;
  check("with policy but no server list, the MCP view is offered, its saved rows show and a saved remove works",
    native.kinds.has("mcp") && removed?.durable === "proved" && !("kept" in held(s.path)), { kinds: [...native.kinds], removed });
  servers = [{ name: "x", scope: "user", state: "connected" }];
  await native.read({ kind: "mcp", limit: 20 });
  const lockedBefore = d.cells().templates.every((t) => t.persistence.length === 0);
  serversComplete = true;
  await native.read({ kind: "mcp", limit: 20 });
  const openAfter = d.cells().templates.some((t) => t.persistence.some((p) => p.value === "saved"));
  check("after an incomplete list, a view read that gets a complete one unlocks saved create", lockedBefore && openAfter, { lockedBefore, openAfter });
  const plainNative = interactiveNative(() => ({ ...feed, request: async (a: { op: string; id?: string }) => ({ id: a.id, op: "policy", effective: {}, rules: [], hooks: [], session: "s" }) }) as never);
  plainNative.watchNative?.(() => {});
  await new Promise((r) => setTimeout(r, 20));
  check("(control) with no seat file and no server list the MCP view is not offered", !plainNative.kinds.has("mcp"), [...plainNative.kinds]);
  void notified;
}
{
  // P6: no mod, and a policy read that fails, still show the saved rows and remove one.
  const s = fileSeat();
  await s.d.apply(savedCreate("a1"));
  await s.d.apply(savedCreate("a2"));
  const failing = { unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {}, request: async () => { throw new Error("policy failed"); } };
  for (const [label, feedOf] of [["no mod", () => undefined], ["a failed policy read", () => failing]] as const) {
    const native = interactiveNative(feedOf as never, undefined, s.saved);
    native.watchNative?.(() => {});
    await new Promise((r) => setTimeout(r, 20));
    const name = label === "no mod" ? "a1" : "a2";
    const row = (await admitted(native, { kind: "mcp", limit: 20 })).items.find((r) => r.title === name);
    const d = claudeMcp({ row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: native.mcpComplete, saved: s.saved });
    const removed = row ? await d.apply(savedRemove(row.id)) : undefined;
    check(`with ${label}, the seat offers mcp, its saved rows show and a saved remove works, and saved create is not offered`,
      native.kinds.has("mcp") && native.unsupported?.() === undefined && removed?.durable === "proved" && !(name in held(s.path))
      && d.cells().templates.every((t) => t.persistence.length === 0), { kinds: [...native.kinds], removed });
  }
  const bare = interactiveNative(() => undefined);
  check("(control) with no seat file and no mod, nothing is offered", !bare.kinds.has("mcp") && bare.unsupported?.() !== undefined);
}
{
  // X3: with no mod, a seat with a seat file offers mcp alone; with the mod served, the base kinds too.
  const s = fileSeat();
  const alone = interactiveNative(() => undefined, undefined, s.saved);
  alone.watchNative?.(() => {});
  await new Promise((r) => setTimeout(r, 20));
  const readable = (await alone.read({ kind: "mcp", limit: 5 })).items.length >= 0;
  const served = { unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {},
    request: async (a: { op: string; id?: string }) => ({ id: a.id, op: "policy", effective: {}, rules: [], hooks: [], session: "s", servers: [] }) };
  const withMod = interactiveNative(() => served as never, undefined, s.saved);
  withMod.watchNative?.(() => {});
  await new Promise((r) => setTimeout(r, 20));
  check("with no mod and a seat file the catalog is mcp alone and its saved rows read (control: with the mod served, the base kinds are offered too)",
    [...alone.kinds].join() === "mcp" && readable && ["mcp", "sessions", "rules", "hooks", "settings"].every((k) => withMod.kinds.has(k as never)), { alone: [...alone.kinds], withMod: [...withMod.kinds] });
}
{
  // P10: a failed read clears completeness, and a create that cannot read the list writes nothing.
  const s = fileSeat();
  let fail = false;
  const feed = { unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {},
    request: async (a: { op: string; id?: string }) => {
      if (fail) throw new Error("policy failed");
      return { id: a.id, op: "policy", effective: {}, rules: [], hooks: [], session: "s", servers: [], serversComplete: true };
    } };
  const native = interactiveNative(() => feed as never, undefined, s.saved);
  native.watchNative?.(() => {});
  await new Promise((r) => setTimeout(r, 20));
  const d = claudeMcp({ row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: native.mcpComplete, saved: s.saved });
  await native.read({ kind: "mcp", limit: 5 });
  const offeredFirst = d.cells().templates.some((t) => t.persistence.some((p) => p.value === "saved"));
  fail = true;
  await native.read({ kind: "sessions", limit: 5 }).catch(() => undefined);
  const offeredAfterFail = d.cells().templates.some((t) => t.persistence.some((p) => p.value === "saved"));
  const before = readSeatMcp(s.path).digest;
  // The offer said yes a moment ago; the create's own read now fails.
  const raced = claudeMcp({ row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: () => true, saved: s.saved });
  const refused = await refusal(raced.apply(savedCreate("blind")));
  fail = false;
  await native.read({ kind: "mcp", limit: 5 });
  const offeredAgain = d.cells().templates.some((t) => t.persistence.some((p) => p.value === "saved"));
  check("a complete read, then a failed one: saved create is no longer offered, and a create whose list read fails refuses locked with the file unchanged (control: a complete read offers it again)",
    offeredFirst && !offeredAfterFail && refused === "locked" && readSeatMcp(s.path).digest === before && offeredAgain, { offeredFirst, offeredAfterFail, refused, offeredAgain });
}
{
  // P11: the byte cap counts the compact form a write produces.
  const s = fileSeat();
  const bloat: Record<string, unknown> = {};
  // Each 1e20 is 4 bytes in the file and 21 in the compact form a write produces.
  for (let i = 0; i < 200; i++) bloat[`b${i}`] = { type: "stdio", command: "c", args: [], n: Array(240).fill(0) };
  const rawText = JSON.stringify({ mcpServers: bloat }).replace(/\b0\b/g, "1e20");
  plant(s.path, rawText);
  const encoded = Buffer.byteLength(JSON.stringify(JSON.parse(rawText)));
  let swollen = "read";
  try { readSeatMcp(s.path); } catch { swollen = "refused"; }
  const swollenLaunch = s.launched();
  const ok = fileSeat();
  writeSeatMcp(ok.path, "one", { type: "stdio", command: "c", args: [] }, hooksFor());
  writeSeatMcp(ok.path, "two", { type: "stdio", command: "c", args: [] }, hooksFor());
  const removed = await ok.d.apply(savedRemove(ok.rowOf("one")!));
  check("a file under the cap whose compact form is over it is refused at read with no copy (control: a file under the cap in both forms passes, and removing an entry succeeds)",
    rawText.length <= SEAT_MCP_FILE_MAX_BYTES && encoded > SEAT_MCP_FILE_MAX_BYTES && swollen === "refused" && swollenLaunch.args.length === 0
    && removed.durable === "proved", { raw: rawText.length, encoded, swollen });
}
{
  // P16: only a probe changes the catalog, probes run one at a time, and a read never fences itself.
  const s = fileSeat();
  const RT = "rt-p16";
  const reader = { self: false, caller: "alice.web.1", envelopeId: "e1", runtimeId: RT };
  const budget = () => ({ deadlineMs: 30_000, receivedAt: performance.now() });
  const policyOf = (a: { id?: string }, extra: Record<string, unknown> = {}) =>
    ({ id: a.id, op: "policy", effective: {}, rules: [], hooks: [], session: "s", servers: [], serversComplete: true, ...extra });
  {
    // The first probe fails, then an MCP page read succeeds through the real native lane.
    let fail = true, requests = 0;
    const feed = { unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {},
      request: async (a: { op: string; id?: string }) => { requests++; if (fail) throw new Error("first probe failed"); return policyOf(a); } };
    const native = interactiveNative(() => feed as never, undefined, s.saved);
    const lane = new NativeLane({ warn: () => {} });
    lane.bindRuntime({ id: RT, startedAt: 1 });
    lane.attach(native, true);
    await new Promise((r) => setTimeout(r, 20));
    const before = [...native.kinds].join();
    fail = false;
    const page = await lane.read({ runtimeId: RT, kind: "mcp" } as never, budget(), reader);
    await new Promise((r) => setTimeout(r, 20));
    const base = ["sessions", "rules", "hooks", "settings"];
    check("after a failed first probe, a successful MCP page read is returned, not fenced, and the probe it asks for restores the base kinds",
      before === "mcp" && page.ok && base.every((k) => native.kinds.has(k as never)) && native.mcpComplete(), { before, page: page.ok ? "ok" : page, after: [...native.kinds] });
    const sent = requests;
    const quiet = await lane.read({ runtimeId: RT, kind: "mcp" } as never, budget(), reader);
    await new Promise((r) => setTimeout(r, 20));
    check("(control) a read whose capabilities match the catalog sends one request for itself, asks for no probe and fences nothing",
      quiet.ok && requests - sent === 1, { quiet: quiet.ok ? "ok" : quiet, requests: requests - sent });
  }
  {
    // A probe asked for while one runs: the replies differ, and the catalog ends at the later probe's.
    const replies: { resolve: (v: unknown) => void; extra: Record<string, unknown>; id?: string }[] = [];
    let n = 0;
    let watcher: (() => void) | undefined;
    const feed = { unsupported: () => undefined, awaiting: () => false, watch: (l: () => void) => { watcher = l; return () => {}; }, stream: () => {},
      request: (a: { op: string; id?: string }) => new Promise((resolve) => {
        replies.push({ resolve, extra: n++ === 0 ? { rewind: true } : {}, id: a.id });
      }) };
    const native = interactiveNative(() => feed as never, undefined, s.saved);
    native.watchNative?.(() => {});
    watcher?.();
    await new Promise((r) => setTimeout(r, 10));
    const inFlight = replies.length;
    replies[0]!.resolve(policyOf(replies[0]!, replies[0]!.extra));
    await new Promise((r) => setTimeout(r, 10));
    replies[1]?.resolve(policyOf(replies[1]!, replies[1]!.extra));
    await new Promise((r) => setTimeout(r, 10));
    check("a probe asked for while another runs waits for it, and the catalog ends at the later probe's reply",
      inFlight === 1 && replies.length === 2 && !native.kinds.has("checkpoints") && native.kinds.has("sessions"), { inFlight, probes: replies.length, kinds: [...native.kinds] });
  }
  {
    // P21: a row offers only actions in the dispatcher's current set.
    let renamable = false;
    const feed = { unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {},
      request: async (a: { op: string; id?: string }) => policyOf(a, renamable ? { renamable: true } : {}) };
    const native = interactiveNative(() => feed as never, async () => true, s.saved);
    const lane = new NativeLane({ warn: () => {} });
    lane.bindRuntime({ id: "rt-p21", startedAt: 1 });
    lane.attach(native, true);
    await new Promise((r) => setTimeout(r, 20));
    const who = { ...reader, runtimeId: "rt-p21" };
    renamable = true;
    const first = await lane.read({ runtimeId: "rt-p21", kind: "sessions" } as never, budget(), who);
    await new Promise((r) => setTimeout(r, 20));
    const second = await lane.read({ runtimeId: "rt-p21", kind: "sessions" } as never, budget(), who);
    const offers = (pg: typeof first) => (pg.ok && "items" in pg.data ? (pg.data.items as { actions: { action: string }[] }[])[0]?.actions.map((x) => x.action).join() : "page refused");
    check("a sessions read whose reply says renamable before the probe published it is returned with no rename offer; after the probe, a read offers it (control: the lane rejects neither page)",
      first.ok && offers(first) === "" && second.ok && offers(second) === "session-rename", { first: offers(first), second: offers(second) });
  }
  {
    // P29 and P32: the loss case. After a probe published rename, the first read whose reply has lost
    // renamable may still offer it; a rename sent then reaches the mod and is refused failed-precondition
    // by its own /rename check, with no rename run. The read's probe withdraws rename, and the next read offers nothing
    // under a new revision.
    let renamable = true, renamed = 0, asked = 0, modRefused = 0;
    const feed = { unsupported: () => undefined, awaiting: () => false, watch: () => () => {}, stream: () => {},
      request: async (a: { op: string; id?: string }) => {
        if (a.op === "rename") {
          asked++;
          if (!renamable) { modRefused++; return { id: a.id, op: "rename", outcome: "refused", reason: "this session cannot be renamed now" }; }
          renamed++;
          return { id: a.id, op: "rename", outcome: "started", session: "s" };
        }
        return policyOf(a, renamable ? { renamable: true } : {});
      } };
    const native = interactiveNative(() => feed as never, async () => true, s.saved);
    const lane = new NativeLane({ warn: () => {} });
    lane.bindRuntime({ id: "rt-p29", startedAt: 1 });
    lane.attach(native, true);
    await new Promise((r) => setTimeout(r, 20));
    const who = { ...reader, runtimeId: "rt-p29" };
    const published = native.actions?.has("session-rename") === true;
    renamable = false;
    type Page = { revision: string; items: { id: string; actions: { action: string }[] }[] };
    const pageOf = (pg: Awaited<ReturnType<typeof lane.read>>) => (pg.ok && "items" in pg.data ? pg.data as unknown as Page : undefined);
    // The rename is sent as soon as the page is back, before the read's deferred probe has run, so it
    // meets the stale offer the page showed.
    let actPromise: ReturnType<typeof lane.act> | undefined;
    const lost = await lane.read({ runtimeId: "rt-p29", kind: "sessions" } as never, budget(), who).then((pg) => {
      const page = pageOf(pg);
      if (page?.items[0]?.actions.some((x) => x.action === "session-rename"))
        actPromise = lane.act({ runtimeId: "rt-p29", revision: page.revision, key: "k".repeat(16), action: "session-rename",
          resourceId: page.items[0].id, args: { title: "New title" } } as never, budget(), who);
      return pg;
    });
    const lostPage = pageOf(lost);
    let refused: unknown = "not sent";
    if (actPromise) {
      const sent = await actPromise;
      refused = sent.ok ? (sent.data as { state: unknown }).state : sent;
    }
    await new Promise((r) => setTimeout(r, 20));
    const next = await lane.read({ runtimeId: "rt-p29", kind: "sessions" } as never, budget(), who);
    const nextPage = pageOf(next);
    const offersOf = (pg: ReturnType<typeof pageOf>) => pg?.items[0]?.actions.map((x) => x.action).join() ?? "page refused";
    // The first read after the loss still offers rename (published state alone), so the send is made.
    // P32: it must reach the mod and be refused there: the fake mod received one rename request and
    // answered refused, and the action settles refused failed-precondition. The lane's stale-revision
    // refusal is not accepted in its place.
    const r = refused as { code?: string; status?: string } | string;
    const refusedOk = typeof r === "object" && r !== null && r.status === "refused" && r.code === "failed-precondition" && asked === 1 && modRefused === 1;
    check("after a probe published rename and the reply loses renamable, a rename sent against the first read's offer reaches the mod, which refuses it failed-precondition, with no rename run; after the read's probe, actions drop rename and the next read offers nothing under a new revision",
      published && lost.ok && offersOf(lostPage) === "session-rename" && refusedOk && renamed === 0 && native.actions?.has("session-rename") === false
      && next.ok && offersOf(nextPage) === "" && nextPage?.revision !== lostPage?.revision,
      { published, lostOffers: offersOf(lostPage), refused, asked, modRefused, renamed, after: [...(native.actions ?? [])], nextOffers: offersOf(nextPage) });
  }
  {
    // P22: a reader that disconnects during a running probe ends at mcp alone, and the lane hears it.
    let connected = true;
    let watcher: (() => void) | undefined;
    let pending: { reject: (e: Error) => void } | undefined;
    const feed = { unsupported: () => (connected ? undefined : "the reader left"), awaiting: () => false,
      watch: (l: () => void) => { watcher = l; return () => {}; }, stream: () => {},
      request: (a: { op: string; id?: string }) => (pending ? new Promise((_, reject) => { pending = { reject }; }) : Promise.resolve(policyOf(a, { rewind: true, renamable: true }))) };
    const native = interactiveNative(() => feed as never, async () => true, s.saved);
    let notifies = 0;
    native.watchNative?.(() => { notifies++; });
    await new Promise((r) => setTimeout(r, 20));
    const served = [...native.kinds].join(), servedActions = native.actions?.size ?? 0;
    // A probe is running when the reader leaves: the watcher queues another, then the request fails.
    pending = { reject: () => {} };
    watcher?.();
    await new Promise((r) => setTimeout(r, 5));
    // The feed runs its watchers first: they queue a probe behind the running one and notify with the
    // old catalog. Only then is the pending request rejected and the queued probe resets the view.
    connected = false;
    watcher?.();
    const afterWatch = notifies;
    const kindsAtWatch = [...native.kinds].join();
    pending.reject(new Error("reader gone"));
    await new Promise((r) => setTimeout(r, 20));
    check("a saved-file seat whose reader disconnects during a running probe ends at mcp alone with no actions, and the reset itself notifies (control: the served catalog had the base kinds and actions, and the watcher's own notify still saw them)",
      served.includes("sessions") && servedActions > 0 && kindsAtWatch.includes("sessions")
      && [...native.kinds].join() === "mcp" && (native.actions?.size ?? 0) === 0 && notifies > afterWatch,
      { served, kindsAtWatch, kinds: [...native.kinds], actions: [...(native.actions ?? [])], resetNotifies: notifies - afterWatch });
  }
}
{
  // P13: a file whose compact form Cotal cannot produce is refused whole.
  const s = fileSeat();
  let deep = "0";
  for (let i = 0; i < 20_000; i++) deep = `[${deep}]`;
  plant(s.path, `{"mcpServers":{"deep":${deep},"ok":{"type":"stdio","command":"c","args":[]}}}`);
  let error: unknown;
  try { readSeatMcp(s.path); } catch (e) { error = e; }
  const launch = s.launched();
  const shallow = fileSeat();
  plant(shallow.path, JSON.stringify({ mcpServers: { bad: [[1]], also: "x", ok: { type: "stdio", command: "c", args: [] } } }));
  const shallowLaunch = shallow.launched();
  const copy = shallowLaunch.args.length ? Object.keys(JSON.parse(readFileSync(shallowLaunch.args[1]!, "utf8")).mcpServers).join() : "";
  check("a file with one deeply nested entry under the byte cap is refused at read as unsafe and gives no copy (control: shallow malformed siblings are skipped per entry)",
    error instanceof SeatMcpUnsafe && launch.args.length === 0 && copy === "ok", { error: String(error), copy });
}
{
  // P9: the structured seat's saved create follows its last mcp_status read.
  const s = fileSeat();
  let inventory = false;
  const native = structuredNative(async () => (inventory ? { mcpServers: [] } : {}), () => "default", undefined, undefined, undefined, s.saved);
  const d = claudeMcp({ row: native.mcpRow, savedRow: native.savedRow, live: native.mcpLive, complete: native.mcpComplete, saved: s.saved });
  await native.read({ kind: "mcp", limit: 20 });
  const without = d.cells().templates.every((t) => t.persistence.length === 0);
  inventory = true;
  await native.read({ kind: "mcp", limit: 20 });
  const withList = d.cells().templates.some((t) => t.persistence.some((p) => p.value === "saved"));
  const noCallback = claudeMcp({ row: () => undefined, live: async () => [], saved: s.saved }).cells().templates.every((t) => t.persistence.length === 0);
  check("a status reply with no inventory renders the saved page and offers no saved create; after one with an inventory, it is offered; no callback means incomplete",
    without && withList && noCallback, { without, withList, noCallback });
}
{
  // P7 and P8: 256 entries per file, compact writes, and a worst-case report that the seat still reads.
  const s = fileSeat();
  const entries: Record<string, unknown> = {};
  for (let i = 0; i < 256; i++) entries[`s${i}`] = { type: "stdio", command: "c", args: [] };
  plant(s.path, JSON.stringify({ mcpServers: entries }));
  const r257 = await refusal(s.d.apply(savedCreate("one-more", undefined, open, { transport: "stdio", command: "c" })));
  check("a saved create that would add a 257th entry refuses full (control: the file of 256 reads)", r257 === "full" && Object.keys(readSeatMcp(s.path).servers).length === 256, r257);
  entries.s256 = { type: "stdio", command: "c", args: [] };
  plant(s.path, JSON.stringify({ mcpServers: entries }));
  let over = "read";
  try { readSeatMcp(s.path); } catch { over = "refused"; }
  const overLaunch = s.launched();
  check("a file of 257 entries is refused whole and the launch passes no copy", over === "refused" && overLaunch.args.length === 0, over);
  // Worst case under both bounds: 256 malformed entries with the longest names a full file allows.
  const worst: Record<string, unknown> = {};
  const nameLen = Math.floor((SEAT_MCP_FILE_MAX_BYTES - 64) / 256) - 8;
  for (let i = 0; i < 256; i++) worst[`${String(i).padStart(3, "0")}${"n".repeat(nameLen - 3)}`] = 0;
  const text = JSON.stringify({ mcpServers: worst });
  plant(s.path, text);
  const artifacts: string[] = [];
  const launch = seatMcpLaunch({ workspaceRoot: s.root, lifecycleUid: UID, envAllow: [], childEnv: {}, exclusive: false, consent: true, operator: ["cotal"] }, artifacts)!;
  const report = seatMcpFromEnv({ ...launch.env, COTAL_WORKSPACE_ROOT: s.root, COTAL_LIFECYCLE_UID: UID })!.report;
  check("a full file of 256 malformed entries gives a report the seat reads back, with all 256 rows",
    text.length <= SEAT_MCP_FILE_MAX_BYTES && report !== undefined && Object.keys(report.entries).length === 256, { size: text.length });
  discardLaunchArtifacts(artifacts);
  // P8: a compact file near the cap with a malformed sibling; removing the sibling succeeds.
  const near: Record<string, unknown> = { broken: 1 };
  const big = "x".repeat(4000);
  for (let i = 0; Buffer.byteLength(JSON.stringify({ mcpServers: near })) < SEAT_MCP_FILE_MAX_BYTES - 5000; i++) near[`f${i}`] = { type: "stdio", command: big, args: [] };
  plant(s.path, JSON.stringify({ mcpServers: near }));
  const ids = new Map<string, SavedServer>();
  const rows = savedMcpRows({ path: s.path }, [], Buffer.alloc(32, 9), ids);
  const brokenRow = rows.find((r) => [...ids.entries()].some(([id, v]) => id === r.id && v.name === "broken"))!;
  const d = claudeMcp({ row: () => undefined, savedRow: (id) => ids.get(id), live: async () => [], complete: () => true, saved: { path: s.path, refs: new Set(), report: { operator: [], entries: {} } } });
  const removed = await d.apply(savedRemove(brokenRow.id));
  const pastCap = await refusal(d.apply(savedCreate("toobig", undefined, open, { transport: "stdio", command: big, args: [big, big] })));
  check("writes are compact: removing a malformed sibling from a compact file near the cap succeeds (control: a create past the cap refuses full)",
    removed.durable === "proved" && !readFileSync(s.path, "utf8").includes("\n") && pastCap === "full", { removed, pastCap });
}
{
  // Z1 and Z4 for the interactive worker: only launch material it parsed, carrying the control key,
  // reads the consent.
  const material = writeLaunchMaterial({ servers: "nats://127.0.0.1:4222", controlKey: "k".repeat(43), controlVersion: CONTROL_PROTOCOL_VERSION });
  const launched = { [LAUNCH_MATERIAL_ENV]: material, COTAL_CONTROL_SOCKET: "/tmp/c.sock" };
  check("a link, a hand-configured seat and a whitespace pointer with a direct key, each with COTAL_MCP_FROM_CLOUD=1, are off (control: a launched seat with 1 is allowed, with 0 off)",
    interactiveSeatConsent({ COTAL_LINK: "cotal://t@127.0.0.1:4222/s", COTAL_MCP_FROM_CLOUD: "1" }) === "off"
    && interactiveSeatConsent({ COTAL_NAME: "hand", COTAL_SERVERS: "nats://127.0.0.1:4222", COTAL_MCP_FROM_CLOUD: "1" }) === "off"
    && interactiveSeatConsent({ [LAUNCH_MATERIAL_ENV]: "  ", COTAL_CONTROL_SOCKET: "/tmp/c.sock", COTAL_CONTROL_KEY: "k".repeat(43), COTAL_CONTROL_VERSION: "1", COTAL_MCP_FROM_CLOUD: "1" }) === "off"
    && interactiveSeatConsent({ ...launched, COTAL_LINK: "cotal://t@127.0.0.1:4222/s", COTAL_MCP_FROM_CLOUD: "1" }) === "off"
    && interactiveSeatConsent({ ...launched, COTAL_MCP_FROM_CLOUD: "1" }) === "allowed" && interactiveSeatConsent({ ...launched, COTAL_MCP_FROM_CLOUD: "0" }) === "off");
  discardLaunchMaterial(material);
}

console.log("\nclaude exclusive launch");
{
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-excl-"));
  const artifacts: string[] = [];
  const input = { workspaceRoot: root, lifecycleUid: UID, envAllow: ["MY_TOKEN"], childEnv: {}, consent: true, operator: ["cotal"] };
  const exclusive = seatMcpLaunch({ ...input, exclusive: true }, artifacts)!;
  const ordinary = seatMcpLaunch({ ...input, exclusive: false }, artifacts)!;
  check("an exclusive launch gets no seat file and its env says so; control: a non-exclusive launch names the file",
    exclusive.env[SEAT_MCP_EXCLUSIVE_ENV] === "1" && exclusive.env[SEAT_MCP_FILE_ENV] === undefined && ordinary.env[SEAT_MCP_FILE_ENV] === seatMcpPath(root, UID));
  const exclusiveCells = claudeMcp({ row: () => undefined, live: async () => [], noSaved: seatMcpAbsence(exclusive.env)! }).cells();
  check("saved is not offered on an exclusive seat and the reason names exclusive MCP",
    exclusiveCells.templates.every((t) => typeof t.availability === "object" && /exclusive MCP/.test(t.availability.locked) && t.persistence.length === 0));
  discardLaunchArtifacts(artifacts);
}
{
  // The real interactive launch, in a workspace with a lifecycle and one saved entry.
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-excl-launch-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["x.cjs"] } } }));
  writeSeatMcp(seatMcpPath(root, UID)!, "kept", { type: "stdio", command: "srv", args: [] }, hooksFor());
  const prior = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, COTAL_HOME: process.env.COTAL_HOME };
  process.env.CLAUDE_CONFIG_DIR = join(root, "profile");
  process.env.COTAL_HOME = join(root, "home");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  const launch = (extra: Record<string, unknown>) => claudeConnector.buildLaunch({
    space: "excl_smoke", name: "seat", events: false, cwd, workspaceRoot: root, lifecycleUid: UID, mcpFromCloud: true, ...extra,
  } as never) as { args: string[]; env?: Record<string, string>; artifacts?: string[] };
  const built: { artifacts?: string[] }[] = [];
  try {
    const excl = launch({ mcpServersExclusive: true });
    const strict = launch({ launchOptions: { "strict-mcp-config": "" } });
    const plain = launch({});
    built.push(excl, strict, plain);
    const configs = (args: string[]) => args.flatMap((a, i) => (a === "--mcp-config" ? [args[i + 1]!] : []));
    const seatPath = seatMcpPath(root, UID)!;
    const first = configs(plain.args)[0]!;
    check("the interactive launch names the launch copy, never the seat file, and passes it before the operator's config",
      !configs(plain.args).includes(seatPath) && configs(plain.args).length === 2 && !first.startsWith("{")
      && Object.keys(JSON.parse(readFileSync(first, "utf8")).mcpServers).join() === "kept" && plain.env?.[SEAT_MCP_FILE_ENV] === seatPath, configs(plain.args));
    check("an exclusive launch and a --strict-mcp-config passthrough both get no seat file and the exclusive marker (control: the plain launch has the file)",
      excl.env?.[SEAT_MCP_EXCLUSIVE_ENV] === "1" && strict.env?.[SEAT_MCP_EXCLUSIVE_ENV] === "1" && strict.env?.[SEAT_MCP_FILE_ENV] === undefined
      && configs(strict.args).length === 1, { strict: configs(strict.args) });
  } finally {
    for (const spec of built) discardLaunchArtifacts(spec.artifacts ?? []);
    for (const [k, v] of Object.entries(prior)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
{
  // A change the lane gave up before it was handed over makes no native call at all.
  const counted = (expired: boolean) => {
    const f = fakeClaude();
    let calls = 0;
    const ask = (r: { subtype: string } & Record<string, unknown>) => { calls++; return f.ask(r); };
    const d = claudeMcp({ ask, row: (id) => f.rows.get(id), live: async () => mcpInventory(await ask({ subtype: "mcp_status" })) });
    return { d, f, calls: () => calls, request: { ...create("late"), expired: () => expired } };
  };
  const gone = counted(true);
  const r = await refusal(gone.d.apply(gone.request));
  const live = counted(false);
  const ok = await live.d.apply(live.request);
  check("a session create with expired() true is refused busy with no mcp_status read and no mcp_set_servers (control: expired() false applies)",
    r === "busy" && gone.calls() === 0 && gone.f.sent.length === 0 && ok.live === "proved" && live.f.sent.length === 1, { r, calls: gone.calls() });
}
finish();
