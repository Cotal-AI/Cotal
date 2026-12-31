import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { channelBucket, chatStream, chatSubject, DISPLAY_LABEL_PURGE, displayLabelRows, displayLabelStream, isStreamNotFound, type EpCaller } from "@cotal-ai/core";
import { readMaintenanceJournal } from "@cotal-ai/workspace";
import { tagsCommand } from "../../cli/src/commands/tags.js";
import { openAuthorityClient } from "../src/authority-client.js";

type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;
type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Options = Pick<Parameters<typeof openAuthorityClient>[0], "server" | "space" | "dataAccount"> & {
  channel: string; cli: Cli; cliWith: (extra: Record<string, string>, ...args: string[]) => ReturnType<Cli>; root: string;
  caller: EpCaller; idpUrl: string; directory: string; check: Check;
  direct: (command: string, args: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: { code: string; message: string; details?: unknown; outcome?: string } }>;
};

const off = "Display labels are off for this space: it is still served by a restore that an earlier release began. Stop and start the mesh once; labels are then available read-only.";
const readOnly = "Display labels are read-only in this restored space.";
const unreadable = "The display label state could not be read.";
const listWording = "The display label request did not complete.";

export async function checkOwedLabels(opts: Options) {
  const { space, channel, cli, check, root } = opts;
  const label = displayLabelStream(space), chat = chatStream(space), bucket = channelBucket(space);
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const journal = () => readMaintenanceJournal(root);
  const launch = () => { const j = journal(); return j && "launch" in j ? j.launch : undefined; };
  const must = async (...args: string[]) => { const r = await cli(...args); assert.equal(r.code, 0, `${args.join(" ")}\n${r.out}`); return r.out; };
  const withClient = async <T>(publish: string[], use: (jsm: JetStreamManager) => Promise<T>) => {
    const client = await openAuthorityClient({ ...opts, log: console.error, label: "smoke:owed-observer",
      grants: id => ({ publish: ["$JS.API.INFO", ...publish], subscribe: [`_INBOX_${id}.>`] }) });
    try { return await use(await jetstreamManager(client.nc)); } finally { await client.close(); }
  };
  const history = chatSubject(space, opts.caller.owner, opts.caller.actor, channel);
  const observe = () => withClient([`$JS.API.STREAM.INFO.${label}`, `$JS.API.STREAM.MSG.GET.${label}`, `$JS.API.STREAM.INFO.${chat}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`], async jsm => {
    const stream = await jsm.streams.info(label).then(info => JSON.stringify({ sealed: info.config.sealed, state: info.state }), (error: unknown) => {
      if (isStreamNotFound(error)) return "absent";
      throw error;
    });
    const card = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${channel}` }).catch(() => null);
    return { stream, retained: (await jsm.streams.info(chat, { subjects_filter: history })).state.subjects?.[history], card: card && Buffer.from(card.data).toString("base64") };
  });

  await must("send", "--channel", channel, "retained before the restore", "--space", space);
  await must("down", "--preserve-state");
  const artifact = join(opts.directory, "owed-artifact");
  await must("backup", "create", artifact);
  const first = await opts.cliWith({ COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" }, "up", "--restore", artifact, "--detach");
  assert.equal(first.code, 86, first.out);
  const bound = journal();
  assert.ok(bound && "launch" in bound);
  const earlier: Record<string, unknown> = { ...bound.launch };
  for (const key of ["displayLabelCut", "displayLabelState", "previousLabelsEmpty"]) delete earlier[key];
  writeFileSync(journalPath, JSON.stringify({ ...JSON.parse(readFileSync(journalPath, "utf8")), launch: earlier }));
  await withClient([`$JS.API.STREAM.DELETE.${label}`], async jsm => { assert.equal(await jsm.streams.delete(label), true); });
  const adopted = await cli("up");
  assert.equal(adopted.code, 0, adopted.out);
  const owed = launch();
  const before = await observe();
  check("an earlier release's live listener is adopted, the journal records the owed seal and the listener holds no label stream", journal()?.state === "active" &&
    owed?.displayLabelSealOwed === true && owed.displayLabelCut === undefined && before.stream === "absent" && before.retained === 1 && !!before.card, { owed, before });

  const refusals = async (name: string, ...args: string[]) => {
    const result = await cli(...args);
    const after = await observe();
    return { result, after, same: JSON.stringify(after) === JSON.stringify(before), name };
  };
  const edit = await refusals("edit", "tags", "add", channel, "owed-edit", "--plain");
  check("a signed-in person's label edit is refused by name and no label stream is created", edit.result.code === 2 && edit.result.out.includes(off) && edit.same, edit);
  const direct = await opts.direct("label-add", { channel, tag: "owed-direct" });
  check("a direct label edit while the seal is owed carries the sentence, the code and the seal-owed detail kind and creates no label stream", !direct.ok &&
    JSON.stringify(direct.error) === JSON.stringify({ code: "failed-precondition", message: off, details: [{ kind: "ai.cotal.tags.channel-label-seal-owed" }], outcome: "not-executed" }) &&
    JSON.stringify(await observe()) === JSON.stringify(before), direct);
  const list = await refusals("list", "tags", "list", channel, "--plain");
  check("a label read is refused by name, not answered as an empty list, and no label stream is created", list.result.code === 2 && list.result.out.includes(off) &&
    !list.result.out.includes("No display labels.") && list.same, list);
  const purge = await refusals("purge", "channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
  check("a purge by a person with the right is refused before it removes anything, in the restored-space form", purge.result.code === 2 &&
    purge.result.out.includes(`${off} Nothing was removed.`) && purge.same, purge);
  const wire = await opts.direct("label-purge", { channel });
  check("a direct label-purge call while the seal is owed answers the bare sentence on the wire, without the client's Nothing was removed, and removes nothing", !wire.ok &&
    JSON.stringify(wire.error) === JSON.stringify({ code: "failed-precondition", message: off, details: [{ kind: "ai.cotal.tags.channel-label-seal-owed" }], outcome: "not-executed" }) &&
    JSON.stringify(await observe()) === JSON.stringify(before), wire);
  const table = displayLabelRows as readonly { name: string; input: { required: readonly string[] }; output: { properties: Record<string, unknown> } }[];
  const writeRows = table.filter(row => "status" in row.output.properties || row.name === DISPLAY_LABEL_PURGE);
  console.log(`label write commands the auth service registers: ${writeRows.map(row => row.name).join(", ")} (of ${table.map(row => row.name).join(", ")})`);
  const sentence = JSON.stringify({ code: "failed-precondition", message: off, details: [{ kind: "ai.cotal.tags.channel-label-seal-owed" }], outcome: "not-executed" });
  const directRefused: string[] = [];
  for (const row of writeRows) {
    const args = { channel, ...(row.input.required.includes("tag") ? { tag: row.name === "label-set" || row.name === "label-claim" ? "status:owed" : "owed-every" } : {}) };
    const reply = await opts.direct(row.name, args);
    if (!reply.ok && JSON.stringify(reply.error) === sentence && JSON.stringify(await observe()) === JSON.stringify(before)) directRefused.push(row.name);
  }
  check("every label write command the auth service registers, driven directly, is refused with the owed sentence and creates nothing", writeRows.length === table.length - 2 && writeRows.length >= 4 &&
    directRefused.length === writeRows.length && directRefused.join() === writeRows.map(row => row.name).join(), { driven: writeRows.map(row => row.name), directRefused });
  const writeTags = (tagsCommand.subcommands ?? []).filter(sub => !sub.reads);
  console.log(`cotal tags subcommands that write: ${writeTags.map(sub => sub.name).join(", ")}`);
  const cliRefused: string[] = [];
  for (const sub of writeTags) {
    const row = await refusals(sub.name, "tags", sub.name, channel, sub.name === "set" || sub.name === "claim" ? "status:owed" : "owed-every", "--plain");
    if (row.result.code === 2 && row.result.out.includes(off) && row.same) cliRefused.push(sub.name);
  }
  check("every cotal tags subcommand that writes is refused with the owed sentence, exit 2, and creates nothing", writeTags.length >= 3 &&
    cliRefused.length === writeTags.length && cliRefused.join() === writeTags.map(sub => sub.name).join(), { driven: writeTags.map(sub => sub.name), cliRefused });
  const unmarked = journal();
  check("the journal still holds the mark after the refusals", unmarked !== undefined && launch()?.displayLabelSealOwed === true, { unmarked });

  const whole = readFileSync(journalPath);
  writeFileSync(journalPath, whole.subarray(0, Math.floor(whole.length / 2)));
  let halfWritten: { readable: boolean; edit?: Awaited<ReturnType<typeof refusals>>; list?: Awaited<ReturnType<typeof refusals>>; purge?: Awaited<ReturnType<typeof refusals>> };
  try {
    halfWritten = { readable: (() => { try { journal(); return true; } catch { return false; } })() };
    halfWritten.list = await refusals("list", "tags", "list", channel, "--plain");
    halfWritten.edit = await refusals("edit", "tags", "add", channel, "unreadable-edit", "--plain");
    halfWritten.purge = await refusals("purge", "channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
  } finally { writeFileSync(journalPath, whole); }
  const refusedUnread = (name: "list" | "edit" | "purge", extra = "") => {
    const row = halfWritten[name]!;
    return !halfWritten.readable && row.result.code !== 0 && row.result.out.includes(`${unreadable}${extra}`) && !row.result.out.includes(off) && row.same;
  };
  const listed = halfWritten.list!;
  check("with the journal cut in half a label read is not executed and answers as a failed read, not as owed and not as empty, and no label stream is created",
    !halfWritten.readable && listed.result.code === 5 && listed.result.out.includes(listWording) && listed.result.out.includes("Native code:    unavailable") &&
    listed.result.out.includes("Native outcome: not-executed") && !listed.result.out.includes(off) && !listed.result.out.includes("No display labels.") && listed.same, halfWritten);
  check("with the journal cut in half a label edit is refused as unreadable and no label stream is created", refusedUnread("edit"), halfWritten);
  check("with the journal cut in half a purge is refused as unreadable before it removes anything", refusedUnread("purge", " Nothing was removed."), halfWritten);
  const back = await refusals("list", "tags", "list", channel, "--plain");
  check("with the journal bytes put back the owed refusal is back and the mark is unchanged", readFileSync(journalPath).equals(whole) && back.result.code === 2 && back.result.out.includes(off) && back.same, back);

  await must("down", "--yes");
  await must("up", "--detach", "--user-auth", "--idp", opts.idpUrl, "--server", opts.server, "--space", space);
  const sealed = launch();
  const cold = await observe();
  check("the next cold start seals the label stream empty, records it and removes the mark", sealed?.displayLabelSealOwed === undefined && sealed?.displayLabelCut === null &&
    cold.stream === JSON.stringify({ sealed: true, state: JSON.parse(cold.stream).state }) && JSON.parse(cold.stream).state.messages === 0, { sealed, cold });
  const read = await cli("tags", "list", channel, "--plain");
  check("after the restart labels answer read-only like any restored space", read.code === 0 && read.out.includes("Labels started empty when this space was restored.") && !read.out.includes("are off"), read);
  const write = await cli("tags", "add", channel, "after-restart", "--plain");
  const stillSealed = await observe();
  check("after the restart an edit is refused as in any restored space and the sealed stream is unchanged", write.code === 2 && write.out.includes(readOnly) &&
    JSON.stringify(stillSealed) === JSON.stringify(cold), { write, stillSealed, cold });
  const done = await cli("channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
  check("after the restart a purge of a channel with no labels completes as in any restored space", done.code === 0 &&
    done.out.includes("Display labels: none (restored store is read-only).") && JSON.stringify((await observe()).stream) === JSON.stringify(cold.stream), done);
}
