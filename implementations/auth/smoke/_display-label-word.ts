import { jetstreamManager } from "@nats-io/jetstream";
import { displayLabelBucket, displayLabelStream } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";
import { readJson } from "./_display-label-json.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;

/** A purge of a channel whose card was removed and whose labels were kept clears them, and says so in the text, the JSON and the stored row. */
export async function checkPurgeWord(f: { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; cli: Cli; check: Check }) {
  const { space, cli, check } = f;
  const name = "purge.word";
  const stream = displayLabelStream(space);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purge-word",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.MSG.GET.${stream}`], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const reader = await jetstreamManager(client.nc);
    const row = async () => (await reader.streams.getMessage(stream, { last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${name}` }).catch(() => null))
      ?.json<{ version: number; labels: string[] }>();
    for (const command of [["channel", "set", name, "--desc", "Word fixture"], ["tags", "add", name, "kept"], ["channel", "remove", name, "--yes"]]) {
      const done = await cli(...command, "--space", space, "--plain");
      if (done.code !== 0) throw new Error(`could not arrange ${name}: ${done.out}`);
    }
    const before = await row();
    const text = await cli("channel", "remove", name, "--purge", "--yes", "--space", space, "--plain");
    const middle = await row();
    const json = await cli("channel", "remove", name, "--purge", "--yes", "--space", space, "--json");
    const after = await row();
    const reply = readJson(json, "JSON purge of kept labels") as { result?: { displayLabels?: string; purged?: number; removed?: boolean } };
    console.log("Purge word:", JSON.stringify({ before, text, middle, json, after }, null, 1));
    check("a purge that cleared kept labels of a channel with no card and no history prints 'cleared'", text.code === 0 &&
      /Display labels:\s+cleared\./.test(text.out) && !/Display labels:\s+checked/.test(text.out) && before?.labels.length === 1 && middle?.labels.length === 0 &&
      middle.version === before.version + 1, { text, before, middle });
    check("...and the JSON answer carries 'cleared' while the row stays empty", json.code === 0 && reply.result?.displayLabels === "cleared" &&
      reply.result.purged === 0 && reply.result.removed === false && after?.labels.length === 0 && after.version > middle!.version, { json, after });
  } finally { await client.close(); }
}
