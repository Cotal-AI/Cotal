/**
 * Probe, not a test: what stream configuration does the broker this repo pins actually hand
 * back for the space auth bucket and the records bucket, field by field, including fields
 * `ensureAuthorityStores` never sets explicitly? Also stands up one extra probe-owned
 * "custody-shape" stream (the same immutable-KV shape the auth store uses) and exercises its
 * create-only / second-put / delete / purge edges directly, so the defaults and the enforcement
 * can be read off the same broker in one pass.
 *
 * Underscore-prefixed and `.probe.ts`-suffixed so no suite gate enumerates it as a smoke.
 *
 * Run (after `pnpm install && pnpm build`, from the repo root):
 *   pnpm exec tsx implementations/auth/smoke/_kv-defaults.probe.ts
 */
import { DeliverPolicy, jetstream, jetstreamManager, RetentionPolicy, StorageType, type JetStreamManager, type StreamInfo } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { AUTHORITY_STORE_IMMUTABLE_FLAGS, ensureAuthorityStores, epAuthBucket, recordsBucket, WRITE_ONCE_PER_KEY } from "@cotal-ai/core";
import { authorityWriterGrants, openAuthorityClient } from "../src/authority-client.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const FIELDS = [
  "discard_new_per_subject", "allow_rollup_hdrs", "deny_delete", "deny_purge", "discard",
  "max_msgs_per_subject", "allow_msg_ttl", "subject_delete_marker_ttl", "allow_direct",
  "mirror_direct", "storage", "retention", "num_replicas", "max_age", "duplicate_window",
  "sealed", "metadata",
] as const;

function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const record = value as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = sortKeysDeep(record[key]);
    return out;
  }
  return value;
}

function printStreamInfo(name: string, info: StreamInfo): void {
  console.log(`STREAM ${name}`);
  console.log(JSON.stringify(sortKeysDeep(info.config), null, 2));
  const config = info.config as unknown as Record<string, unknown>;
  for (const field of FIELDS) {
    const value = config[field];
    console.log(`FIELD ${name} ${field} = ${value === undefined ? "absent" : JSON.stringify(value)}`);
  }
}

function describeError(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof Error && "code" in e) return `refused (code=${JSON.stringify(e.code)}): ${message}`;
  return `refused: ${message}`;
}

/** The stored last message of one subject, as the broker holds it: sequence, body length and
 *  every header. Read by the stream's message-get, which the writer profile is granted. */
async function printLast(jsm: JetStreamManager, stream: string, label: string, subject: string): Promise<void> {
  try {
    const stored = await jsm.streams.getMessage(stream, { last_by_subj: subject });
    if (!stored) { console.log(`${label}: no message`); return; }
    console.log(`${label}: seq=${stored.seq} bodyBytes=${stored.data.length} stored=${stored.timestamp}`);
    const names: string[] = [];
    if (stored.header) {
      for (const [name, values] of stored.header) {
        names.push(name);
        console.log(`${label}: header ${name} = ${JSON.stringify(values)}`);
      }
    }
    console.log(`${label}: headerNames=${JSON.stringify(names)}`);
  } catch (e) { console.log(`${label}: ${describeError(e)}`); }
}

async function attempt(label: string, action: () => Promise<unknown>): Promise<void> {
  try { await action(); console.log(`${label}: accepted`); }
  catch (e) { console.log(`${label}: ${describeError(e)}`); }
}

/** Dedicated custody for ONE probe-owned bucket only: no auth-store, lifecycle or mint authority.
 *  No exported grant profile creates an ARBITRARY stream name (every one is scoped to its own
 *  fixed bucket, e.g. environmentManagerAdmissionIndexGrants), so this mints the narrowest grant
 *  for the one name the probe itself picks, the same exact-scope-per-bucket shape those profiles
 *  use (authority-client.ts) and the same ad hoc inline shape the admission-index smoke's own
 *  "operator" connection uses for its stream-protection checks. */
function custodyGrants(buckets: readonly string[], connId: string): { publish: string[]; subscribe: string[] } {
  return {
    publish: ["$JS.API.INFO", ...buckets.flatMap((bucket) => [
      `$JS.API.STREAM.CREATE.KV_${bucket}`, `$JS.API.STREAM.INFO.KV_${bucket}`,
      `$JS.API.STREAM.MSG.GET.KV_${bucket}`, `$JS.API.STREAM.PURGE.KV_${bucket}`,
      // Granted on purpose: the message-delete refusal below must come from the stream's own
      // deny_delete, and a missing grant would refuse the same call for a different reason.
      `$JS.API.STREAM.MSG.DELETE.KV_${bucket}`, `$KV.${bucket}.>`,
    ])],
    subscribe: [`_INBOX_${connId}.>`],
  };
}

const fx = await startHostedAuthFixture("kv-defaults-probe", 1);
const account = fx.accounts[0]!;
let fatal = false;
try {
  // The shipped MINT WRITER profile: the exact credential service.ts's buildAuthAuthorityPlane
  // opens before calling ensureAuthorityStores (implementations/auth/src/service.ts, around its
  // own `ensureAuthorityStores(await jetstreamManager(writer.nc), new Kvm(writer.nc), space)`).
  // Its STREAM.CREATE/UPDATE/INFO/MSG.GET grants on both KV_<epAuthBucket> and KV_<recordsBucket>
  // cover steps 2 through 4 on this one connection; no second reader connection is needed.
  const writer = await openAuthorityClient({
    server: fx.servers, space: account.space,
    dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! },
    label: "kv-defaults-probe-writer", grants: (id) => authorityWriterGrants(account.space, id), log: () => {},
  });
  try {
    console.log(`BROKER ${writer.nc.info?.version ?? "unknown"}`);
    try {
      const jsm = await jetstreamManager(writer.nc);
      await ensureAuthorityStores(jsm, new Kvm(writer.nc), account.space);
      const authStream = `KV_${epAuthBucket(account.space)}`;
      const recordsStream = `KV_${recordsBucket(account.space)}`;
      printStreamInfo(authStream, await jsm.streams.info(authStream));
      printStreamInfo(recordsStream, await jsm.streams.info(recordsStream));

      // The marker a per-key expiry leaves, as THIS broker writes it and not as a test forges it:
      // one credential-family row with a 2 s message TTL, read before and after it expires, beside
      // a control row with no TTL.
      const js = jetstream(writer.nc);
      const prefix = `$KV.${epAuthBucket(account.space)}`;
      const liveSubject = `${prefix}.cred.uprobe.live`;
      const ttlSubject = `${prefix}.cred.uprobe.ttl`;
      await attempt("LIVE ROW PUT", () => js.publish(liveSubject, "live-row"));
      await attempt("TTL ROW PUT (Nats-TTL 2s)", () => js.publish(ttlSubject, "ttl-row", { ttl: "2s" }));
      await printLast(jsm, authStream, "TTL ROW BEFORE EXPIRY", ttlSubject);
      await new Promise((resolve) => setTimeout(resolve, 6000));
      await printLast(jsm, authStream, "TTL ROW AFTER EXPIRY", ttlSubject);
      await printLast(jsm, authStream, "CONTROL LIVE ROW", liveSubject);
      // The same two subjects as a LastPerSubject consumer delivers them, which is how the sealed
      // scanner reads. The writer profile may hold no consumer grant; a refusal is printed as one.
      await attempt("CONSUMER VIEW", async () => {
        const consumer = await js.consumers.get(authStream, {
          filter_subjects: [`${prefix}.cred.uprobe.>`], deliver_policy: DeliverPolicy.LastPerSubject,
        });
        const batch = await consumer.fetch({ max_messages: 2, expires: 3000 });
        for await (const message of batch) {
          const headers = message.headers ? [...message.headers].map(([name, values]) => `${name}=${JSON.stringify(values)}`) : [];
          console.log(`CONSUMER VIEW: subject=${message.subject.slice(prefix.length + 1)} seq=${message.seq} bodyBytes=${message.data.length} headers=[${headers.join(", ")}]`);
        }
      });
    } catch (e) {
      fatal = true;
      console.log(`FATAL ensureAuthorityStores/streams.info: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!fatal) {
      const bucket = `cotal_probe_custody_${account.space}`;
      const stream = `KV_${bucket}`;
      // The control: the same shape with deny_delete off, so a message delete that is refused on
      // the custody stream is shown to succeed where only that one flag differs.
      const controlBucket = `cotal_probe_control_${account.space}`;
      const controlStream = `KV_${controlBucket}`;
      try {
        const custody = await openAuthorityClient({
          server: fx.servers, space: account.space,
          dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! },
          label: "kv-defaults-probe-custody", grants: (id) => custodyGrants([bucket, controlBucket], id), log: () => {},
        });
        try {
          const custodyJsm = await jetstreamManager(custody.nc);
          await custodyJsm.streams.add({
            name: stream, subjects: [`$KV.${bucket}.>`],
            storage: StorageType.File, retention: RetentionPolicy.Limits, max_age: 0, allow_direct: false,
            ...AUTHORITY_STORE_IMMUTABLE_FLAGS, ...WRITE_ONCE_PER_KEY,
          });
          printStreamInfo(stream, await custodyJsm.streams.info(stream));
          const kv = await new Kvm(custody.nc).open(bucket);
          let created = 0;
          await attempt("CREATE", async () => { created = await kv.create("epoch", "v1"); });
          await attempt("SECOND PUT", () => kv.put("epoch", "v2"));
          await attempt("DELETE", () => kv.delete("epoch"));
          await attempt(`MSG DELETE seq ${created}`, () => custodyJsm.streams.deleteMessage(stream, created));
          await attempt("PURGE", () => custodyJsm.streams.purge(stream));

          await custodyJsm.streams.add({
            name: controlStream, subjects: [`$KV.${controlBucket}.>`],
            storage: StorageType.File, retention: RetentionPolicy.Limits, max_age: 0, allow_direct: false,
            ...AUTHORITY_STORE_IMMUTABLE_FLAGS, ...WRITE_ONCE_PER_KEY, deny_delete: false,
          });
          printStreamInfo(controlStream, await custodyJsm.streams.info(controlStream));
          const controlKv = await new Kvm(custody.nc).open(controlBucket);
          let controlCreated = 0;
          await attempt("CONTROL CREATE", async () => { controlCreated = await controlKv.create("epoch", "v1"); });
          await attempt(`CONTROL MSG DELETE seq ${controlCreated}`, () => custodyJsm.streams.deleteMessage(controlStream, controlCreated));
          const after = await custodyJsm.streams.info(controlStream);
          console.log(`CONTROL messages after delete = ${after.state.messages}`);
          const custodyAfter = await custodyJsm.streams.info(stream);
          console.log(`CUSTODY messages after delete attempt = ${custodyAfter.state.messages}`);
        } finally { await custody.close(); }
      } catch (e) {
        console.log(`SKIPPED custody-shape stream: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  } finally { await writer.close(); }
} finally { await fx.close(); }
console.log("KV DEFAULTS PROBE DONE");
process.exitCode = fatal ? 1 : 0;
