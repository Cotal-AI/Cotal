/**
 * How often an unanswered describe is re-published inside its deadline. Counts what a private broker
 * sees on the describe request subject, from a tap connection that never replies, so the count does
 * not depend on the client. Gaps are 250, 500, 1000, 2000 ms and then 2000 ms each: 8 publications
 * in 10 s, 5 in 5 s. The base and the factor are SPEC 13.8's; the cap here is 2 s, not its 15 s, and
 * there is no jitter, so a responder that registers late is found within 2 s of registering.
 *
 * Needs nats-server on PATH. Run: pnpm smoke:describe-republish
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  deriveReplySubject, describeEndpoint, epClassQueueGroup, epRequestObservationFilter, epServeFilter, isReachable,
  mintLifecycleUid, parseEpSubject, unansweredRequest, type EpCaller,
} from "../src/index.js";

const suite = createSuite();
const check = suite.check;
const enc = new TextEncoder(), dec = new TextDecoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const space = "describe-republish";
const caller: EpCaller = { owner: "local", actor: "caller", uid: mintLifecycleUid() };

const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", dir, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const conns: NatsConnection[] = [];
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  const open = async () => { const c = await connect({ servers }); conns.push(c); return c; };
  const callerNc = await open(), serviceNc = await open(), tapNc = await open();

  const tap = async (endpoint: string) => {
    const at: number[] = [];
    tapNc.subscribe(epRequestObservationFilter(space, { route: "one", endpoint, command: "describe", issued: false }), {
      callback: (err, msg) => {
        if (err) return;
        const parsed = parseEpSubject(msg.subject);
        if (parsed?.plane === "request" && parsed.endpoint === endpoint && parsed.command === "describe") at.push(performance.now());
      },
    });
    await tapNc.flush();
    return at;
  };

  const respond = async (endpoint: string) => {
    const instanceId = mintLifecycleUid();
    serviceNc.subscribe(epServeFilter(space, "one", endpoint), {
      queue: epClassQueueGroup(endpoint),
      callback: (err, msg) => {
        if (err) return;
        const parsed = parseEpSubject(msg.subject);
        if (parsed?.plane !== "request" || parsed.command !== "describe") return;
        const { id } = JSON.parse(dec.decode(msg.data)) as { id: string };
        serviceNc.publish(deriveReplySubject(space, parsed, { instanceId, epoch: 1 }), enc.encode(JSON.stringify({
          v: 1, id, ok: true, data: { public: true, descriptor: { endpoint, owner: "local", clusters: [] } },
        })));
      },
    });
    await serviceNc.flush();
    return instanceId;
  };

  const settle = async () => { await callerNc.flush(); await tapNc.flush(); };

  const unansweredRun = async (endpoint: string, deadlineMs: number) => {
    const at = await tap(endpoint);
    let error: unknown;
    try { await describeEndpoint(callerNc, space, endpoint, caller, { deadlineMs }); } catch (e) { error = e; }
    await settle();
    return { at, error };
  };
  const isDeadline = (e: unknown) => unansweredRequest(e) && (e as { code?: string }).code === "deadline-exceeded";

  // Control B: a responder is there from the start, so the tap must read exactly one publication.
  {
    const endpoint = "org.example.describe-b", at = await tap(endpoint), instanceId = await respond(endpoint);
    const { responder } = await describeEndpoint(callerNc, space, endpoint, caller, { deadlineMs: 3000 });
    await settle();
    check("control: a responder serving describe from the start answers the describe", responder.instanceId === instanceId, responder);
    check("control: the tap counts exactly one publication for it", at.length === 1, at.length);
  }

  // Control C: a responder that registers 300 ms in is still reached by a re-publish. It assumes
  // sleep(300) plus respond() finish before the 750 ms publication; a slower machine is still
  // answered by the 1750 ms one, the last before the 3 s deadline, so the bounds allow 2 to 4
  // publications and an answer before 2000 ms.
  {
    const endpoint = "org.example.describe-c", at = await tap(endpoint), started = performance.now();
    const run = describeEndpoint(callerNc, space, endpoint, caller, { deadlineMs: 3000 });
    await sleep(300);
    const instanceId = await respond(endpoint);
    let answered: string | undefined, error: unknown;
    try { answered = (await run).responder.instanceId; } catch (e) { error = e; }
    const elapsed = Math.round(performance.now() - started);
    await settle();
    console.log(`FACT: late responder answered after ${elapsed} ms, ${at.length} publications`);
    check("control: a responder registering at about 300 ms is answered", answered === instanceId, { answered, error });
    check("control: its answer needed a re-publish, and no more than four", at.length >= 2 && at.length <= 4, at.length);
    check("control: its answer arrives within 2000 ms of the start", elapsed < 2000, elapsed);
  }

  // Cell A (5 s): no responder anywhere; the describe runs to its deadline.
  {
    const { at, error } = await unansweredRun("org.example.describe-a5", 5000);
    console.log(`FACT: unanswered 5000 ms describe published ${at.length} times`);
    check("5 s describe with no responder ends deadline-exceeded and unanswered", isDeadline(error), error);
    check("5 s describe with no responder publishes 4 to 6 times", at.length >= 4 && at.length <= 6, at.length);
  }

  // Cell A (10 s): the report. Also reads the gaps the broker saw.
  {
    const { at, error } = await unansweredRun("org.example.describe-a", 10_000);
    const gaps = at.slice(1).map((t, i) => Math.round(t - at[i]!));
    console.log(`FACT: unanswered 10000 ms describe published ${at.length} times, gaps ms ${gaps.join(" ")}`);
    check("10 s describe with no responder ends deadline-exceeded and unanswered", isDeadline(error), error);
    check("10 s describe with no responder publishes 7 to 9 times", at.length >= 7 && at.length <= 9, at.length);
    const expected = [250, 500, 1000, 2000];
    check("its first four gaps double from 250 ms: 250, 500, 1000, 2000",
      expected.every((want, i) => gaps[i] !== undefined && gaps[i]! >= want - 60 && gaps[i]! <= want + 300), gaps);
  }

  suite.finish();
} finally {
  for (const c of conns) await c.close();
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true }); release();
}
