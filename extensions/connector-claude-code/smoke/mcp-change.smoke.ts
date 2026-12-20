/**
 * MCP session changes on a structured Claude Code seat (SPEC 13.22, revision 17) against a fake
 * control pipe that answers `mcp_set_servers` and `mcp_status` as Claude Code does. Every case runs
 * with its control in the same run; secret-shaped values are canaries.
 *
 * Run: pnpm smoke:claude-mcp-change
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, McpRefused } from "@cotal-ai/connector-core";
import { claudeMcp, claudeServerConfig, setServersVerdict, type LiveServer } from "../src/mcp-change.js";
import { mcpInventory } from "../src/structured-native.js";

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
    keepOnRemove: new Set<string>(),
    inventory: true as boolean,
    rows: new Map<string, LiveServer>(),
    async ask(r: { subtype: string } & Record<string, unknown>): Promise<Record<string, unknown>> {
      if (r.subtype === "mcp_status")
        return h.inventory ? { mcpServers: [...loaded, ...[...dynamic].map((name) => ({ name, status: "connected", scope: "dynamic" }))] } : {};
      const want = Object.keys(r.servers as object);
      sent.push(want);
      const added: string[] = [], removed: string[] = [], errors: Record<string, string> = {};
      for (const n of want) if (!dynamic.has(n)) { if (h.refuse.has(n)) errors[n] = "refused"; else { dynamic.add(n); added.push(n); } }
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
  check("a create refused in errors is unknown, is not kept, and is not submitted again with the next change",
    refused === "unknown" && !d.owned().has("bad") && after.live === "proved" && f.sent.at(-1)?.join() === "good", { refused, sent: f.sent });
}
{
  const { f, d } = seat();
  await d.apply(create("held"));
  f.rows.set("row-held", { name: "held", scope: "dynamic", status: "connected" });
  f.keepOnRemove.add("held");
  const refused = await refusal(d.apply(remove("row-held")));
  f.keepOnRemove.clear();
  const retried = await d.apply(remove("row-held"));
  check("a remove Claude Code refuses keeps the entry, so it can be removed later (control: the retry removes it)",
    refused === "unknown" && retried.live === "proved" && !d.owned().has("held"), { refused, retried });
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
    cells.templates.every((t) => t.availability === "enabled" && t.persistence.map((p) => `${p.value}:${p.effect}`).join() === "session:now" && !t.fields.ref && !t.fields.cwd));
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
finish();
