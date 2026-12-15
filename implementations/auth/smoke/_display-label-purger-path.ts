import { jetstreamManager } from "@nats-io/jetstream";
import { ChannelLabelPurgeError, channelBucket, chatStream, chatSubject, clearChannel, displayLabelBucket, displayLabelStream } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;

/** clearChannel on a user-auth mesh with a channel-purger bearer: without the signed-in session it refuses before removing anything, with it the whole purge runs. */
export async function checkPurgerPath(f: { server: string; space: string; dataAccount: { pub: string; signingSeed: string }; owner: string; actor: string;
  cli: Cli; check: Check; bearer: string; sentinelCreds: string; discoveryBearer: string }) {
  const { space, check } = f, name = "purge.purger-path";
  const stream = displayLabelStream(space), registry = `KV_${channelBucket(space)}`;
  const history = chatSubject(space, f.owner, f.actor, name);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:purger-path",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.MSG.GET.${stream}`,
      `$JS.API.STREAM.MSG.GET.${registry}`, history], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    for (const command of [["channel", "set", name, "--desc", "Purger path fixture"], ["tags", "add", name, "triage"]]) {
      const seeded = await f.cli(...command, "--plain");
      if (seeded.code !== 0) throw new Error(`could not seed ${name}: ${seeded.out}`);
    }
    await client.nc.request(history, new TextEncoder().encode("{}"), { timeout: 3000 });
    const jsm = await jetstreamManager(client.nc);
    const observe = async () => {
      const row = await jsm.streams.getMessage(stream, { last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${name}` });
      const card = await jsm.streams.getMessage(registry, { last_by_subj: `$KV.${channelBucket(space)}.${name}` });
      return { seq: row?.seq, row: row?.json<{ version: number; labels: string[] }>(), posts: (await jsm.streams.info(chatStream(space), { subjects_filter: history })).state.subjects?.[history] ?? 0,
        cardSeq: card?.seq, cardDeleted: card?.header.get("KV-Operation") === "DEL" };
    };
    const target = { servers: f.server, space, channel: name, bearer: f.bearer, sentinelCreds: f.sentinelCreds };
    const before = await observe();
    const refusal = await clearChannel(target).then(() => undefined, (error: unknown) => error);
    const after = await observe();
    check("a bearer purge without the signed-in session refuses by name before anything is removed", refusal instanceof ChannelLabelPurgeError &&
      refusal.outcome === "not-executed" && refusal.code === "failed-precondition" &&
      refusal.message === "A display label purge needs the signed-in session to find the auth service. Pass it as `labelDiscoveryBearer`. Nothing was removed." &&
      before.posts === 1 && before.row?.version === 1 && before.row.labels.join() === "triage" && before.cardSeq !== undefined && !before.cardDeleted &&
      JSON.stringify(after) === JSON.stringify(before), { refusal, before, after });
    const done = await clearChannel({ ...target, labelDiscoveryBearer: f.discoveryBearer });
    const end = await observe();
    check("the same bearer with the signed-in session clears the history, the card and the labels through the Auth service", done.purged === 1 &&
      done.removed === true && done.displayLabels === "cleared" && end.posts === 0 && end.cardDeleted && end.row?.labels.length === 0 && end.row.version === 3, { done, end });
  } finally { await client.close(); }
}
