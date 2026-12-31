import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as timeout } from "node:timers/promises";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { chatStream, chatSubject, displayLabelBucket, displayLabelStream, invokeCommand, channelBucket,
  type EpCaller, type IssuedCaller, type ResolvedService } from "@cotal-ai/core";
import { actorLedgerDir, ledgerRowFilename } from "../src/ledger.js";
import { openAuthorityClient } from "../src/authority-client.js";

type Caller = { nc: NatsConnection; issued: IssuedCaller; resolved: ResolvedService };
type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Run = { code: number; out: string };
type Base = { space: string; writer: NatsConnection; check: Check; channel: string };
export type ReviewCaller = Caller;

const storeBroken = "The display label state could not be read.";
const unavailable = { code: "unavailable", outcome: "not-executed", message: "Display label authority could not be checked." };

const ask = (c: Caller, space: string, command: string, args: Record<string, unknown>, deadlineMs = 8000) => invokeCommand(c.nc, space, c.resolved, command, args,
  { caller: c.issued, noInstanceRepair: true, deadlineMs }).then(result => result.reply);
const summary = (reply: { ok: boolean; error?: { code: string; outcome?: string; message: string } }) =>
  reply.ok ? "ok" : { code: reply.error?.code, outcome: reply.error?.outcome, message: reply.error?.message };

/** A batch read over a label store that cannot be inspected answers one global refusal, for any names. */
export async function checkBrokenStoreBatch({ space, writer, check }: Base, narrow: Caller, broad: Caller) {
  const info = `$JS.API.STREAM.INFO.${displayLabelStream(space)}`;
  const original = writer.request;
  let failures = 0;
  writer.request = (subject, payload, options) => {
    if (subject === info) { failures++; return Promise.reject(new Error("fixture withheld label STREAM.INFO")); }
    return original.call(writer, subject, payload, options);
  };
  try {
    const replies = [await ask(narrow, space, "label-list-many", { channels: ["review.unreadable"] }),
      await ask(broad, space, "label-list-many", { channels: ["review.absent"] }),
      await ask(broad, space, "label-list-many", { channels: ["review.absent", "review.other"] })];
    const want = { code: "unavailable", outcome: "not-executed", message: storeBroken };
    check("a broken label store answers one global refusal on every batch, whether the names are unreadable or absent",
      replies.length === 3 && replies.every(reply => JSON.stringify(summary(reply)) === JSON.stringify(want) && reply.data === undefined) && failures >= 3, { replies: replies.map(summary), failures });
  } finally { writer.request = original; }
}

/** A grant record that cannot be read is unavailable evidence, not a definite denial. */
export async function checkCorruptPersonGrant({ space, check, channel }: Base, stateDir: string, person: EpCaller, caller: Caller, regrant: () => void) {
  const path = join(actorLedgerDir(stateDir), ledgerRowFilename(person.owner, person.actor));
  const original = readFileSync(path);
  const corrupt: unknown[] = [];
  writeFileSync(path, "{");
  try {
    for (const [command, args] of [["label-list", { channel }], ["label-list-many", { channels: [channel] }], ["label-add", { channel, tag: "corrupt:grant" }]] as const)
      corrupt.push(summary(await ask(caller, space, command, args)));
  } finally { writeFileSync(path, original); regrant(); }
  const after = await ask(caller, space, "label-list", { channel });
  check("a corrupt grant record answers unavailable with not-executed on every label command and the grant works again once restored",
    corrupt.length === 3 && corrupt.every(reply => JSON.stringify(reply) === JSON.stringify(unavailable)) && after.ok, { corrupt, after: summary(after) });
}

/** A request-time grant read must not wait for another process that holds the grant mutation lock. */
export async function checkGrantLockHeld({ space, check, channel }: Base, stateDir: string, caller: Caller) {
  const lock = join(stateDir, "managed-grant.lock");
  const holder = spawn(process.execPath, ["--input-type=module", "-e", `import { acquireLock } from "@cotal-ai/workspace";
const held = acquireLock(${JSON.stringify(lock)}, { label: "label smoke holder" });
console.log("held");
setTimeout(() => { held.release(); process.exit(0); }, 4000);`], { cwd: join(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise<void>((ready, fail) => { holder.stdout!.once("data", () => ready()); holder.once("exit", () => fail(new Error("lock holder exited early"))); });
    const start = Date.now();
    const reply = await ask(caller, space, "label-list", { channel });
    const elapsed = Date.now() - start;
    check("a label read does not wait for a live holder of the grant mutation lock", reply.ok && elapsed < 2500, { elapsed, reply: summary(reply) });
  } finally {
    if (holder.exitCode === null && holder.signalCode === null) { holder.kill("SIGKILL"); await new Promise<void>(done => holder.once("exit", () => done())); }
  }
}

/** How long a held broker call may stay held. */
const HOLD_MS = 60_000;
type Held = { release(): void; paused: Promise<void>; wait(): Promise<void> };
function hold(): Held {
  let release!: () => void, entered!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  return { release, paused, wait: async () => { entered(); await Promise.race([resumed, timeout(HOLD_MS, undefined, { ref: false }).then(() => { throw new Error("hold expired"); })]); } };
}

type Purge = Base & { server: string; dataAccount: { pub: string; signingSeed: string }; caller: EpCaller; setAdmin(enabled: boolean): void;
  cliWith(extra: Record<string, string>, ...args: string[]): Promise<Run>; edit: Caller; other: Caller };

async function purgeFixture(f: Purge, names: string[]) {
  const { space, caller } = f;
  const history = (name: string) => chatSubject(space, caller.owner, caller.actor, name);
  const stream = chatStream(space);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-review",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${displayLabelStream(space)}`, ...names.map(history)],
      subscribe: [`_INBOX_${id}.>`] }) });
  const reader = await jetstreamManager(client.nc);
  const cli = (...args: string[]) => f.cliWith({}, ...args);
  const seed = async (name: string) => {
    assert.equal((await cli("channel", "set", name, "--desc", "Purge review fixture", "--space", space, "--plain")).code, 0);
    await client.nc.request(history(name), new TextEncoder().encode("{}"), { timeout: 3000 });
  };
  const retained = async (name: string) => (await reader.streams.info(stream, { subjects_filter: history(name) })).state.subjects?.[history(name)] ?? 0;
  const row = async (name: string) => (await reader.streams.getMessage(displayLabelStream(space),
    { last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${name}` }))?.json<{ labels: string[]; version: number; generation: number }>();
  const purge = (name: string) => cli("channel", "remove", name, "--space", space, "--purge", "--yes", "--plain");
  const cardKept = async (name: string) => (await cli("channel", "show", name, "--space", space, "--json")).out.includes("Purge review fixture");
  return { client, seed, retained, row, purge, cli, cardKept };
}

/** An edit admitted before a real purge, held until the purge finished and the name was created again, restores nothing. */
export async function checkEditHeldAcrossPurge(f: Purge) {
  const name = "review.held-edit";
  const p = await purgeFixture(f, [name]);
  const key = `$KV.${displayLabelBucket(f.space)}.channel.${name}`;
  const gap = hold();
  const original = f.writer.request;
  let held = 0;
  try {
    await p.seed(name);
    const seeded = await ask(f.edit, f.space, "label-add", { channel: name, tag: "before" });
    f.writer.request = async (subject, data, opts) => {
      if (subject === key && ++held === 1) await gap.wait();
      return original.call(f.writer, subject, data, opts);
    };
    // The caller waits as long as the hold may last: the time goes to two starts of the command line, not to the service.
    const stale = ask(f.edit, f.space, "label-add", { channel: name, tag: "stale" }, HOLD_MS);
    await Promise.race([gap.paused, stale.then(() => { throw new Error("the edit never reached its write"); })]);
    const heldAt = performance.now();
    const done = await p.purge(name);
    const recreated = await p.cli("channel", "set", name, "--desc", "Recreated after the held edit", "--space", f.space, "--plain");
    console.log(`  the edit was held for ${Math.round(performance.now() - heldAt)} ms, over two starts of the command line`);
    gap.release();
    const old = await stale;
    const listed = await p.cli("tags", "list", name, "--space", f.space, "--json");
    f.check("an edit admitted before a real purge cannot restore labels once the purge finished and the name was created again",
      seeded.ok && done.code === 0 && done.out.includes("Display labels: cleared.") && await p.retained(name) === 0 && recreated.code === 0 && held === 3 &&
      !old.ok && listed.code === 0 && listed.out.includes('"labels":[]') && (await p.row(name))?.labels.length === 0, { done, old: summary(old), listed, held });
  } finally { gap.release(); f.writer.request = original; await p.client.close(); }
}

/** Admin withdrawn after the first label clearing was stored: partial, and the rerun finishes. */
export async function checkAdminLostAfterClear(f: Purge) {
  const name = "review.admin-lost";
  const p = await purgeFixture(f, [name]);
  const key = `$KV.${displayLabelBucket(f.space)}.channel.${name}`;
  const gap = hold();
  const original = f.writer.request;
  try {
    await p.seed(name);
    f.writer.request = async (subject, data, opts) => {
      const ack = await original.call(f.writer, subject, data, opts);
      if (subject === key) await gap.wait();
      return ack;
    };
    const pending = p.purge(name);
    await Promise.race([gap.paused, pending.then(() => { throw new Error("the purge never reached its label write"); })]);
    f.setAdmin(false);
    gap.release();
    const lost = await pending;
    f.writer.request = original;
    f.setAdmin(true);
    const fence = await p.row(name);
    f.check("admin lost after the label clearing exits 4 with a partial result and removes neither history nor metadata", lost.code === 4 &&
      lost.out.includes("Display labels: cleared. History and channel metadata were not removed.") && fence?.version === 1 && fence.labels.length === 0 &&
      await p.retained(name) === 1 && await p.cardKept(name), { lost, fence });
    const again = await p.purge(name);
    f.check("the same purge run again finishes after admin was lost", again.code === 0 && again.out.includes("Display labels: cleared.") &&
      await p.retained(name) === 0 && !await p.cardKept(name) && (await p.row(name))?.version === 3, { again });
  } finally { gap.release(); f.writer.request = original; f.setAdmin(true); await p.client.close(); }
}

/** A readable channel that exists only through retained history lists and edits with no registry bucket at all. */
export async function checkNoRegistryBucket({ space, check, writer }: Base, server: string, dataAccount: { pub: string; signingSeed: string },
  person: EpCaller, caller: Caller, rebuild: () => Promise<void>) {
  const name = "review.history-only";
  const subject = chatSubject(space, person.owner, person.actor, name);
  const registry = `KV_${channelBucket(space)}`;
  const client = await openAuthorityClient({ server, space, dataAccount, log: console.error, label: "smoke:no-registry",
    grants: id => ({ publish: [subject, `$JS.API.STREAM.DELETE.${registry}`, "$JS.API.INFO"], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    await client.nc.request(subject, new TextEncoder().encode("{}"), { timeout: 3000 });
    const jsm = await jetstreamManager(client.nc);
    assert.equal(await jsm.streams.delete(registry), true);
    const listed = await ask(caller, space, "label-list", { channel: name });
    const batch = await ask(caller, space, "label-list-many", { channels: [name] });
    const edited = await ask(caller, space, "label-add", { channel: name, tag: "history:only" });
    check("a channel found only through retained history lists and edits when the registry bucket is absent", listed.ok &&
      JSON.stringify(listed.data) === JSON.stringify({ channel: name, labelVersion: 0, labels: [] }) && batch.ok &&
      JSON.stringify(batch.data) === JSON.stringify({ channels: [{ channel: name, labelVersion: 0, labels: [] }] }) && edited.ok &&
      JSON.stringify(edited.data) === JSON.stringify({ channel: name, labelVersion: 1, status: "stored" }),
    { listed: summary(listed), batch: summary(batch), edited: summary(edited), writer: writer.isClosed() });
  } finally { await client.close(); await rebuild(); }
}
