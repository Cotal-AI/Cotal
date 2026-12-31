import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { jetstreamManager } from "@nats-io/jetstream";
import { channelBucket, chatStream, chatSubject, displayLabelBucket, displayLabelStream, isStreamNotFound, mintCreds, newIdentity, type SpaceAuth } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";

type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;

const run = promisify(execFile);
const storeExists = "This space has a display label store, so a credentials file alone cannot purge this channel. Delete the channel signed in, or on a space with no Auth service run the purge with the space's signing material. Nothing was removed.";

/** On a user-auth space with no label store: the first signed-in purge of a channel that exists creates the store, and from then on a
 *  channel-purger credentials file, run from a folder and home that do not know the space, is refused with the store-exists sentence and removes nothing. */
export async function checkFirstSignedInDelete(f: { space: string; server: string; dataAccount: { pub: string; signingSeed: string }; owner: string; actor: string;
  temp: string; cli: Cli; check: Check }) {
  const { space, cli, check } = f, name = "first.delete";
  const stream = displayLabelStream(space), registry = `KV_${channelBucket(space)}`, history = chatSubject(space, f.owner, f.actor, name);
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error, label: "smoke:first-delete",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${chatStream(space)}`, `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`,
      `$JS.API.STREAM.MSG.GET.${registry}`, history], subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(client.nc);
    const store = () => jsm.streams.info(stream).then(info => `present:${info.state.messages}`, (error: unknown) => {
      if (isStreamNotFound(error)) return "absent";
      throw error;
    });
    const seed = async () => {
      const saved = await cli("channel", "set", name, "--desc", "First signed-in delete fixture", "--plain");
      if (saved.code !== 0) throw new Error(`could not seed ${name}: ${saved.out}`);
      await client.nc.request(history, new TextEncoder().encode("{}"), { timeout: 3000 });
    };
    const observe = async () => {
      const label = await jsm.streams.info(stream);
      const row = await jsm.streams.getMessage(stream, { last_by_subj: `$KV.${displayLabelBucket(space)}.channel.${name}` });
      const card = await jsm.streams.getMessage(registry, { last_by_subj: `$KV.${channelBucket(space)}.${name}` });
      return { store: { messages: label.state.messages, lastSeq: label.state.last_seq }, rowSeq: row?.seq, row: row?.json<{ version: number; labels: string[] }>(),
        posts: (await jsm.streams.info(chatStream(space), { subjects_filter: history })).state.subjects?.[history] ?? 0,
        cardSeq: card?.seq, cardDeleted: card?.header.get("KV-Operation") === "DEL" };
    };

    const absent = await store();
    await seed();
    const signedIn = await cli("channel", "remove", name, "--purge", "--yes", "--plain");
    const created = await store();
    check("the first signed-in purge of a channel that exists creates the label store on a user-auth space that had none", absent === "absent" &&
      signedIn.code === 0 && /Display labels:\s+cleared/.test(signedIn.out) && created.startsWith("present:"), { absent, signedIn, created });

    await seed();
    const before = await observe();
    const auth = { space, account: f.dataAccount } as unknown as SpaceAuth;
    const file = join(f.temp, "first-delete-purger.creds");
    writeFileSync(file, await mintCreds(auth, newIdentity(), "channel-purger"), { mode: 0o600 });
    const bare = join(f.temp, "first-delete-bare"), home = join(bare, "home");
    for (const path of [bare, home, join(home, "xdg")]) mkdirSync(path, { recursive: true, mode: 0o700 });
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
      HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1" };
    const refused = await run(process.execPath, [join(import.meta.dirname, "../../../bin/dist/cotal.js"), "channel", "remove", name, "--purge", "--yes", "--plain",
      "--creds", file, "--server", f.server, "--space", space], { cwd: bare, env, timeout: 60_000 }).then(r => ({ code: 0, out: r.stdout + r.stderr }),
      (error: { code?: number; stdout?: string; stderr?: string }) => {
        if (typeof error.code !== "number") throw error;
        return { code: error.code, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
      });
    const after = await observe();
    check("...and from then on a channel-purger credentials file without signing material is refused there by name, with the state left as it was", refused.code === 2 &&
      refused.out.includes(storeExists) && before.posts === 1 && before.cardSeq !== undefined && !before.cardDeleted && before.row !== undefined &&
      JSON.stringify(after) === JSON.stringify(before), { refused, before, after });

    const cleanup = await cli("channel", "remove", name, "--purge", "--yes", "--plain");
    if (cleanup.code !== 0) throw new Error(`could not remove ${name}: ${cleanup.out}`);
  } finally { await client.close(); }
}
