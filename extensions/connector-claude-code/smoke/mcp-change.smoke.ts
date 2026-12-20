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
