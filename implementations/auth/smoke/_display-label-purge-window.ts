import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as timeout } from "node:timers/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { chatStream, chatSubject, displayLabelBucket, displayLabelStream, type EpCaller } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Run = { code: number; out: string };
type Window = {
  space: string; server: string; dataAccount: { pub: string; signingSeed: string }; caller: EpCaller; directory: string;
  cliWith: (extra: Record<string, string>, ...args: string[]) => Promise<Run>;
  edit(channel: string, tag: string): Promise<{ ok: boolean; data?: unknown }>;
  setAdmin(enabled: boolean): void; writer: NatsConnection; check: Check;
};

const message = "History and any saved channel metadata were removed. The final display label clearing was not confirmed.";

export async function checkEditInPurgeWindow(f: Window) {
  const { space, caller, directory } = f;
  const cli = (...args: string[]) => f.cliWith({}, ...args);
  const history = (name: string) => chatSubject(space, caller.owner, caller.actor, name);
  const stream = chatStream(space);
  const names = ["faults.window-a", "faults.window-b", "faults.window-c"] as const;
  const fixture = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-window",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${displayLabelStream(space)}`, ...names.map(history)], subscribe: [`_INBOX_${id}.>`] }) });
  const reader = await jetstreamManager(fixture.nc);
  const script = join(directory, "hold-history-purge.cjs");
  writeFileSync(script, `const { Socket } = require("node:net");
const { existsSync, writeFileSync } = require("node:fs");
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...rest) {
  if (!Buffer.from(chunk).includes("$JS.API.STREAM.PURGE.CHAT_")) return write.call(this, chunk, ...rest);
  writeFileSync(process.env.HOLD_PURGE_MARK, "held");
  const send = () => existsSync(process.env.HOLD_PURGE_GO) ? write.call(this, chunk, ...rest) : setTimeout(send, 25);
  send();
  return true;
};
`);
  const seed = async (name: string) => {
    assert.equal((await cli("channel", "set", name, "--desc", "Purge window fixture", "--space", space, "--plain")).code, 0);
    await fixture.nc.request(history(name), new TextEncoder().encode("{}"), { timeout: 3000 });
  };
  const retained = async (name: string) => (await reader.streams.info(stream, { subjects_filter: history(name) })).state.subjects?.[history(name)] ?? 0;
  const row = async (name: string) => (await reader.streams.getMessage(displayLabelStream(space),
    { last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${name}` }))?.json<{ labels: string[]; version: number; generation: number }>();
  const cardKept = async (name: string) => (await cli("channel", "show", name, "--space", space, "--json")).out.includes("Purge window fixture");
  const purge = (name: string, extra: Record<string, string> = {}) => f.cliWith(extra, "channel", "remove", name, "--space", space, "--purge", "--yes", "--plain");
  // The CLI's history purge request leaves only after `between` ran, so the first label clearing is already stored.
  const held = async (name: string, between: () => Promise<void>) => {
    const mark = join(directory, `${name}.held`), go = join(directory, `${name}.go`);
    const pending = purge(name, { NODE_OPTIONS: `--require ${script}`, HOLD_PURGE_MARK: mark, HOLD_PURGE_GO: go });
    for (let i = 0; i < 400 && !existsSync(mark); i++) await Promise.race([timeout(50), pending.then(() => { throw new Error("purge ended before its hold"); })]);
    assert.ok(existsSync(mark), "the purge never reached the hold");
    await between();
    writeFileSync(go, "go");
    return pending;
  };
  try {
    const [a, b, c] = names;
    let edit: Awaited<ReturnType<Window["edit"]>> | undefined;
    await seed(a);
    const done = await held(a, async () => { edit = await f.edit(a, "window"); });
    const fence = await row(a);
    const recreated = await cli("channel", "set", a, "--desc", "Recreated after the window", "--space", space, "--plain");
    const listed = await cli("tags", "list", a, "--space", space, "--json");
    f.check("an edit admitted in the purge window does not outlive a purge that reported cleared", edit?.ok === true &&
      JSON.stringify(edit.data) === JSON.stringify({ channel: a, labelVersion: 2, status: "stored" }) && done.code === 0 &&
      done.out.includes("Display labels: cleared.") && await retained(a) === 0 && recreated.code === 0 && fence?.labels.length === 0 &&
      fence.generation === fence.version && fence.version === 3 && listed.code === 0 && listed.out.includes('"labels":[]'), { edit, done, fence, listed });
    await seed(b);
    const refused = await held(b, async () => { f.setAdmin(false); });
    f.setAdmin(true);
    const afterRefusal = await row(b);
    f.check("a final label clearing refused after history and metadata went exits 4 with the truthful lines", refused.code === 4 &&
      refused.out.includes(message) && refused.out.includes(`cotal tags list ${b} --space ${space}`) && await retained(b) === 0 &&
      afterRefusal?.version === 1 && !await cardKept(b), { refused, afterRefusal });
    const rerun = await purge(b);
    const last = await row(b);
    f.check("the same purge run again finishes after a refused final clearing", rerun.code === 0 && rerun.out.includes("Display labels: checked.") &&
      last?.version === 2 && last.labels.length === 0 && last.generation === 2, { rerun, last });
    await seed(c);
    const original = f.writer.request;
    let fences = 0;
    const key = `$KV.${displayLabelBucket(space)}.channel.${c}`;
    f.writer.request = async (subject, data, opts) => {
      const ack = await original.call(f.writer, subject, data, opts);
      if (subject === key && ++fences === 2) throw new Error("fixture withheld the final label fence acknowledgement");
      return ack;
    };
    let unknown: Run;
    try { unknown = await purge(c); } finally { f.writer.request = original; }
    const afterUnknown = await row(c);
    f.check("an unconfirmed final label clearing exits 3 with the list command, after history and metadata went", unknown.code === 3 &&
      unknown.out.includes(message) && unknown.out.includes(`cotal tags list ${c} --space ${space}`) && fences === 2 &&
      afterUnknown?.version === 2 && await retained(c) === 0 && !await cardKept(c), { unknown, afterUnknown, fences });
  } finally { await fixture.close(); }
}
