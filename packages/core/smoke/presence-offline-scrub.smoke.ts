/**
 * Presence offline-scrub test (no runner). When an endpoint goes offline gracefully it must NOT publish
 * the advisory attention fields in its raw presence KV record (SPEC §6: attention removed /
 * channelModes reset on offline). Observer-side roster materialization (toOffline) also scrubs, but this
 * reads the RAW KV record — what a direct wire consumer (e.g. a dashboard reading the KV) would see — to
 * prove the *publisher* itself is compliant.
 *
 * An offline seat is not waiting on an approval or an answer, so neither the published record nor an
 * observer's roster (watched or read on demand) keeps an `approval` or `input` condition once the seat
 * stops or its heartbeat lapses. A condition that says why the seat left, such as `auth`, stays.
 * Run: pnpm smoke:presence-scrub
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { CotalEndpoint, isReachable, mintLifecycleUid, presenceBucket, principalKey, DEV_OWNER, type Presence, type PresenceConditionCode } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const servers = `nats://127.0.0.1:${PORT}`;
const space = "scrubsmoke";
const id = "otto_scrub";
const HEARTBEAT_MS = 200;
const TTL_MS = 1_200;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const srv = spawn("nats-server", ["-js", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);
let pass = 0;
let failed = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) {
    pass++;
    return console.log(`  ✓ ${name}`);
  }
  failed++;
  console.log(`  x FAIL  ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
};
async function until(pred: () => boolean | Promise<boolean>, ms = 4_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (await pred()) return true;
  return pred();
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });

  // A watching observer (the manager, `cotal who`) and an on-demand reader (a seat's `cotal_roster`).
  // The reader heartbeats, so the watcher keeps hearing the bucket and may age a silent peer out.
  const watcher = new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false, heartbeatMs: HEARTBEAT_MS, ttlMs: TTL_MS, card: { name: "watcher", kind: "endpoint" } });
  const reader = new CotalEndpoint({ space, servers, channels: [], consume: false, watchPresence: false, heartbeatMs: HEARTBEAT_MS, ttlMs: TTL_MS, card: { name: "reader", kind: "agent" } });
  for (const ep of [watcher, reader]) ep.on("error", () => {});
  await watcher.start();
  await reader.start();
  const watched = (name: string) => watcher.getRoster().find((p) => p.card.name === name);
  const read = async (name: string) => (await reader.readPresence()).find((p) => p.card.name === name);

  const ep = new CotalEndpoint({ space, servers, channels: ["general"], card: { name: "otto", kind: "agent", id }, lifecycleUid: mintLifecycleUid() });
  ep.on("error", () => {});
  await ep.start();
  await ep.setAttention("dnd");
  await ep.setChannelModes({ general: "muted" });
  await ep.setStatus("waiting", "waiting for approval to run a command");
  await ep.setCondition({ code: "approval", source: "permission_prompt", since: Date.now() - 7 * 60_000 });
  await sleep(300);

  // A direct wire consumer of the presence KV (like a dashboard), bypassing observer-side scrub.
  const nc = await connect({ servers });
  const kv = await new Kvm(nc).open(presenceBucket(space));
  // Presence is keyed by the PRINCIPAL dot-form (`local.<id>` = card.id under the owner+actor grammar), not the raw id.
  const readRaw = async (): Promise<Presence | undefined> => (await kv.get(principalKey(DEV_OWNER, id).key))?.json<Presence>();

  const live = await readRaw();
  check("LIVE raw record carries attention + channelModes", live?.attention === "dnd" && live?.channelModes?.general === "muted");
  check("LIVE seat waiting on an approval shows it to the watcher", await until(() => watched("otto")?.condition?.code === "approval"), watched("otto"));

  await ep.stop(); // graceful → publishes an offline record
  await sleep(300);

  const off = await readRaw();
  check(
    "PUBLISHED offline raw record is scrubbed (status offline, no attention/channelModes)",
    off?.status === "offline" && off?.attention === undefined && off?.channelModes === undefined,
    off,
  );
  check("PUBLISHED offline raw record drops the approval condition", off?.status === "offline" && off?.condition === undefined, off);
  check("a stopped seat's watched row is offline with no approval", await until(() => watched("otto")?.status === "offline") && watched("otto")?.condition === undefined, watched("otto"));
  const readOff = await read("otto");
  check("a stopped seat's on-demand row is offline with no approval", readOff?.status === "offline" && readOff?.condition === undefined, readOff);

  // A seat that dies mid-prompt never publishes offline: its last record still says it is waiting, and
  // an older publisher's offline record may still carry the condition. Observers drop it either way.
  const seat = async (name: string, code: PresenceConditionCode, status: Presence["status"]) => {
    const card = { id: `local.${name}`, name, kind: "agent" as const };
    const record = { card, lifecycleUid: mintLifecycleUid(), status, condition: { code, since: Date.now() - 7 * 60_000 }, ts: Date.now() };
    await kv.put(card.id, JSON.stringify(record));
  };
  await seat("asker", "approval", "waiting");
  await seat("typer", "input", "waiting");
  await seat("leaver", "input", "offline");
  await seat("expired", "auth", "waiting");
  // The reader reads while they are live, as a seat does before it waits on a helper; their keys then
  // leave the bucket, and the next read keeps each one it saw as offline.
  check("the watcher and the reader see the dying seats live first",
    await until(() => watched("asker")?.condition?.code === "approval" && watched("typer")?.condition?.code === "input") &&
      (await read("asker"))?.condition?.code === "approval" && (await read("typer"))?.condition?.code === "input" && (await read("leaver"))?.status === "offline");
  const gone = [["asker", "approval", "a lapsed approval seat"], ["typer", "input", "a lapsed input seat"], ["leaver", "input", "an input seat's own offline record"]] as const;
  for (const [name, code, who] of gone) {
    check(`${who}: watched row is offline with no ${code}`, await until(() => watched(name)?.status === "offline") && watched(name)?.condition === undefined, watched(name));
    const row = await read(name);
    check(`${who}: on-demand row is offline with no ${code}`, row?.status === "offline" && row?.condition === undefined, row);
  }
  check("an offline row keeps an auth condition, which says why the seat left",
    await until(() => watched("expired")?.status === "offline") && watched("expired")?.condition?.code === "auth" && (await read("expired"))?.condition?.code === "auth",
    { watched: watched("expired"), read: await read("expired") });

  await nc.close();
  await reader.stop();
  await watcher.stop();
  if (failed) {
    console.log(`\nPRESENCE OFFLINE-SCRUB TEST FAILED ❌  (${failed} of ${pass + failed} checks)`);
    process.exitCode = 1;
  } else console.log(`\nPRESENCE OFFLINE-SCRUB TEST PASSED ✅  (${pass} checks)`);
} finally {
  srv.kill("SIGKILL");
  await awaitExit(srv);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker(); // last: ownership is held until this teardown has actually finished
}
process.exit(process.exitCode ?? 0);
