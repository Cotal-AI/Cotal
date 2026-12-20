/**
 * MCP session changes on a structured Claude Code seat (SPEC 13.22, revision 17) against a fake
 * control pipe that answers `mcp_set_servers` and `mcp_status` as Claude Code does. Every case runs
 * with its control in the same run; secret-shaped values are canaries.
 *
 * Run: pnpm smoke:claude-mcp-change
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, McpRefused } from "@cotal-ai/connector-core";
import { claudeMcp, claudeServerConfig, setServersVerdict, type LiveServer } from "../src/mcp-change.js";
import { mcpInventory } from "../src/structured-native.js";
import { SEAT_MCP_EXCLUSIVE_ENV, SEAT_MCP_FILE_ENV, SEAT_MCP_FILE_MAX_BYTES, prepareSeatMcp, readSeatMcp, seatMcpAbsence, seatMcpFromEnv, seatMcpPath, writeSeatMcp } from "../src/seat-mcp-file.js";
import { claudeConnector } from "../src/extension.js";
import { discardLaunchArtifacts } from "@cotal-ai/core";

const { check, finish } = createSuite();
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const defn = (name = "docs", over: Record<string, unknown> = {}) => ({
  name, server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } }, ...over,
});
const open = () => {};
const create = (name = "docs", replace?: string, fence = open) =>
  ({ key: key(1), op: "create" as const, persistence: "session" as const, definition: new Confidential(defn(name) as never), fence, ...(replace ? { replace } : {}) });
const remove = (resourceId: string) => ({ key: key(2), op: "remove" as const, persistence: "session" as const, resourceId, fence: open });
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
  const shut = await refusal(d.apply(create("late", undefined, () => { throw new McpRefused("shared-account"); })));
  check("the fence runs after the inventory read and before mcp_set_servers: a refusing fence sends nothing",
    shut === "shared-account" && f.sent.length === 0 && !d.owned().has("late"), shut);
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
  check("setServersVerdict: errors win, then added, then removed; a reply without lists is silent",
    setServersVerdict({ added: ["a"], removed: [], errors: { a: "x" } }, "a") === "error" && setServersVerdict({ added: ["a"], removed: [] }, "a") === "added"
    && setServersVerdict({ added: [], removed: ["a"] }, "a") === "removed" && setServersVerdict({}, "a") === "silent");
}
console.log("\nclaude seat file");
const UID = "a".repeat(26);
/** A Cotal-launched seat: a workspace with the seat's private store, and a live inventory. */
function fileSeat(loaded: LiveServer[] = [], envAllow: string[] = ["MY_TOKEN"], session = false) {
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-seat-"));
  const prepared = prepareSeatMcp(root, UID, envAllow)!;
  const saved = seatMcpFromEnv(prepared.env)!;
  const rows = new Map<string, LiveServer>();
  const live = [...loaded];
  const f = fakeClaude(loaded);
  const d = claudeMcp({ row: (id) => rows.get(id), live: async () => live, saved, ...(session ? { ask: (r) => f.ask(r) } : {}) });
  return { root, path: prepared.path!, saved, rows, live, d, f };
}
const savedCreate = (name = "docs", replace?: string, fence = open, server?: unknown) =>
  ({ key: key(3), op: "create" as const, persistence: "saved" as const, definition: new Confidential({ ...defn(name), ...(server ? { server } : {}) } as never), fence, ...(replace ? { replace } : {}) });
const savedRemove = (resourceId: string, fence = open) => ({ key: key(4), op: "remove" as const, persistence: "saved" as const, resourceId, fence });
{
  const { root, path, d } = fileSeat();
  check("the launch makes the seat file empty, 0600 in a 0700 folder, under the seat's private store, and names it in the env",
    path === seatMcpPath(root, UID) && existsSync(path) && JSON.stringify(readSeatMcp(path).servers) === "{}"
    && (statSync(path).mode & 0o077) === 0 && (statSync(join(path, "..")).mode & 0o077) === 0, path);
  const ev = await d.apply(savedCreate());
  const held = readSeatMcp(path).servers.docs as { headers?: Record<string, string> } | undefined;
  check("a saved create writes only the seat file, is durable proved and live next-start",
    ev.durable === "proved" && ev.live === "next-start" && held?.headers?.Authorization === `Bearer ${CANARY}`, ev);
  check("no temporary file is left beside it", readdirSync(join(path, "..")).filter((n) => n.endsWith(".tmp")).length === 0);
  check("the person's own Claude config is never touched: no .claude.json appears in the workspace or the seat store",
    !existsSync(join(root, ".claude.json")) && !existsSync(join(path, "..", ".claude.json")));
}
{
  const { path, d } = fileSeat();
  const ok = await d.apply(savedCreate("withref", undefined, open, { transport: "stdio", command: "srv", env: { T: { ref: "MY_TOKEN" } } }));
  const refused = await refusal(d.apply(savedCreate("other", undefined, open, { transport: "stdio", command: "srv", env: { T: { ref: "HOME" } } })));
  check("a reference to an approved spawn.env name is written as ${NAME}; any other reference is refused field-unsupported",
    ok.durable === "proved" && (readSeatMcp(path).servers.withref as { env: Record<string, string> }).env.T === "${MY_TOKEN}"
    && refused === "field-unsupported" && !("other" in readSeatMcp(path).servers), refused);
  const none = fileSeat([], []);
  check("a seat with no approved names offers no reference; a seat with one does",
    none.d.cells().templates.every((t) => t.fields.ref.length === 0) && d.cells().templates.some((t) => t.fields.ref.join() === "saved"));
  check("a COTAL_ name is never an approved reference", !fileSeat([], ["COTAL_HOME", "MY_TOKEN"]).saved.refs.has("COTAL_HOME"));
}
{
  const { path, rows, live, d } = fileSeat([{ name: "docs", scope: "project", status: "connected" }]);
  rows.set("row-project-docs", { name: "docs", scope: "project", status: "connected" });
  const sameName = await refusal(d.apply(savedCreate("docs")));
  const replaceProject = await refusal(d.apply(savedCreate("docs", "row-project-docs")));
  check("a name live in another scope refuses a saved create, also with replace aimed at that scope's row",
    sameName === "exists" && replaceProject === "stale-replace" && !("docs" in readSeatMcp(path).servers), { sameName, replaceProject });
  const removeProject = await refusal(d.apply(savedRemove("row-project-docs")));
  check("a saved remove of a row from another scope is refused and the file is unchanged", removeProject === "locked");
  await d.apply(savedCreate("mine"));
  live.push({ name: "mine", scope: "dynamic", status: "connected" });
  rows.set("row-mine", { name: "mine", scope: "dynamic", status: "connected" });
  const replaced = await d.apply(savedCreate("mine", "row-mine"));
  const removed = await d.apply(savedRemove("row-mine"));
  check("replace aimed at this file's own entry replaces it, and its row removes it from the file",
    replaced.durable === "proved" && removed.durable === "proved" && !("mine" in readSeatMcp(path).servers));
}
{
  const { path, rows, d } = fileSeat();
  writeSeatMcp(path, "cotal", { type: "stdio", command: "x" }, () => {}, () => {}, () => new Error("busy"));
  rows.set("row-cotal", { name: "cotal", scope: "dynamic", status: "connected" });
  writeSeatMcp(path, "plain", { type: "stdio", command: "x" }, () => {}, () => {}, () => new Error("busy"));
  rows.set("row-plain", { name: "plain", scope: "dynamic", status: "connected" });
  const reserved = await refusal(d.apply(savedRemove("row-cotal")));
  const reservedCreate = await refusal(d.apply(savedCreate("cotal-x")));
  const plain = await d.apply(savedRemove("row-plain"));
  check("a reserved name is never removed or created in the seat file; a plain name is removed",
    reserved === "locked" && reservedCreate === "locked" && "cotal" in readSeatMcp(path).servers && plain.durable === "proved", { reserved, reservedCreate });
}
{
  const { path, d } = fileSeat();
  const fenced = await refusal(d.apply(savedCreate("late", undefined, () => { throw new McpRefused("shared-account"); })));
  check("the fence runs immediately before the rename: a refusing fence writes nothing and leaves no temporary file",
    fenced === "shared-account" && !("late" in readSeatMcp(path).servers) && readdirSync(join(path, "..")).filter((n) => n.endsWith(".tmp")).length === 0, fenced);
  const busy = (() => {
    try {
      writeSeatMcp(path, "x", { type: "stdio", command: "z" }, () => { writeFileSync(path, JSON.stringify({ mcpServers: { changed: {} } })); }, open, () => new McpRefused("busy"));
      return "written";
    } catch (e) { return e instanceof McpRefused ? e.reason : "other"; }
  })();
  writeSeatMcp(path, "steady", { type: "stdio", command: "z" }, () => {}, open, () => new McpRefused("busy"));
  check("a file that changed between the read and the rename is refused busy and nothing is written (control: an unchanged file is written)",
    busy === "busy" && !("x" in readSeatMcp(path).servers) && "steady" in readSeatMcp(path).servers, busy);
}
{
  const { path } = fileSeat();
  const target = join(path, "..", "elsewhere.json");
  writeFileSync(target, JSON.stringify({ mcpServers: {} }));
  const linked = join(path, "..", "linked.json");
  symlinkSync(target, linked);
  let linkRead = "ok";
  try { readSeatMcp(linked); } catch { linkRead = "refused"; }
  const big = join(path, "..", "big.json");
  writeFileSync(big, JSON.stringify({ mcpServers: {}, pad: "x".repeat(SEAT_MCP_FILE_MAX_BYTES) }));
  let bigRead = "ok";
  try { readSeatMcp(big); } catch { bigRead = "refused"; }
  const dir = join(path, "..", "a-folder");
  mkdirSync(dir);
  let dirRead = "ok";
  try { readSeatMcp(dir); } catch { dirRead = "refused"; }
  check("the reader refuses a link, a file over the cap and a folder; the seat file itself reads",
    linkRead === "refused" && bigRead === "refused" && dirRead === "refused" && readSeatMcp(path).digest !== "absent", { linkRead, bigRead, dirRead });
}
{
  const { path, d } = fileSeat();
  chmodSync(path, 0o644);
  const ev = await d.apply(savedCreate("widened"));
  check("a file whose mode was widened is rewritten owner-only by the write, and the write is proved", ev.durable === "proved" && (statSync(path).mode & 0o077) === 0, ev);
}
{
  const { d, f, path } = fileSeat([], ["MY_TOKEN"], true);
  const both = d.cells().templates[0]!.persistence.map((p) => `${p.value}:${p.effect}`).join();
  await d.apply(create("sessiononly"));
  await d.apply(savedCreate("savedonly"));
  check("a structured seat with a seat file offers both: session now and saved next-start, each writing its own place",
    both === "session:now,saved:next-start" && f.dynamic.has("sessiononly") && !("sessiononly" in readSeatMcp(path).servers)
    && "savedonly" in readSeatMcp(path).servers && !f.dynamic.has("savedonly"), both);
}
{
  const noFile = claudeMcp({ row: () => undefined, live: async () => [], noSaved: seatMcpAbsence({})! });
  check("a Claude with no seat file (a person's own connected Claude) offers nothing, and names why",
    noFile.cells().templates.every((t) => typeof t.availability === "object" && /not launched by Cotal/.test(t.availability.locked)));
  check("a launch with no lifecycle or workspace has no seat file, and the seat reads none from an empty env",
    prepareSeatMcp(undefined, UID) === undefined && prepareSeatMcp("/w", undefined) === undefined && seatMcpFromEnv({}) === undefined
    && seatMcpFromEnv({ [SEAT_MCP_FILE_ENV]: "/x/claude-mcp.json" })?.refs.size === 0);
  check("the seat file's name never feeds the launch's environment selection: a reference in it is not an operator declaration",
    !readFileSync(new URL("../src/user-mcp.ts", import.meta.url), "utf8").includes("seat-mcp-file")
    && !readFileSync(new URL("../src/setup.ts", import.meta.url), "utf8").includes("seat-mcp-file"));
}
{
  const { path, d } = fileSeat();
  let runs: boolean | undefined;
  const fence = (o?: { runs?: boolean }) => { runs = o?.runs; if (o?.runs) throw new McpRefused("shared-account"); };
  const off = await refusal(d.apply(savedCreate("noconsent", undefined, fence)));
  const on = await d.apply(savedCreate("consented"));
  check("a saved create asks the fence whether a server may run, so consent off refuses it and the file is unchanged; control: with consent it is written",
    off === "shared-account" && runs === true && !("noconsent" in readSeatMcp(path).servers) && on.durable === "proved", { off, runs });
}

console.log("\nclaude exclusive launch");
{
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-excl-"));
  const exclusive = prepareSeatMcp(root, UID, ["MY_TOKEN"], true)!;
  const ordinary = prepareSeatMcp(root, UID, ["MY_TOKEN"], false)!;
  check("an exclusive launch gets no seat file and its env says so; control: a non-exclusive launch gets the file and its env",
    exclusive.path === undefined && exclusive.env[SEAT_MCP_EXCLUSIVE_ENV] === "1" && exclusive.env[SEAT_MCP_FILE_ENV] === undefined
    && ordinary.path === seatMcpPath(root, UID) && ordinary.env[SEAT_MCP_FILE_ENV] === ordinary.path, { exclusive, ordinary });
  const exclusiveCells = claudeMcp({ row: () => undefined, live: async () => [], noSaved: seatMcpAbsence(exclusive.env)! }).cells();
  const ordinaryCells = claudeMcp({ row: () => undefined, live: async () => [], saved: seatMcpFromEnv(ordinary.env)! }).cells();
  check("saved is not offered on an exclusive seat and the reason names exclusive MCP; control: a non-exclusive seat offers saved",
    exclusiveCells.templates.every((t) => typeof t.availability === "object" && /exclusive MCP/.test(t.availability.locked) && t.persistence.length === 0)
    && ordinaryCells.templates.every((t) => t.availability === "enabled" && t.persistence.some((p) => p.value === "saved")));
}
{
  // The real interactive launch, with and without exclusive MCP, in a workspace with a lifecycle.
  const root = mkdtempSync(join(tmpdir(), "cotal-claude-excl-launch-"));
  const cwd = join(root, "repo");
  mkdirSync(cwd);
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["x.cjs"] } } }));
  const saved = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, COTAL_HOME: process.env.COTAL_HOME };
  process.env.CLAUDE_CONFIG_DIR = join(root, "profile");
  process.env.COTAL_HOME = join(root, "home");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  const launch = (mcpServersExclusive: boolean) => claudeConnector.buildLaunch({
    space: "excl_smoke", name: "seat", events: false, cwd, workspaceRoot: root, lifecycleUid: UID, mcpServersExclusive,
  }) as { args: string[]; env?: Record<string, string>; artifacts?: string[] };
  const built: { artifacts?: string[] }[] = [];
  try {
    const excl = launch(true);
    const plain = launch(false);
    built.push(excl, plain);
    const seatPath = seatMcpPath(root, UID)!;
    const configs = (args: string[]) => args.flatMap((a, i) => (a === "--mcp-config" ? [args[i + 1]!] : []));
    check("an exclusive interactive launch passes no seat-file --mcp-config and no seat-file env; control: a non-exclusive launch passes both",
      !configs(excl.args).includes(seatPath) && excl.env?.[SEAT_MCP_FILE_ENV] === undefined && excl.env?.[SEAT_MCP_EXCLUSIVE_ENV] === "1"
      && configs(plain.args).includes(seatPath) && plain.env?.[SEAT_MCP_FILE_ENV] === seatPath, { excl: configs(excl.args), plain: configs(plain.args) });
  } finally {
    for (const spec of built) discardLaunchArtifacts(spec.artifacts ?? []);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
finish();
