/**
 * MCP session changes on a managed OpenCode v2 seat (SPEC 13.22, revision 17) against a fake OpenCode
 * server. Every case runs with its control in the same run; secret-shaped values are canaries.
 *
 * Run: pnpm smoke:opencode-mcp-change
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, McpRefused, NativeRefused } from "@cotal-ai/connector-core";
import { openCodeMcp, openCodeServerConfig, writeMutex } from "../src/mcp-change2.js";
import { callNativeWrite } from "../src/native-writes2.js";
import type { OpenCodeApi } from "../src/opencode2-http.js";

const { check, finish } = createSuite();
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const DIR = "/work/seat";
const defn = (name = "docs") => ({ name, server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } } });
const open = () => {};
const create = (name = "docs", replace?: string, fence = open) =>
  ({ key: key(1), op: "create" as const, persistence: "session" as const, definition: new Confidential(defn(name) as never), fence, expired: () => false, ...(replace ? { replace } : {}) });
const rowOf = (name: string) => `row-${name}`.padEnd(16, "0");
const refusal = async (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => e instanceof McpRefused ? e.reason : "unknown");

/** A fake OpenCode location: rows by name, an answer location, and what a PUT leaves behind. */
function fakeOpenCode() {
  const f = {
    rows: [] as { name: string; status: string }[],
    location: { directory: DIR } as Record<string, unknown>,
    putStatus: "connected",
    calls: [] as { path: string; method: string; body?: string }[],
    gate: undefined as Promise<void> | undefined,
    reject: undefined as unknown,
    async call(path: string, init?: RequestInit): Promise<unknown> {
      f.calls.push({ path, method: init?.method ?? "GET", ...(init?.body ? { body: String(init.body) } : {}) });
      if (init?.method && f.gate) await f.gate;
      if (init?.method && f.reject) throw f.reject;
      const name = decodeURIComponent(/mcp\/([^/?]+)/.exec(path)?.[1] ?? "");
      if (init?.method === "PUT") { f.rows = f.rows.filter((r) => r.name !== name); f.rows.push({ name, status: f.putStatus }); }
      if (init?.method === "DELETE") f.rows = f.rows.filter((r) => r.name !== name);
      if (path.includes("/disconnect")) f.rows = f.rows.map((r) => r.name === name ? { ...r, status: "disabled" } : r);
      if (path.includes("/connect")) f.rows = f.rows.map((r) => r.name === name ? { ...r, status: "connected" } : r);
      return { location: f.location, data: f.rows.map((r) => ({ name: r.name, status: { status: r.status } })) };
    },
  };
  return f;
}
function seat(mutex = writeMutex(), sharedHost = false) {
  const f = fakeOpenCode();
  const d = openCodeMcp({ call: (p, i) => f.call(p, i), directory: () => DIR, rowId: (k) => rowOf(k), changed: () => {}, mutex, sharedHost });
  return { f, d, mutex };
}

console.log("\nopencode");
{
  const { f, d } = seat();
  const ev = await d.apply(create());
  check("a session create PUTs the runtime config at the seat's location and is registered with its connection",
    ev.live === "proved" && ev.connection === "connected" && f.calls.some((c) => c.method === "PUT" && c.path.includes("location%5Bdirectory%5D") && c.body?.includes('"type":"remote"')), ev);
  const exists = await refusal(d.apply(create()));
  check("the same name without replace is refused exists and sends no second PUT", exists === "exists" && f.calls.filter((c) => c.method === "PUT").length === 1);
  const replaced = await d.apply(create("docs", rowOf("docs")));
  check("with replace naming its row, it is replaced", replaced.live === "proved" && f.calls.filter((c) => c.method === "PUT").length === 2);
  const off = await d.apply({ key: key(4), op: "disable", persistence: "session", resourceId: rowOf("docs"), fence: open, expired: () => false });
  const gone = await d.apply({ key: key(5), op: "remove", persistence: "session", resourceId: rowOf("docs"), fence: open, expired: () => false });
  check("disable proves disabled and remove proves absent", off.live === "proved" && off.connection === "disabled" && gone.live === "proved" && !f.rows.some((r) => r.name === "docs"));
}
{
  const { f, d } = seat();
  f.putStatus = "needs_auth";
  const ev = await d.apply(create("auth"));
  f.putStatus = "failed";
  const failed = await d.apply(create("broken"));
  check("needs_auth after a create reports registered with needs-auth, and failed reports failed; neither is connected",
    ev.live === "proved" && ev.connection === "needs-auth" && failed.live === "proved" && failed.connection === "failed", { ev, failed });
}
{
  const { f, d } = seat();
  f.location = { directory: "/elsewhere" };
  const r = await refusal(d.apply(create()));
  f.location = { directory: DIR };
  const control = await d.apply(create());
  check("a snapshot at another location proves nothing and sends nothing; at the seat's location it applies",
    r === "unknown" && control.live === "proved" && f.calls.filter((c) => c.method === "PUT").length === 1, { r });
}
{
  const { f, d } = seat();
  f.rows = [{ name: "dup", status: "connected" }, { name: "dup", status: "connected" }];
  const r = await refusal(d.apply({ key: key(6), op: "disable", persistence: "session", resourceId: rowOf("dup"), fence: open, expired: () => false }));
  f.rows = [{ name: "dup", status: "connected" }];
  const control = await d.apply({ key: key(7), op: "disable", persistence: "session", resourceId: rowOf("dup"), fence: open, expired: () => false });
  check("two matching rows prove nothing (not-found, nothing sent); one row disables", r === "not-found" && control.live === "proved", { r });
}
{
  const { f, d } = seat();
  f.rows = [{ name: "cotal", status: "connected" }, { name: "docs", status: "connected" }];
  const reserved = await refusal(d.apply({ key: key(8), op: "remove", persistence: "session", resourceId: rowOf("cotal"), fence: open, expired: () => false }));
  const reservedCreate = await refusal(d.apply(create("cotal-x", rowOf("cotal-x"))));
  const plain = await d.apply({ key: key(9), op: "remove", persistence: "session", resourceId: rowOf("docs"), fence: open, expired: () => false });
  check("removing cotal and replacing a cotal- name are refused; removing docs is applied",
    reserved === "locked" && reservedCreate === "locked" && plain.live === "proved" && f.rows.some((r) => r.name === "cotal"), { reserved, reservedCreate });
}
{
  const mutex = writeMutex();
  const { f, d } = seat(mutex);
  let open!: () => void;
  f.gate = new Promise((r) => { open = r; });
  const order: string[] = [];
  const change = d.apply(create("slow")).then(() => order.push("mcp-change"));
  await new Promise((r) => setTimeout(r, 10));
  const legacy = mutex.run(async () => { order.push("legacy"); });
  await new Promise((r) => setTimeout(r, 10));
  const waited = order.length === 0;
  open();
  await Promise.all([change, legacy]);
  check("a legacy MCP action waits for an mcp-change in flight", waited && order.join() === "mcp-change,legacy", order);
}
{
  const { f, d } = seat();
  const shut = await refusal(d.apply(create("late", undefined, () => { throw new McpRefused("consent"); })));
  check("the fence runs after the location read and before the write: a refusing fence sends no PUT",
    shut === "consent" && f.calls.length === 1 && f.calls[0]!.method === "GET", { shut, calls: f.calls });
}
{
  const { f, d } = seat();
  f.reject = new NativeRefused("OpenCode denied the write.", "permission-denied");
  const denied = await refusal(d.apply(create("denied")));
  f.reject = new Error("connection reset");
  const lost = await refusal(d.apply(create("lost")));
  check("a write OpenCode refuses before any effect (403) is refused, not unknown; control: a lost reply stays unknown",
    denied === "locked" && lost === "unknown", { denied, lost });
}
{
  const seen: (AbortSignal | undefined)[] = [];
  const api = (async (_p: string, init?: RequestInit) => { seen.push(init?.signal ?? undefined); return {}; }) as unknown as OpenCodeApi;
  const life = new AbortController();
  await callNativeWrite(api, life.signal, { settle: true })("/w", { method: "PUT" });
  await callNativeWrite(api, life.signal)("/w", { method: "PUT" });
  check("an MCP write carries only the seat's own stop signal, never a timer (control: the legacy writer adds its 20 s timer)",
    seen[0] === life.signal && seen[1] !== life.signal, seen.map((s) => s === life.signal));
}
{
  let refRefused: unknown;
  try { openCodeServerConfig({ name: "a", server: { transport: "stdio", command: "s", env: { T: { ref: "X" } } } }); } catch (e) { refRefused = e; }
  check("a ref is refused on the runtime route; a literal stdio server maps to local with its command list",
    refRefused instanceof McpRefused && JSON.stringify(openCodeServerConfig({ name: "a", server: { transport: "stdio", command: "s", args: ["-x"] } })) === '{"type":"local","command":["s","-x"]}');
  const { d } = seat();
  check("the SSE cell is locked and saved is not offered",
    d.cells().templates.every((x) => (x.transport === "sse") === (typeof x.availability === "object") && x.persistence.every((p) => p.value === "session")));
}
{
  const shared = seat(writeMutex(), true);
  const r = await refusal(shared.d.apply(create("docs")));
  const own = seat();
  const ok = await own.d.apply(create("docs"));
  check("a root of a shared OpenCode host refuses mcp-change before any call, and every cell is locked with the shared-host reason; control: a private seat creates",
    r === "locked" && shared.f.calls.length === 0
    && [...shared.d.cells().templates, ...shared.d.cells().changes].every((c) => typeof c.availability === "object" && /shares its OpenCode server/.test(c.availability.locked))
    && ok.live === "proved", { r, calls: shared.f.calls.length });
}
{
  // A change the lane gave up while it waited for the writer makes no call at all once it gets it.
  const gone = seat();
  const r = await refusal(gone.d.apply({ ...create("late"), expired: () => true }));
  const live = seat();
  const ok = await live.d.apply({ ...create("late"), expired: () => false });
  check("apply with expired() true is refused busy with no snapshot read and no write (control: expired() false applies)",
    r === "busy" && gone.f.calls.length === 0 && ok.live === "proved" && live.f.calls.some((c) => c.method === "PUT"), { r, calls: gone.f.calls.length });
}
finish();
