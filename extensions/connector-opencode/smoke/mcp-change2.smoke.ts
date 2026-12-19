/**
 * MCP session changes on a managed OpenCode v2 seat (SPEC 13.22, revision 17) against a fake OpenCode
 * server. Every case runs with its control in the same run; secret-shaped values are canaries.
 *
 * Run: pnpm smoke:opencode-mcp-change
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { Confidential, McpRefused } from "@cotal-ai/connector-core";
import { openCodeMcp, openCodeServerConfig } from "../src/mcp-change2.js";

const { check, finish } = createSuite();
const CANARY = "canary-7f3c1e9a-not-a-secret";
const key = (n: number) => `key${String(n).padStart(13, "0")}`;
const defn = (over: Record<string, unknown> = {}) => ({
  name: "docs", server: { transport: "http", url: "https://mcp.example.test/x", headers: { Authorization: { value: `Bearer ${CANARY}` } } }, ...over,
});

// ── OpenCode session cell ──
console.log("\nopencode");
{
  const servers = new Map<string, string>();
  const calls: { path: string; method: string; body?: string }[] = [];
  const dir = "/work/seat";
  const d = openCodeMcp({
    directory: () => dir, rowId: (k) => `row-${k}`.padEnd(16, "0"), changed: () => {},
    call: async (path, init) => {
      calls.push({ path, method: init?.method ?? "GET", ...(init?.body ? { body: String(init.body) } : {}) });
      const name = decodeURIComponent(/mcp\/([^/?]+)/.exec(path)?.[1] ?? "");
      if (init?.method === "PUT") servers.set(name, "connected");
      if (init?.method === "DELETE") servers.delete(name);
      if (path.includes("/disconnect")) servers.set(name, "disabled");
      return { location: { directory: dir }, data: [...servers].map(([n, s]) => ({ name: n, status: { status: s } })) };
    },
  });
  const ev = await d.apply({ key: key(1), op: "create", persistence: "session", definition: new Confidential(defn() as never) });
  check("a session create PUTs the runtime config at the seat's location and proves it connected",
    ev.live === "proved" && calls.some((c) => c.method === "PUT" && c.path.includes("location%5Bdirectory%5D") && c.body?.includes('"type":"remote"')));
  let exists: unknown;
  try { await d.apply({ key: key(2), op: "create", persistence: "session", definition: new Confidential(defn() as never) }); } catch (e) { exists = e; }
  check("the same name without replace is refused exists and sends no second PUT",
    exists instanceof McpRefused && exists.reason === "exists" && calls.filter((c) => c.method === "PUT").length === 1);
  const replaced = await d.apply({ key: key(3), op: "create", persistence: "session", definition: new Confidential(defn() as never), replace: "row-docs".padEnd(16, "0") });
  check("with replace naming its row, it is replaced", replaced.live === "proved" && calls.filter((c) => c.method === "PUT").length === 2);
  const off = await d.apply({ key: key(4), op: "disable", persistence: "session", resourceId: "row-docs".padEnd(16, "0") });
  const gone = await d.apply({ key: key(5), op: "remove", persistence: "session", resourceId: "row-docs".padEnd(16, "0") });
  check("disable proves disabled and remove proves absent", off.live === "proved" && gone.live === "proved" && !servers.has("docs"));
  let refRefused: unknown;
  try { openCodeServerConfig({ name: "a", server: { transport: "stdio", command: "s", env: { T: { ref: "X" } } } }); } catch (e) { refRefused = e; }
  check("a ref is refused on the runtime route; a literal stdio server maps to local with its command list",
    refRefused instanceof McpRefused && JSON.stringify(openCodeServerConfig({ name: "a", server: { transport: "stdio", command: "s", args: ["-x"] } })) === '{"type":"local","command":["s","-x"]}');
  check("the SSE cell is locked and saved is not offered",
    d.cells().templates.every((x) => (x.transport === "sse") === (typeof x.availability === "object") && x.persistence.every((p) => p.value === "session")));
}

finish();
