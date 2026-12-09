import { isDeepStrictEqual } from "node:util";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { chatSubject, DISPLAY_LABEL_RESTORE_EMPTY, displayLabelBucket, displayLabelStream, displayLabelStreamConfig, invokeCommand, type IssuedCaller, type ResolvedService } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";
import { callLabelPurge } from "./_display-label-purge.js";

type Caller = { nc: NatsConnection; issued: IssuedCaller; resolved: ResolvedService };
type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Reply = { ok: boolean; data?: unknown; error?: { code: string; outcome?: string; message: string } };
type Fixture = { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; writer: NatsConnection; admin: Caller;
  setAdmin(enabled: boolean): void; check: Check };

const refused = { code: "permission-denied", outcome: "not-executed", message: "You are not authorized to purge that channel." };
const unreadable = { code: "unavailable", outcome: "not-executed", message: "The display label state could not be read." };

function hold() {
  let release!: () => void, entered!: () => void;
  const paused = new Promise<void>(resolve => { entered = resolve; });
  const resumed = new Promise<void>(resolve => { release = resolve; });
  return { release, paused, wait: async () => { entered(); await resumed; } };
}

export async function checkPurgeAuditAndChecks(f: Fixture) {
  const { space, writer, admin, check } = f;
  const stream = displayLabelStream(space);
  const get = `$JS.API.STREAM.MSG.GET.${stream}`;
  const key = (name: string) => `$KV.${displayLabelBucket(space)}.channel.${name}`;
  const names = ["purge.audit-kinds", "purge.clear-read", "purge.check-before-write", "purge.check-before-reply", "purge.labelled"];
  const history = (name: string) => chatSubject(space, admin.issued.owner, admin.issued.actor, name);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-checks",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`, ...names.map(history),
      ...["INFO", "CREATE", "UPDATE", "DELETE"].map(verb => `$JS.API.STREAM.${verb}.${stream}`)], subscribe: [`_INBOX_${id}.>`] }) });
  for (const name of names) await client.nc.request(history(name), new TextEncoder().encode("{}"), { timeout: 3000 });
  const reader = await jetstreamManager(client.nc);
  const row = async (name: string) => { const m = await reader.streams.getMessage(stream, { last_by_subj: key(name) }); return m && { seq: m.seq,
    value: m.json<{ version: number; generation: number; labels: string[]; audit: { operation: string; principal?: { kind: string } } }>() }; };
  const edit = (name: string, tag: string) => invokeCommand(admin.nc, space, admin.resolved, "label-add", { channel: name, tag },
    { caller: admin.issued, noInstanceRepair: true, deadlineMs: 8000 }).then(result => result.reply as Reply);
  const purge = (name: string) => callLabelPurge(space, { ...admin, service: admin.resolved }, name) as Promise<Reply & { error?: Reply["error"] }>;
  const summary = (reply: Reply) => reply.ok ? "ok" : { code: reply.error?.code, outcome: reply.error?.outcome, message: reply.error?.message };
  const original = writer.request;
  try {
    const kinds = names[0]!;
    const edited = await edit(kinds, "audit");
    const afterEdit = await row(kinds);
    const purged = await purge(kinds);
    const afterPurge = await row(kinds);
    check("the stored audit of a purge names the same proved kind as an edit by the same person", edited.ok && purged.ok &&
      afterEdit?.value.audit.principal?.kind === "person" && afterPurge?.value.audit.operation === "purge" &&
      afterPurge.value.audit.principal?.kind === afterEdit.value.audit.principal?.kind, { edited: summary(edited), purged: summary(purged), afterEdit, afterPurge });

    const unread = names[1]!;
    assertOk(await edit(unread, "keep"));
    const beforeRead = await row(unread);
    let reads = 0;
    writer.request = (subject, data, opts) => {
      if (subject === get && ++reads === 2) return Promise.reject(new Error("fixture failed the clearing read with a private detail"));
      return original.call(writer, subject, data, opts);
    };
    const failed = await purge(unread);
    writer.request = original;
    check("a read error during the clearing answers the fixed unavailable refusal and never the raw error text", reads >= 2 && !failed.ok &&
      isDeepStrictEqual(summary(failed), unreadable) && isDeepStrictEqual(await row(unread), beforeRead), { failed: summary(failed), reads });

    const early = names[2]!;
    assertOk(await edit(early, "keep"));
    const beforeEarly = await row(early);
    const gap = hold();
    let seen = 0;
    writer.request = async (subject, data, opts) => {
      const reply = await original.call(writer, subject, data, opts);
      if (subject === get && ++seen === 2) await gap.wait();
      return reply;
    };
    const pendingEarly = purge(early);
    await Promise.race([gap.paused, pendingEarly.then(() => { throw new Error("the purge never reached its clearing read"); })]);
    f.setAdmin(false);
    gap.release();
    const early1 = await pendingEarly;
    writer.request = original;
    f.setAdmin(true);
    check("an admin right withdrawn before the write is refused as not executed and nothing is written", !early1.ok && isDeepStrictEqual(summary(early1), refused) &&
      isDeepStrictEqual(await row(early), beforeEarly), { early: summary(early1), beforeEarly, after: await row(early) });

    const late = names[3]!;
    assertOk(await edit(late, "keep"));
    const beforeLate = await row(late);
    const gate = hold();
    writer.request = async (subject, data, opts) => {
      const ack = await original.call(writer, subject, data, opts);
      if (subject === key(late)) await gate.wait();
      return ack;
    };
    const pendingLate = purge(late);
    await Promise.race([gate.paused, pendingLate.then(() => { throw new Error("the purge never reached its write"); })]);
    f.setAdmin(false);
    gate.release();
    const late1 = await pendingLate;
    writer.request = original;
    const fence = await row(late);
    check("an admin right withdrawn after the write is refused as executed and the fence is stored", !late1.ok &&
      isDeepStrictEqual(summary(late1), { ...refused, outcome: "executed" }) && fence?.value.version === beforeLate!.value.version + 1 &&
      fence.value.generation === fence.value.version && fence.value.labels.length === 0, { late: summary(late1), beforeLate, fence });

    assertOk(await edit(names[4]!, "keep"));
    f.setAdmin(false);
    const withLabels = await purge(names[4]!), clean = await purge("purge.clean-channel");
    await toRestoredEmpty(reader, space);
    const restored = await purge("purge.restored-channel");
    await reader.streams.delete(stream);
    await reader.streams.add(displayLabelStreamConfig(space));
    f.setAdmin(true);
    const same = [withLabels, clean, restored].map(reply => JSON.stringify(reply.error));
    check("a person without the purge right gets the identical refusal for a labelled, a clean and a restored channel", !withLabels.ok && !clean.ok && !restored.ok &&
      same.every(text => text === same[0]) && isDeepStrictEqual(summary(withLabels), refused), { same });
  } finally { writer.request = original; f.setAdmin(true); await client.close(); }
}

function assertOk(reply: Reply) { if (!reply.ok) throw new Error(`a fixture edit failed: ${JSON.stringify(reply)}`); }

async function toRestoredEmpty(jsm: JetStreamManager, space: string) {
  const stream = displayLabelStream(space);
  await jsm.streams.delete(stream);
  const config = displayLabelStreamConfig(space);
  await jsm.streams.add(config);
  const sealed = { ...config, sealed: true, description: DISPLAY_LABEL_RESTORE_EMPTY };
  await jsm.streams.update(stream, sealed);
}
