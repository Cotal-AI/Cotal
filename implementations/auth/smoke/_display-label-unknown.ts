import { jetstreamManager } from "@nats-io/jetstream";
import { channelBucket, displayLabelStream, isStreamNotFound } from "@cotal-ai/core";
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
