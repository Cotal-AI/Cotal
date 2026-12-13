/** A person's enable of a space, sent while the daemon waits to ask the account host again after a refused read, gets its Manager
 *  start asked for before the enable is answered, as it is when no read has failed. The daemon is real. The account host is a local
 *  fixture, and the Manager is a stand-in whose start answers at once. The control run has no refused read. In the other run the
 *  host refuses the poll's conditional read twice, which puts the daemon in its wait, and then the enable is sent. A cell that
 *  cannot reach its step prints NOT REACHED with a fixed reason. */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveIdpSession } from "@cotal-ai/auth";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { exchangeDesktopRequest } from "../daemon/desktop.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { createHostedManagers } from "../daemon/manager.js";
import { serveDaemon, type ServerCounters } from "../daemon/server.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { DAEMON_OWNER_PROTOCOLS } from "../daemon/worker-protocol.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"].includes(key)) delete process.env[key];

let status = 0;
let passed = 0;
let failed = 0;
const report = (cell: string, outcome: "PASS" | "FAIL" | "NOT REACHED", reason: string) => {
  console.log(`${outcome} ${cell}: ${reason}`);
  if (outcome === "PASS") passed += 1;
  if (outcome === "FAIL") failed += 1;
  if (outcome === "FAIL") status = Math.max(status, 1);
  if (outcome === "NOT REACHED") status = Math.max(status, 2);
};

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const jwt = (sub: string) => `${encode({ alg: "EdDSA", typ: "JWT" })}.${encode({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.${encode("signature")}`;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (!test() && Date.now() < end) await sleep(50);
  return test();
}

const row = (origin: string, slug: string) => ({
  id: `id-${slug}`, slug, name: slug, kind: "team", role: "member",
  registration: {
    space: slug, server: "nats://127.0.0.1:1", tlsRequired: false, sentinelCreds: `${slug}-sentinel`,
    userAuth: { provider: "cotal", idp: { url: `${origin}/api/auth`, issuer: origin, audience: "cotal-cli" }, endpoints: { url: `${origin}/exchange` } },
  },
});

type Outcome =
  | { reached: true; startedAt: number | undefined; disconnectedAt: number | undefined; repliedAt: number; readsInWindow: number; heartbeatsRefused: number }
  | { reached: false; reason: "the daemon did not become ready" | "the daemon run did not finish" | "the stand-in space was not accepted" | "the daemon did not enter its wait after a refused read" | "the daemon did not accept the request" | "the daemon did not ask for a start within 30 s of the enable" | "the daemon did not ask for the first start" | "the daemon did not ask to disconnect within 30 s of the disable"
    | "the write reached the host after the wait could have ended" | "the daemon made no read between the write and the reply" | "the first read after the write came after the wait could have ended"
    | "the scheduled read did not reach the host while the write was held"
    | "the rename did not reach the daemon while the read was held" | "the rename was not answered before the held read ended" | "the new poll's heartbeat was not refused once" | "the new poll's heartbeat was not seen" };

/** How long the host keeps the scheduled read open after it has answered the write. The daemon needs only a few milliseconds to
 *  take the answer and end the wait; the read must end after that for the cell to mean what it says. A longer gap than the daemon
 *  needs does no harm, a shorter one could let the read end first and the run pass without the order it is meant to show. */
const READ_OPEN_AFTER_WRITE_MS = 1_000, WRITE_HELD_BOUND_MS = 25_000;

/** The shortest wait a second refused read can set is 2.5 s, and each later one waits longer. A run that sends its write, or sees the
 *  closing read, later than this after the last refusal did not test what it says, so it prints NOT REACHED. */
const SHORTEST_WAIT_MS = 2_500, WRITE_DEADLINE_MS = 2_000;

/** One daemon, one request: an enable of a space the host does not list yet, or, with `disable`, a disable of a space the host lists
 *  and the daemon has started. `refuse` makes the host refuse the poll's conditional read until the daemon has waited twice, and then
 *  the request is sent. `refuseAfterWrite` makes the host refuse every read of the list once it has taken the write, and the run then
 *  counts the reads the host sees in the 4 s that follow the first of them, instead of waiting for a start. `overlap` holds the answer to
 *  the write until the daemon's scheduled read of the list has reached the host, answers the write, and then ends that read after
 *  READ_OPEN_AFTER_WRITE_MS: with a plain 5xx answer ("refused") or by dropping its connection ("dropped"). `rename` sends a rename of
 *  the computer the moment the scheduled read is held, which makes the poll that ends the held read start the next poll at once, and
 *  the host refuses that poll's heartbeat once ("heartbeat-refused") or answers it ("heartbeat-answered"). All times are the host's own
 *  clock, in this process, so a slow machine moves them together. */
async function enable(refuse: boolean, refuseAfterWrite = false, disable = false, overlap?: "refused" | "dropped", rename?: "heartbeat-refused" | "heartbeat-answered"): Promise<Outcome> {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "enable-backoff-")));
  const previous = { home: process.env.HOME, config: process.env.XDG_CONFIG_HOME, cotal: process.env.COTAL_HOME };
  const machineHome = join(root, "cotal"), runtime = join(root, "rt");
  mkdirSync(join(root, "home"), { mode: 0o700 });
  mkdirSync(machineHome, { mode: 0o700 });
  mkdirSync(runtime, { mode: 0o700 });
  process.env.HOME = join(root, "home");
  process.env.XDG_CONFIG_HOME = join(root, "config");
  process.env.COTAL_HOME = machineHome;
  let revision = 1, enabled = disable, refusing = false, refused = 0, written = false;
  const seen: { lastRefusalAt?: number; refusalBeforeWrite?: number; writeAt?: number; reads: number[] } = { reads: [] };
  let origin = "";
  let answerWrite: (() => void) | undefined, heldRead: ServerResponse | undefined, overlapped = false;
  let heartbeatsLeft = 0, heartbeatsRefused = 0, heartbeatsAfterWrite = 0, sendRename: (() => void) | undefined, renamed: Promise<boolean> | undefined;
  let readEndedAt: number | undefined, renameAnsweredAt: number | undefined;
  const bound = overlap ? setTimeout(() => answerWrite?.(), WRITE_HELD_BOUND_MS) : undefined;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader("content-type", "application/json");
    const url = req.url ?? "";
    if (url === "/api/auth/token") { res.end(JSON.stringify({ token: jwt("owner") })); return; }
    const listing = url.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
    const intent = url.match(/^\/api\/machines\/([0-9a-f-]+)\/spaces\/[A-Za-z0-9_-]+$/);
    if (listing && req.method === "PUT") {
      req.resume();
      if (seen.writeAt !== undefined) heartbeatsAfterWrite += 1;
      if (heartbeatsLeft > 0) { heartbeatsLeft -= 1; heartbeatsRefused += 1; res.writeHead(500); res.end("{}"); return; }
      res.end(JSON.stringify({ v: 1, machine: { id: listing[1], lastSeenAt: new Date().toISOString(), revision } }));
      return;
    }
    if (intent && req.method === "PUT") {
      let raw = "";
      req.on("data", chunk => { raw += String(chunk); });
      req.on("end", () => {
        enabled = (JSON.parse(raw) as { enabled?: boolean }).enabled === true; revision += 1; written = refuseAfterWrite;
        seen.refusalBeforeWrite = seen.lastRefusalAt; seen.writeAt = performance.now();
        heartbeatsLeft = rename === "heartbeat-refused" ? 1 : 0;
        const answer = JSON.stringify({ v: 1, machineId: intent[1], revision });
        if (!overlap) { res.end(answer); return; }
        answerWrite = () => {
          answerWrite = undefined;
          res.end(answer);
          setTimeout(() => {
            readEndedAt = performance.now();
            if (overlap === "dropped") heldRead?.socket?.destroy();
            else { heldRead?.writeHead(500); heldRead?.end("{}"); }
          }, READ_OPEN_AFTER_WRITE_MS);
        };
        if (heldRead) answerWrite();
      });
      return;
    }
    if (listing && req.method === "GET") {
      if (overlap && answerWrite && req.headers["if-none-match"]) { heldRead = res; overlapped = true; sendRename?.(); answerWrite(); return; }
      if (written) { seen.reads.push(performance.now()); res.writeHead(500); res.end("{}"); return; }
      // Only the poll's read carries the tag of the list it already holds. The enable's own reads send none.
      if (refusing && req.headers["if-none-match"]) { refused += 1; seen.lastRefusalAt = performance.now(); res.writeHead(500); res.end("{}"); return; }
      const etag = `"r${revision}"`;
      if (req.headers["if-none-match"] === etag) { res.writeHead(304); res.end(); return; }
      res.setHeader("etag", etag);
      const spaces = enabled ? [row(origin, "alpha")] : [];
      res.end(JSON.stringify({ v: 1, machineId: listing[1], revision, bindingRevisions: Object.fromEntries(spaces.map(item => [item.id, revision])),
        account: { idpUrl: `${origin}/api/auth`, issuer: origin, sub: "owner" }, spaces }));
      return;
    }
    res.writeHead(404); res.end("{}");
  });
  let daemon: Awaited<ReturnType<typeof serveDaemon>> | undefined;
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const idpUrl = `${origin}/api/auth`;
    saveIdpSession(machineHome, idpUrl, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 });
    const account = { idpUrl, issuer: origin, sub: "owner", ownerKey: createHash("sha256").update(`${origin}\0owner`).digest("hex"), catalogUrl: `${origin}/api/spaces` };
    try {
      const { importAccountComputerSpace } = await import("@cotal-ai/cli/space-catalog");
      importAccountComputerSpace(account as never, row(origin, "alpha") as never);
    } catch { return { reached: false, reason: "the stand-in space was not accepted" }; }
    let startedAt: number | undefined, disconnectedAt: number | undefined;
    const counters: ServerCounters = {
      accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0,
      loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0,
      serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0,
    };
    const paths = daemonPathsFor(machineHome, { XDG_RUNTIME_DIR: runtime });
    if (rename) sendRename = () => { renamed ??= exchangeDesktopRequest({ paths }, { op: "name", name: "renamed-computer" }).then(answer => { if (answer.ok === true) renameAnsweredAt = performance.now(); return answer.ok === true; }, () => false); };
    daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome, log: () => {},
      worker: async (opts, home, services, notify) => createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
        opts, machineHome: home, services, counters, diskFull: createDiskFullState(notify), notifyStatusWatchers: notify,
        createManagers: (...args) => ({
          ...createHostedManagers(...args),
          async start(space: string) { startedAt ??= performance.now(); return { space, state: "answering" as const, restarts: 0, connectors: [{ agent: "claude", state: "available" }] } as never; },
          async disconnect() { disconnectedAt ??= performance.now(); return {} as never; },
        }),
      }) });
    const live = daemon;
    if (!await until(() => live.status().account?.hostSupport === "supported" && live.status().account?.desiredRevision === 1, 20_000)) return { reached: false, reason: "the daemon did not become ready" };
    await sleep(1_500);
    if (disable && !await until(() => startedAt !== undefined, 30_000)) return { reached: false, reason: "the daemon did not ask for the first start" };
    if (refuse) {
      refusing = true;
      const waiting = () => refused >= 2 && (live.status().account as unknown as { cloud?: { state?: string } } | undefined)?.cloud?.state === "retrying";
      if (!await until(waiting, 30_000)) return { reached: false, reason: "the daemon did not enter its wait after a refused read" };
    }
    const reply = await exchangeDesktopRequest({ paths }, { op: "space-intent", space: "alpha", enabled: !disable }).catch(() => undefined);
    const repliedAt = performance.now();
    if (!reply?.ok) return { reached: false, reason: "the daemon did not accept the request" };
    if (refuse) {
      // The request waits for the poll that is in flight before it writes, so the second refusal has been taken into account by the
      // time the write arrives. The wait it set ends no sooner than SHORTEST_WAIT_MS after that refusal.
      const { refusalBeforeWrite: refusal, writeAt: wrote } = seen;
      if (refusal === undefined || wrote === undefined || wrote - refusal >= WRITE_DEADLINE_MS) return { reached: false, reason: "the write reached the host after the wait could have ended" };
      if (overlap && !overlapped) return { reached: false, reason: "the scheduled read did not reach the host while the write was held" };
      if (rename && !(renamed && await renamed)) return { reached: false, reason: "the rename did not reach the daemon while the read was held" };
      if (rename && (renameAnsweredAt === undefined || (readEndedAt !== undefined && renameAnsweredAt > readEndedAt))) return { reached: false, reason: "the rename was not answered before the held read ended" };
      if (rename === "heartbeat-refused" && heartbeatsRefused !== 1) return { reached: false, reason: "the new poll's heartbeat was not refused once" };
      if (rename === "heartbeat-answered" && heartbeatsAfterWrite < 1) return { reached: false, reason: "the new poll's heartbeat was not seen" };
      if (refuseAfterWrite) {
        const first = seen.reads[0];
        if (first === undefined || first > repliedAt) return { reached: false, reason: "the daemon made no read between the write and the reply" };
        if (first - refusal >= SHORTEST_WAIT_MS) return { reached: false, reason: "the first read after the write came after the wait could have ended" };
        await sleep(Math.max(0, first + 4_000 - performance.now()));
        return { reached: true, startedAt, disconnectedAt, repliedAt, readsInWindow: seen.reads.filter(at => at < first + 4_000).length, heartbeatsRefused };
      }
    }
    if (disable) {
      if (!await until(() => disconnectedAt !== undefined, 30_000)) return { reached: false, reason: "the daemon did not ask to disconnect within 30 s of the disable" };
    } else if (!await until(() => startedAt !== undefined, 30_000)) return { reached: false, reason: "the daemon did not ask for a start within 30 s of the enable" };
    return { reached: true, startedAt, disconnectedAt, repliedAt, readsInWindow: 0, heartbeatsRefused };
  } catch { return { reached: false, reason: "the daemon run did not finish" }; }
  finally {
    clearTimeout(bound);
    await daemon?.close().catch(() => {});
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [name, value] of [["HOME", previous.home], ["XDG_CONFIG_HOME", previous.config], ["COTAL_HOME", previous.cotal]] as const)
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    rmSync(root, { recursive: true, force: true });
  }
}

const startFirst = (outcome: Outcome) => outcome.reached && outcome.startedAt !== undefined && outcome.startedAt <= outcome.repliedAt;

const control = await enable(false);
if (control.reached && startFirst(control)) report("control: with no refused read, the start is asked for before the enable is answered", "PASS", "the start came first");
else if (control.reached) report("control: with no refused read, the start is asked for before the enable is answered", "NOT REACHED", "the enable was answered before the start with no refused read, so the order the cell checks is not the control's");
else report("control: with no refused read, the start is asked for before the enable is answered", "NOT REACHED", control.reason);

const label = "backoff: after refused reads, the start is asked for before the enable is answered";
const waited = await enable(true);
const controlled = startFirst(control);
if (!controlled) report(label, "NOT REACHED", "the control did not show the start before the answer");
else if (!waited.reached) report(label, "NOT REACHED", waited.reason);
else if (startFirst(waited)) report(label, "PASS", "the start came first");
else report(label, "FAIL", waited.startedAt === undefined ? "no start was asked for" : `the start was asked for ${Math.round(waited.startedAt - waited.repliedAt)} ms after the enable was answered`);

// A disable is the same write and the same closing settle. With the space started, the host lists it until the write, so the
// disconnect is asked for only by the read after the write. The back-off cell is red at the unfixed head: it was measured there, and
// the disconnect was asked for seconds after the answer. The control is run with the fix in the tree.
const disconnectFirst = (outcome: Outcome) => outcome.reached && outcome.disconnectedAt !== undefined && outcome.disconnectedAt <= outcome.repliedAt;
const offControl = await enable(false, false, true);
const offControlled = disconnectFirst(offControl);
const offControlName = "control: with no refused read, the disconnect is asked for before the disable is answered";
if (offControlled) report(offControlName, "PASS", "the disconnect came first");
else if (offControl.reached) report(offControlName, "NOT REACHED", "the disable was answered before the disconnect with no refused read, so the order the cell checks is not the control's");
else report(offControlName, "NOT REACHED", offControl.reason);

const off = await enable(true, false, true);
const offLabel = "backoff: after refused reads, the disconnect is asked for before the disable is answered";
if (!offControlled) report(offLabel, "NOT REACHED", "the control did not show the disconnect before the answer");
else if (!off.reached) report(offLabel, "NOT REACHED", off.reason);
else if (disconnectFirst(off)) report(offLabel, "PASS", "the disconnect came first");
else report(offLabel, "FAIL", off.disconnectedAt === undefined ? "no disconnect was asked for" : `the disconnect was asked for ${Math.round(off.disconnectedAt - off.repliedAt)} ms after the disable was answered`);

// The wait can end while the write is still on its way, and the poll that then starts is still open when the write returns. The host
// holds the answer to the write until that poll's read has reached it, answers the write, and ends the read a second later. A read
// answered with a plain refusal is dropped by the daemon once the write is known (its list is older than the write), so it sets no new
// wait: that is the control. A read that fails to connect is not dropped that way and sets a new wait after the write has ended the
// old one, so the closing read has nothing to read and the start comes seconds after the answer: that is the cell that is red.
const overlapControl = await enable(true, false, false, "refused");
const overlapControlled = startFirst(overlapControl);
const overlapControlName = "overlap control: a read that is refused after the write was taken leaves the start before the enable's answer";
if (!controlled) report(overlapControlName, "NOT REACHED", "the control did not show the start before the answer");
else if (overlapControlled) report(overlapControlName, "PASS", "the start came first");
else if (overlapControl.reached) report(overlapControlName, "NOT REACHED", "the enable was answered before the start although the read was only refused, so the overlap is not the one the cell checks");
else report(overlapControlName, "NOT REACHED", overlapControl.reason);

const overlapDropped = await enable(true, false, false, "dropped");
const overlapLabel = "overlap: a read that fails to connect after the write was taken leaves the start before the enable's answer";
if (!overlapControlled) report(overlapLabel, "NOT REACHED", "the overlap control did not show the start before the answer");
else if (!overlapDropped.reached) report(overlapLabel, "NOT REACHED", overlapDropped.reason);
else if (startFirst(overlapDropped)) report(overlapLabel, "PASS", "the start came first");
else report(overlapLabel, "FAIL", overlapDropped.startedAt === undefined ? "no start was asked for" : `the start was asked for ${Math.round(overlapDropped.startedAt - overlapDropped.repliedAt)} ms after the enable was answered`);

// A rename of the computer while the scheduled read is held. The rename marks the owner so that the poll that ends the held read starts
// the next poll at once, before the enable's continuation clears the wait, and the rename also makes that poll begin with a heartbeat.
// The held read is answered with a plain refusal, which the daemon drops without setting a wait, so the next poll is the one that
// matters (a dropped read sets its own wait and no next poll starts). In the control the host answers that heartbeat and the poll reads
// the list, which starts the Manager before the enable is answered. In the other run the host refuses that heartbeat once, the poll sets
// a wait after the clear, and the closing read is skipped. Both runs are NOT REACHED unless the rename reached the daemon while the
// read was held and the heartbeat of the new poll was seen (control) or refused once (the run that can be red).
const renameControl = await enable(true, false, false, "refused", "heartbeat-answered");
const renameControlled = startFirst(renameControl);
const renameControlName = "rename control: a rename while the read is held, with the new poll's heartbeat answered, leaves the start before the enable's answer";
if (!controlled || !overlapControlled) report(renameControlName, "NOT REACHED", "the control did not show the start before the answer");
else if (renameControlled) report(renameControlName, "PASS", "the start came first");
else if (renameControl.reached) report(renameControlName, "NOT REACHED", "the enable was answered before the start although the new poll's heartbeat was answered, so the rename is not the cause the cell checks");
else report(renameControlName, "NOT REACHED", renameControl.reason);

const renameRefused = await enable(true, false, false, "refused", "heartbeat-refused");
const renameLabel = "rename: a rename while the read is held, with the new poll's heartbeat refused, leaves the start before the enable's answer";
if (!renameControlled) report(renameLabel, "NOT REACHED", "the rename control did not show the start before the answer");
else if (!renameRefused.reached) report(renameLabel, "NOT REACHED", renameRefused.reason);
else if (startFirst(renameRefused)) report(renameLabel, "PASS", "the start came first");
else report(renameLabel, "FAIL", renameRefused.startedAt === undefined ? "no start was asked for" : `the start was asked for ${Math.round(renameRefused.startedAt - renameRefused.repliedAt)} ms after the enable was answered`);

// The wait ends with the enable's write, so the closing read is made at once. A host that refuses it again sets the wait again and
// the next read comes after it. The window starts at the host's own sight of that first read and lasts 4 s, which is shorter than the
// shortest wait the refusal it gets can set (5 s, the third's), so the daemon makes exactly one read in it, on a slow machine too:
// the window moves with the read. The run is NOT REACHED when its own precondition did not hold: the write came more than 2 s after
// the last refusal, or the first read after the write was not made between the write and the reply, or came 2.5 s or more after the
// last refusal (the shortest wait the second refusal sets), when it could be the scheduled retry. The failure count the wait grows
// with is not visible from outside, so this cell shows one read and no loop. It was never red for the defect: without the fix the
// closing settle reads nothing, so the run is NOT REACHED, "the daemon made no read between the write and the reply".
const again = await enable(true, true);
const loop = "backoff: a host that still refuses the read after the enable is asked once and then waited for, with no loop";
if (!controlled) report(loop, "NOT REACHED", "the control did not show the start before the answer");
else if (!again.reached) report(loop, "NOT REACHED", again.reason);
else if (again.readsInWindow === 1) report(loop, "PASS", "one read in the 4 s that follow the first read after the write");
else report(loop, "FAIL", `${again.readsInWindow} reads in the 4 s that follow the first read after the write, expected 1`);

emitSentinel({ passed, failed });
process.exitCode = status;
