/**
 * The thread state file, read while the thread-server fixture rewrites it. agent.smoke.ts polls that
 * file with a `title` helper while the fixture handles renames, and a read that lands between the
 * fixture's truncate and its write sees an empty file. Here the real fixture is driven through its own
 * `t3_thread_update` tool in back-to-back batches while the same read runs beside it.
 *
 * Run: npx tsx implementations/acp/smoke/thread-state-read.smoke.ts
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const BATCHES = 40, RENAMES = 500;

let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown): void => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };

const dir = mkdtempSync(join(tmpdir(), "acp-thread-state-"));
const state = join(dir, "thread.json");
writeFileSync(state, JSON.stringify({ threadId: "t3-thread-1", title: "New thread" }));
// The read agent.smoke.ts's `title` helper does.
const title = (file = state) => (JSON.parse(readFileSync(file, "utf8")) as { title: string }).title;

const fixture = fileURLToPath(new URL("./fake-thread-server.mjs", import.meta.url));
const client = new Client({ name: "thread-state-read", version: "0.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [fixture], env: { THREAD_STATE: state }, stderr: "ignore" }));

let writing = true;
const renames = (async () => {
  try {
    for (let batch = 0; batch < BATCHES; batch++)
      await Promise.all(Array.from({ length: RENAMES }, (_, i) => client.callTool({ name: "t3_thread_update", arguments: { action: "rename", title: `title-${batch}-${i}` } })));
  } finally {
    writing = false;
  }
})();

let reads = 0, failure: unknown;
while (writing && failure === undefined) {
  try {
    for (let i = 0; i < 100; i++, reads++) title();
  } catch (e) {
    failure = e;
  }
  await turn();
}
await renames;
await client.close();
rmSync(dir, { recursive: true, force: true });

if (failure !== undefined && !(failure instanceof SyntaxError)) throw failure;
check("a read of the state file while the fixture renames the thread never sees it empty", failure === undefined, `${String(failure)} after ${reads} reads`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
