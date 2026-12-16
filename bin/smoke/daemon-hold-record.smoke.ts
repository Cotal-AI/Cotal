/** The daemon's one live hold record: its token reaches only the connection that placed the hold, and a plain service hold gates nothing new. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { openVerified, readLine } from "../daemon/client.js";
import { serveDaemon } from "../daemon/server.js";
import { createSuite } from "./sentinel.mjs";

if (process.platform !== "linux") skipSuite("daemon-hold-record: live Linux socket only");
const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "hold-record-"));
Object.assign(process.env, { HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), COTAL_HOME: join(root, "cotal") });
for (const dir of [process.env.HOME!, process.env.XDG_CONFIG_HOME!, process.env.COTAL_HOME!]) mkdirSync(dir, { mode: 0o700 });
const runtime = mkdtempSync("/tmp/hold-rt-");
const paths = daemonPathsFor(process.env.COTAL_HOME!, { XDG_RUNTIME_DIR: runtime });
const logged: string[] = [];
const daemon = await serveDaemon({ paths, sessionDir: process.env.COTAL_HOME!, version: "0.0.0-hold", log: line => logged.push(line) });

type Frame = { ok: boolean; id?: string; result?: Record<string, unknown>; error?: { code: string } };
const ask = async (socket: Awaited<ReturnType<typeof openVerified>>, frame: Record<string, unknown>): Promise<Frame> => {
  socket.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
  return JSON.parse(await readLine(socket, 20_000)) as Frame;
};
const once = async (frame: Record<string, unknown>): Promise<Frame> => {
  const socket = await openVerified({ paths });
  try { return await ask(socket, frame); } finally { socket.destroy(); }
};
const closed = (socket: Awaited<ReturnType<typeof openVerified>>) => new Promise<void>(resolve => { socket.once("close", () => resolve()); socket.end(); });
const tokenOf = (frame: Frame) => typeof frame.result?.holdToken === "string" ? frame.result.holdToken : undefined;

try {
  const holder = await openVerified({ paths });
  const held = await ask(holder, { id: "hold-1", op: "service-hold-admission" });
  const first = tokenOf(held);
  check("a service hold is granted with its agent list", held.ok === true && Array.isArray(held.result?.agents));
  check("the hold reply keeps the whole status beside the token", typeof held.result?.state === "string" && typeof held.result?.protocol === "number" && typeof held.result?.version === "string");
  check("the hold reply carries a 128-bit token", first !== undefined && /^[0-9a-f]{32}$/.test(first));

  const status = await once({ id: "status-1", op: "status" });
  check("a status read while the hold is live never sees the token", status.ok === true && status.result !== undefined && !("holdToken" in status.result));
  const watcher = await openVerified({ paths });
  const watched = await ask(watcher, { id: "watch-1", op: "status-watch" });
  watcher.destroy();
  check("a status watcher never sees the token", watched.ok === true && watched.result !== undefined && !("holdToken" in watched.result));

  const changed = await once({ id: "change-1", op: "update-settings", notify: false });
  check("a plain service hold does not refuse another connection's mutation", changed.ok === true);

  await closed(holder);
  const again = await openVerified({ paths });
  const second = tokenOf(await ask(again, { id: "hold-2", op: "service-hold-admission" }));
  await closed(again);
  check("a new hold after the first closed gets a different token", second !== undefined && first !== undefined && second !== first);
  check("no token is ever logged", first !== undefined && second !== undefined && !logged.some(line => line.includes(first) || line.includes(second)));
} finally {
  await daemon.close();
}
finish();
