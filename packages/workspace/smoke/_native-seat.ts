/**
 * One seat for `owner-session-native-live.smoke.ts`: a real `agent` endpoint served by connector-core
 * on its own static credential, with a scripted native dispatcher in place of a harness. It runs as a
 * child process, so a respawn under the same lifecycle is a real new runtime.
 *
 * Environment: COTAL_NSEAT_SERVER, COTAL_NSEAT_SPACE, COTAL_NSEAT_CREDS (file), COTAL_NSEAT_UID,
 * COTAL_NSEAT_ACTOR, and COTAL_NSEAT_KINDS (`mcp` or `none` for a seat with no adapter).
 *
 * Stdout carries one JSON line per event: `{ ready }` with the runtime id, `{ acted }` for each action
 * the harness was handed. Stdin takes one JSON line per instruction: `change` (a native change), `hang`
 * (the next action never answers), `settle` (the hung action applied), `exit`.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CotalEndpoint, processRuntime, type NativeActionName, type NativeKind, type NativeRow } from "@cotal-ai/core";
import { openAgentEndpoint } from "../../../extensions/connector-core/src/agent-endpoint.js";
import type { CommandDispatcher } from "../../../extensions/connector-core/src/agent-commands.js";
import type { NativeActResult, NativeDispatcher, NativeSettlement } from "../../../extensions/connector-core/src/native-lane.js";

const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const say = (line: unknown): void => void process.stdout.write(`${JSON.stringify(line)}\n`);
const uid = env("COTAL_NSEAT_UID");
const actor = env("COTAL_NSEAT_ACTOR");
const adapterless = env("COTAL_NSEAT_KINDS") === "none";

const rid = (s: string) => s.padEnd(16, "0");
const row = (n: number): NativeRow => ({ id: rid(`mcp${n}`), title: `server ${n}`, scope: "project", origin: "configured", transport: "stdio",
  connection: "connected", actions: [{ action: "mcp-reconnect", availability: "enabled" }] } as NativeRow);
let snapshot = 1;
let changed: (() => void) | undefined;
let hang = false;
let hung: ((o: NativeSettlement) => void) | undefined;

const native: NativeDispatcher = {
  kinds: new Set<NativeKind>(["mcp"]),
  actions: new Set<NativeActionName>(["mcp-reconnect"]),
  watchNative(c) { changed = c; },
  async read(q) {
    const all = [0, 1, 2, 3, 4].map(row);
    const start = Number(q.position ?? 0);
    return { snapshot: `s${snapshot}`, items: all.slice(start, start + q.limit), ...(start + q.limit < all.length ? { next: String(start + q.limit) } : {}) };
  },
  act(r, settle): Promise<NativeActResult> {
    say({ acted: { action: r.action, resourceId: r.resourceId, key: r.key } });
    if (hang) {
      hang = false;
      hung = settle;
      return new Promise(() => {});
    }
    return Promise.resolve({ status: "applied" });
  },
};
const dispatcher: CommandDispatcher = { targets: new Set(), list: async () => [], dispatch: async () => {}, ...(adapterless ? {} : { native }) };

const ep = new CotalEndpoint({
  space: env("COTAL_NSEAT_SPACE"), servers: env("COTAL_NSEAT_SERVER"), creds: readFileSync(env("COTAL_NSEAT_CREDS"), "utf8"), lifecycleUid: uid,
  card: { owner: "local", actor, name: actor, kind: "agent" }, channels: [], consume: false, registerPresence: true, watchPresence: false, watchChannels: false,
});
ep.on("error", (e: Error) => say({ error: e.message }));
await ep.start();
const served = await openAgentEndpoint(ep, { warn: (m) => say({ warn: m }), dispatcher, authed: true });
say({ ready: processRuntime(uid).id });

for await (const line of createInterface({ input: process.stdin })) {
  const op = (JSON.parse(line) as { op: string }).op;
  if (op === "change") { snapshot++; changed?.(); }
  if (op === "hang") hang = true;
  if (op === "settle") hung?.({ status: "applied" });
  if (op === "exit") break;
  say({ done: op });
}
await served.close();
await ep.stop();
process.exit(0);
