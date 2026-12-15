/**
 * The login `backup recover` mints to remove a drifted display label stream, connected to the census's
 * real broker. The permission object comes from the shipped builder (`infrastructureMaintenancePermissions`
 * with a removal name, the call the isolated broker's dispatcher makes). The broker must answer INFO and
 * DELETE on the one stream and refuse every other request: the same two verbs on a second stream and on
 * another space's label stream, every JetStream API verb the census enumerates for its other logins and
 * every verb the client library builds a request for, plus a publish and a subscribe on a channel subject
 * and on the label stream's own subjects. A refusal is the broker's permissions violation for the subject.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_OWNER, chatSubject, chatWildcard, displayLabelBucket, displayLabelStream, displayLabelStreamConfig, isStreamNotFound, type SpaceAuth } from "@cotal-ai/core";
import { jetstream, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { infrastructureMaintenancePermissions } from "../../implementations/cli/src/lib/isolated-broker.js";
import { openSigned } from "../../packages/core/smoke/_snapshot-ack.js";
import type { CellFn } from "./_mint-census-cells.js";

const REQUEST_BOUND_MS = 1500;
const EXPECTED_LIBRARY_VERBS = 23;
const EXPECTED_REQUESTS = 77;

/** The census's own enumeration of verbs: its subjects per verb on its label stream, with the stream and bucket names it is built from. */
export interface CensusVerbs { subjects: Record<string, string[]>; stream: string; bucket: string }

/** Every request shape the installed JetStream client builds under its API prefix: the verb and how many tokens follow it. */
export function libraryVerbs(): string[] {
  const dir = dirname(fileURLToPath(import.meta.resolve("@nats-io/jetstream")));
  const found = new Set<string>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith(".js")))
    for (const m of readFileSync(join(dir, file), "utf8").matchAll(/`\$\{[\w.]*(?:prefix|pre)\}\.([A-Z][A-Z.]*[A-Z])((?:\.\$\{[\w.]+\})*)`/g))
      found.add(`${m[1]}|${(m[2]!.match(/\$\{/g) ?? []).length}`);
  return [...found].sort();
}

function subjectsFor(verbs: readonly string[], census: CensusVerbs, stream: string, bucket: string): string[] {
  const out = new Set<string>();
  for (const entry of verbs) {
    const [verb, count] = entry.split("|") as [string, string];
    const n = Number(count);
    out.add(n === 0 ? `$JS.API.${verb}` : `$JS.API.${verb}.${[stream, ...Array<string>(n - 1).fill("probe")].join(".")}`);
  }
  for (const list of Object.values(census.subjects))
    for (const subject of list) out.add(subject.split(census.stream).join(stream).split(census.bucket).join(bucket));
  return [...out];
}

interface Attempt { made: number; refused: string[]; answered: string[]; leaked: string[] }

/** Send every request, publish and subscribe on `nc` and report which the broker refused (a permissions violation for that subject) and which were answered. */
async function attempt(nc: NatsConnection, requests: readonly string[], publishes: readonly string[], subscribes: readonly string[]): Promise<Attempt> {
  const violations = new Set<string>();
  void (async () => {
    for await (const status of nc.status()) {
      const hit = /Permissions Violation for (Publish|Subscription) to "([^"]+)"/i.exec(String((status as { error?: unknown }).error ?? ""));
      if (status.type === "error" && hit) violations.add(`${/^pub/i.test(hit[1]!) ? "pub" : "sub"} ${hit[2]}`);
    }
  })();
  const answered = new Set<string>();
  await Promise.allSettled(requests.map((subject) => nc.request(subject, new Uint8Array(), { timeout: REQUEST_BOUND_MS }).then(() => answered.add(subject), () => undefined)));
  for (const subject of publishes) nc.publish(subject, new Uint8Array());
  for (const subject of subscribes) nc.subscribe(subject, { callback: () => undefined });
  await nc.flush();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await nc.flush();
  const all = [...requests.map((s) => ({ key: `pub ${s}`, subject: s })), ...publishes.map((s) => ({ key: `pub ${s}`, subject: s })), ...subscribes.map((s) => ({ key: `sub ${s}`, subject: s }))];
  const refused = all.filter((a) => violations.has(a.key) && !answered.has(a.subject)).map((a) => a.key);
  return { made: all.length, refused, answered: [...answered], leaked: all.filter((a) => !refused.includes(a.key)).map((a) => a.key) };
}

async function stores(jsm: JetStreamManager, names: readonly string[]): Promise<string> {
  const rows: unknown[] = [];
  for (const name of names) {
    const info = await jsm.streams.info(name).catch((error) => { if (!isStreamNotFound(error)) throw error; return undefined; });
    rows.push(info ? { name, config: info.config, messages: info.state.messages, first: info.state.first_seq, last: info.state.last_seq } : { name, absent: true });
  }
  return JSON.stringify(rows);
}

/** Run the cells of the removal login on the census's broker. `servers` is that broker and `census` its verb enumeration. */
export async function removalLoginCells(cell: CellFn, servers: string, auth: SpaceAuth, census: CensusVerbs): Promise<void> {
  const space = "removalcell", elsewhere = "removalother";
  const one = displayLabelStream(space), foreign = displayLabelStream(elsewhere), beside = `BESIDE_${space}`;
  const bucket = displayLabelBucket(space), key = `$KV.${bucket}.channel.fixture`;
  const names = [one, beside, foreign];
  const setup = await openSigned(servers, auth, "removal_setup", infrastructureMaintenancePermissions("removal_setup", names) as never);
  const writer = await openSigned(servers, auth, "removal_writer", { pub: { allow: [`$KV.${bucket}.>`, `$KV.${displayLabelBucket(elsewhere)}.>`] }, sub: { allow: ["_INBOX_removal_writer.>"] } });
  const opened: NatsConnection[] = [setup, writer];
  try {
    const jsm = await jetstreamManager(setup);
    await jsm.streams.add(displayLabelStreamConfig(space));
    await jsm.streams.add(displayLabelStreamConfig(elsewhere));
    await jsm.streams.add({ name: beside, subjects: [`BESIDE.${space}.>`] });
    await jetstream(writer).publish(key, "one row");
    await jetstream(writer).publish(`$KV.${displayLabelBucket(elsewhere)}.channel.fixture`, "one row");
    const seeded = await stores(jsm, names);

    const verbs = libraryVerbs();
    const forStream = (stream: string) => subjectsFor(verbs, census, stream, stream.startsWith("KV_") ? stream.slice(3) : bucket);
    const allowed = new Set([`$JS.API.STREAM.INFO.${one}`, `$JS.API.STREAM.DELETE.${one}`]);
    const publishes = [chatSubject(space, DEV_OWNER, "worker", "general"), key];
    const requests = [...new Set(names.flatMap(forStream))].filter((subject) => !allowed.has(subject) && !publishes.includes(subject));
    const subscribes = [chatSubject(space, DEV_OWNER, "worker", "general"), chatWildcard(space), `$KV.${bucket}.>`, key];

    const permissions = infrastructureMaintenancePermissions("removal_login", [], [], [one]) as { pub: { allow: string[] }; sub: { allow: string[] } };
    const login = await openSigned(servers, auth, "removal_login", permissions as never);
    opened.push(login);
    const manager = await jetstreamManager(login, { checkAPI: false });
    const answeredInfo = await manager.streams.info(one).then((info) => info.state.messages, () => -1);
    const result = await attempt(login, requests, publishes, subscribes);
    const unchanged = (await stores(jsm, names)) === seeded;
    console.log(`removal login: ${result.made + 2} requests made (INFO and DELETE on the one stream, ${result.made} others: ${requests.length} requests, ${publishes.length} publishes, ${subscribes.length} subscribes), ${result.refused.length} refused by the broker, ${result.answered.length} answered; ${verbs.length} client library verb shapes, ${Object.values(census.subjects).flat().length} census subjects, ${names.length} streams`);
    cell(`the removal login's STREAM.INFO on its one stream is answered by the broker, and all ${result.made} other requests (the same two verbs on a second stream and another space's label stream, every census and client library verb on each, a publish and a subscribe on a channel subject and on the label stream's subjects) are refused by it, none answered, and the three streams are as they were`,
      answeredInfo === 1 && result.refused.length === result.made && result.answered.length === 0 && unchanged && verbs.length === EXPECTED_LIBRARY_VERBS && result.made === EXPECTED_REQUESTS &&
        permissions.pub.allow.length === 2 && permissions.pub.allow.every((row) => allowed.has(row)),
      { answeredInfo, made: result.made, leaked: result.leaked, answered: result.answered, unchanged, verbs: verbs.length });

    const wideRows = { pub: { allow: [...permissions.pub.allow, "$JS.API.STREAM.INFO.>"] }, sub: permissions.sub };
    const wide = await openSigned(servers, auth, "removal_login", wideRows as never);
    opened.push(wide);
    const widened = await attempt(wide, requests, publishes, subscribes);
    const infoOnOthers = [beside, foreign].map((stream) => `pub $JS.API.STREAM.INFO.${stream}`);
    cell("control: the same requests under a login widened by STREAM.INFO on every stream are reported as answered on the other two streams and still refused elsewhere",
      infoOnOthers.every((row) => widened.leaked.includes(row)) && widened.answered.length === 2 && widened.refused.length === widened.made - 2, { leaked: widened.leaked, answered: widened.answered });

    const deleted = await manager.streams.delete(one);
    const after = await stores(jsm, names);
    const gone = JSON.parse(after) as { name: string; absent?: boolean }[];
    cell("the removal login's one DELETE removes its stream, read back from the broker, and leaves the second stream and the other space's label stream as they were",
      deleted === true && gone[0]!.absent === true && gone.slice(1).every((row) => !row.absent) &&
        JSON.stringify(JSON.parse(after).slice(1)) === JSON.stringify(JSON.parse(seeded).slice(1)), gone);
  } finally {
    for (const nc of opened) await nc.close().catch(() => undefined);
  }
}
