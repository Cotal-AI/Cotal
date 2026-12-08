import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { channelBucket, chatStream, chatSubject, DISPLAY_LABEL_KEY_PREFIX, displayLabelBucket, displayLabelStream, type EpCaller } from "@cotal-ai/core";
import { readMaintenanceJournal } from "@cotal-ai/workspace";
import { openAuthorityClient } from "../src/authority-client.js";

type Cli = (...args: string[]) => Promise<{ code: number; out: string }>;
type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Reply = { ok: boolean; data?: unknown; error?: { code: string; message: string; details?: unknown; outcome?: string } };
type Options = Pick<Parameters<typeof openAuthorityClient>[0], "server" | "space" | "dataAccount"> & {
  channel: string; cli: Cli; root: string; caller: EpCaller; idpUrl: string; check: Check; directory: string;
  direct: (command: string, args: Record<string, unknown>) => Promise<Reply>;
};

const unreadable = { code: "unavailable", message: "The display label state could not be read.",
  details: [{ kind: "ai.cotal.tags.channel-label-read-failed" }], outcome: "not-executed" };
const readOnly = { code: "failed-precondition", message: "Display labels are read-only in this restored space.",
  details: [{ kind: "ai.cotal.tags.channel-label-restored-read-only" }], outcome: "not-executed" };
const healthy = "purge.healthy", lossy = "purge.lossy";

/** A restored space whose label stream the broker reports as having lost messages: the live store loses a
 *  middle block of the stream's rows while the mesh is stopped. */
export async function checkLostLabels(opts: Options) {
  const { space, channel, check, cli, caller } = opts;
  const stream = displayLabelStream(space), chat = chatStream(space), bucket = channelBucket(space);
  const rowSubject = `$KV.${displayLabelBucket(space)}.${DISPLAY_LABEL_KEY_PREFIX}${channel}`;
  const fill = `$KV.${displayLabelBucket(space)}.${DISPLAY_LABEL_KEY_PREFIX}bulk.fill`;
  const command = async (...args: string[]) => {
    const result = await cli(...args);
    assert.equal(result.code, 0, `${args.join(" ")}\n${result.out}`);
    return result.out;
  };
  const withClient = async <T>(publish: string[], use: (nc: Awaited<ReturnType<typeof openAuthorityClient>>["nc"]) => Promise<T>) => {
    const client = await openAuthorityClient({ ...opts, log: console.error, label: "smoke:lost-labels",
      grants: id => ({ publish: ["$JS.API.INFO", ...publish], subscribe: [`_INBOX_${id}.>`] }) });
    try { return await use(client.nc); } finally { await client.close(); }
  };
  const readers = [`$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.INFO.${chat}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`];
  const observe = (name: string) => withClient(readers, async nc => {
    const jsm = await jetstreamManager(nc);
    const { config, state } = await jsm.streams.info(stream);
    const subject = chatSubject(space, caller.owner, caller.actor, name);
    const card = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${name}` }).catch(() => null);
    return { sealed: config.sealed, description: config.description, state, card: card && Buffer.from(card.data).toString("base64"),
      retained: (await jsm.streams.info(chat, { subjects_filter: subject })).state.subjects?.[subject] };
  });
  const infoState = (detailed: boolean) => withClient(readers, async nc => {
    const reply = await nc.request(`$JS.API.STREAM.INFO.${stream}`, JSON.stringify(detailed ? { deleted_details: true } : {}), { timeout: 10_000 });
    return (JSON.parse(reply.string()) as { state: { lost?: { msgs?: number[] } } }).state;
  });
  const stopped = () => command("down", "--yes");
  const start = () => command("up", "--detach", "--user-auth", "--idp", opts.idpUrl, "--server", opts.server, "--space", space);

  await command("tags", "add", channel, "before-cut", "--json");
  for (const name of [healthy, lossy]) {
    await command("channel", "set", name, "--desc", "Kept across the restore", "--space", space);
    await command("send", "--channel", name, "retained before the restore", "--space", space);
  }
  await withClient([fill], async nc => {
    const body = Buffer.alloc(15_000, 120);
    for (let row = 0; row < 1_300; row++) await jetstream(nc).publish(fill, body);
  });
  await command("down", "--preserve-state");
  await command("backup", "create", join(opts.directory, "lost-labels"));
  await command("backup", "restore", join(opts.directory, "lost-labels"), "--json");
  const active = readMaintenanceJournal(opts.root);
  assert.ok(active?.state === "active");

  const answers = async (name: string, tag: string) => ({
    list: await opts.direct("label-list", { channel }),
    edit: await opts.direct("label-add", { channel, tag }),
    purge: await opts.direct("label-purge", { channel: name }),
  });
  const beforeHealthy = await observe(healthy);
  const good = await answers(healthy, "after-cut");
  const goodPurge = await cli("channel", "remove", healthy, "--purge", "--yes", "--space", space, "--plain");
  const afterHealthy = await observe(healthy);
  console.log("Healthy restored store:", JSON.stringify({ good, goodPurge: goodPurge.out.trim() }));
  check("a healthy restored store lists the saved value with the restore note", good.list.ok &&
    isDeepStrictEqual(good.list.data, { channel, labelVersion: 1, labels: ["before-cut"],
      restore: { restored: true, readOnly: true, history: "snapshot", cut: (good.list.data as { restore: { cut: string } }).restore.cut } }), good.list);
  check("a healthy restored store refuses an edit as read-only and changes nothing", !good.edit.ok && isDeepStrictEqual(good.edit.error, readOnly) &&
    isDeepStrictEqual(beforeHealthy.state, afterHealthy.state), good.edit);
  check("a healthy restored store answers restored-empty to a purge of a channel with no label row and the purge completes", good.purge.ok &&
    isDeepStrictEqual(good.purge.data, { channel: healthy, result: "restored-empty" }) && goodPurge.code === 0 &&
    goodPurge.out.includes("Display labels: none (restored store is read-only).") && beforeHealthy.retained === 1 && afterHealthy.retained === undefined &&
    !!beforeHealthy.card && !afterHealthy.card && isDeepStrictEqual(beforeHealthy.state, afterHealthy.state), { good, goodPurge });

  await stopped();
  const accounts = join(active.restore.targetPath, "jetstream");
  const rows = readdirSync(accounts).map(account => join(accounts, account, "streams", stream, "msgs")).find(path => {
    try { return readdirSync(path).length > 0; } catch { return false; }
  });
  assert.ok(rows, `no label stream rows under ${accounts}`);
  const blocks = readdirSync(rows).filter(file => file.endsWith(".blk")).sort((a, b) => parseInt(a) - parseInt(b));
  assert.ok(blocks.length >= 3, `the fixture needs several message blocks, found ${blocks.join(",")}`);
  rmSync(join(rows, blocks[1]!));
  // The restart's own cold reopen refuses a stream that reports loss, so the journal is put back to the form an earlier release wrote.
  const journalPath = join(opts.root, ".cotal", "maintenance", "v1", "journal.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { launch: Record<string, unknown> };
  for (const key of ["displayLabelCut", "displayLabelState", "previousLabelsEmpty"]) delete journal.launch[key];
  writeFileSync(journalPath, JSON.stringify(journal));
  await start();
  const detailed = await infoState(true), plain = await infoState(false);
  console.log("Label stream state:", JSON.stringify({ blocks: blocks.length, lost: detailed.lost?.msgs?.length, plainLost: plain.lost }));
  check("the restored label stream now reports lost messages when the deleted details are asked for, and not in a plain INFO", detailed.lost?.msgs !== undefined &&
    detailed.lost.msgs.length > 0 && plain.lost === undefined, { blocks: blocks.length, detailed, plain });

  const before = await observe(lossy);
  const bad = await answers(lossy, "after-loss");
  const badPurge = await cli("channel", "remove", lossy, "--purge", "--yes", "--space", space, "--plain");
  const after = await observe(lossy);
  console.log("Lossy restored store:", JSON.stringify({ bad, badPurge: { code: badPurge.code, out: badPurge.out.trim() }, before, after }));
  check("a label list on the lossy restored store is refused as unreadable", !bad.list.ok && bad.list.data === undefined && isDeepStrictEqual(bad.list.error, unreadable), bad.list);
  check("a label edit on the lossy restored store is refused as unreadable", !bad.edit.ok && bad.edit.data === undefined && isDeepStrictEqual(bad.edit.error, unreadable), bad.edit);
  check("a label-purge on the lossy restored store is refused as unreadable, never restored-empty", !bad.purge.ok && bad.purge.data === undefined &&
    isDeepStrictEqual(bad.purge.error, { code: unreadable.code, message: unreadable.message, outcome: unreadable.outcome }), bad.purge);
  check("the production purger on the lossy restored store removes nothing: history, card and the label stream's state are as they were", badPurge.code !== 0 &&
    badPurge.out.includes("The display label state could not be read. Nothing was removed.") && before.retained === 1 && !!before.card && isDeepStrictEqual(after, before),
    { badPurge, before, after });
}
