import { jetstreamManager } from "@nats-io/jetstream";
import { channelBucket, chatStream, chatSubject, displayLabelStream, isStreamNotFound } from "@cotal-ai/core";
import { clean, nodePty, wait } from "../../cli/smoke/_console-pty.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { readJson } from "./_display-label-json.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;

/** A purge of a name that never existed, and of a name whose card cannot be read, on a space whose label store was never created. */
export async function checkPurgeOfUnknownName(f: { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; cli: Cli; check: Check }) {
  const { space, cli, check } = f;
  const stream = displayLabelStream(space), unknown = "never.existed", broken = "broken.card";
  const registryKey = `$KV.${channelBucket(space)}.${broken}`;
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-unknown",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, registryKey], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const reader = await jetstreamManager(client.nc);
    const store = () => reader.streams.info(stream).then(info => `present:${info.state.messages}`, (error: unknown) => {
      if (isStreamNotFound(error)) return "absent";
      throw error;
    });
    const before = await store();
    const refused = await cli("channel", "remove", unknown, "--purge", "--yes", "--space", space, "--json");
    const afterUnknown = await store();
    console.log("Purge of an unknown name:", JSON.stringify({ before, refused, afterUnknown }, null, 1));
    check("a purge of a name that never existed gives the sentence and exit code of a remove of an unknown channel", refused.code === 2 &&
      refused.out.includes("TARGET_NOT_FOUND") && refused.out.includes(`#${unknown} has no saved entry and no retained messages`) &&
      !/Display labels|cleared/.test(refused.out), refused);
    check("...and wrote no label row and created no label store on a space that never had one", before === "absent" && afterUnknown === "absent",
      { before, afterUnknown });
    await client.nc.request(registryKey, new TextEncoder().encode("not a channel card"), { timeout: 3000 });
    const undecodable = await cli("channel", "remove", broken, "--purge", "--yes", "--space", space, "--json");
    const afterBroken = await store();
    const reply = readJson(undecodable, "purge of an unreadable registry card") as { result?: { displayLabels?: string; purged?: number; removed?: boolean } };
    console.log("Purge of an unreadable card:", JSON.stringify({ undecodable, afterBroken }, null, 1));
    check("a name the registry holds but the service cannot call a channel has nothing to clear: the card is removed and the labels say not-present", undecodable.code === 0 &&
      reply.result?.displayLabels === "not-present" && reply.result.purged === 0 && reply.result.removed === true && afterBroken === "absent", { undecodable, afterBroken });
  } finally { await client.close(); }
}

/** The question a signed-in person gets at a terminal before a purge, for a name the space doesn't know and for a channel with
 *  a card and a message. Answer 1 cancels: the card, the message and the label store stay as they were. */
export async function checkPurgeQuestion(f: { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; owner: string; actor: string;
  bin: string; cwd: string; env: NodeJS.ProcessEnv; cli: Cli; check: Check }) {
  const { space, cli, check } = f, unknown = "asked.unknown", known = "asked.known";
  const labels = displayLabelStream(space), registry = `KV_${channelBucket(space)}`, history = chatSubject(space, f.owner, f.actor, known);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-question",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.INFO.${labels}`, `$JS.API.STREAM.INFO.${registry}`, history],
      subscribe: [`_INBOX_${id}.>`] }) });
  const env = Object.fromEntries(Object.entries({ ...f.env, DO_NOT_TRACK: "1" }).filter((entry): entry is [string, string] => entry[1] !== undefined));
  const ask = async (name: string) => {
    const terminal = nodePty([f.bin, "channel", "remove", name, "--purge", "--space", space, "--plain"], { cwd: f.cwd, env, cols: 500 });
    let out = "", code: number | undefined;
    terminal.onData(data => { out += data; });
    terminal.onExit(event => { code = event.exitCode; });
    const until = async (done: () => boolean) => {
      const end = Date.now() + 45_000;
      while (!done() && code === undefined && Date.now() < end) await wait(50);
    };
    try {
      await until(() => clean(out).includes("Choice [1]: "));
      if (code === undefined) terminal.write("1\r");
      await until(() => false);
      return { code, out: clean(out) };
    } finally { if (code === undefined) terminal.kill(); }
  };
  try {
    const saved = await cli("channel", "set", known, "--desc", "Purge question fixture", "--plain");
    if (saved.code !== 0) throw new Error(`could not seed ${known}: ${saved.out}`);
    await client.nc.request(history, new TextEncoder().encode("{}"), { timeout: 3000 });
    const jsm = await jetstreamManager(client.nc);
    const state = async () => ({ posts: (await jsm.streams.info(chatStream(space), { subjects_filter: history })).state.subjects?.[history] ?? 0,
      cards: (await jsm.streams.info(registry)).state.last_seq, labels: (await jsm.streams.info(labels)).state.last_seq });
    const before = await state();
    const typo = await ask(unknown), real = await ask(known);
    const after = await state();
    const cancelled = (answer: { code: number | undefined; out: string }) => answer.code === 0 && answer.out.includes("Channel removal cancelled. Nothing was deleted.");
    check("a purge at a terminal asks about what it deletes, for an unknown name and for a known channel, and answer 1 deletes nothing",
      typo.out.includes(`#${unknown} has no saved entry and no retained messages in ${space}. Purge it anyway? This clears any display labels the name still has, and deletes any message or saved entry added in the meantime. Access grants and members are unchanged.`) &&
      real.out.includes(`Remove #${known} from ${space}? Its retained history will be deleted and its display labels cleared. Access grants and members are unchanged.`) &&
      cancelled(typo) && cancelled(real) && before.posts === 1 && JSON.stringify(after) === JSON.stringify(before), { typo, real, before, after });
    const cleanup = await cli("channel", "remove", known, "--purge", "--yes", "--plain");
    if (cleanup.code !== 0) throw new Error(`could not remove ${known}: ${cleanup.out}`);
  } finally { await client.close(); }
}
