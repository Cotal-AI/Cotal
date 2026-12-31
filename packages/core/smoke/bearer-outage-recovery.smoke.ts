/**
 * A signed-in connection rides out a sign-in outage on its own. While the auth exchange is down,
 * a failed bearer renewal never ends the endpoint: it keeps the token it holds, is reported once
 * for the whole run of failures, and retries at most 10 s apart for the first five minutes and at
 * most a minute apart after that, for as long as the outage lasts. The first renewal that works is
 * adopted and the run of failures ends. The rebuild loop that redials a dropped connection is paced
 * the same way: its wait never exceeds a minute however many attempts fail, and a success starts
 * it from 3 s again. Nothing here waits for a person or a model.
 *
 * The outage is a bearer source that throws, timed on a pinned clock as bearer-inside-margin does.
 * A daemon worker swap, which no chat connection rides on, needs a real service and prints NOT
 * REACHED. No broker and no auth service. Imported from `../src/` so a change is seen without a build.
 *
 * Run: pnpm smoke:bearer-outage-recovery
 */
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, runAgentBearer } from "../src/index.js";

let passed = 0, failed = 0, unreached = 0;
const c = (name: string, ok: boolean) => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`); }
};

const OWNER = "local", ACTOR = "probe";
const seg = (o: unknown) => Buffer.from(JSON.stringify(o), "utf8").toString("base64url");
const mint = (iatMs: number, lifeMs: number, sig: string): string =>
  `${seg({ alg: "none", typ: "JWT" })}.${seg({ sub: OWNER, act: { actor: ACTOR }, iat: Math.floor(iatMs / 1000), exp: Math.floor((iatMs + lifeMs) / 1000) })}.${sig}`;

type Internals = {
  credentials: { refreshBearer: (initial?: boolean) => Promise<void>; renewalAnswer?: string };
  cred: { currentBearer?: string; bearerRenewalFailures: number };
  lifecycle: { stopped: boolean };
  reconnection: { nextRetryDelayMs(): number; resetRetryDelay(): void };
};

let down = false, missing = false;
let issued = 0;
const ep = new CotalEndpoint({
  space: "outage",
  card: { name: ACTOR, kind: "agent", owner: OWNER, actor: ACTOR },
  bearer: async () => {
    if (down) throw new Error("agent-bearer: the pinned exchange did not answer");
    // The renewal command of an agent whose Cotal is being replaced: its program file is not there.
    if (missing) return runAgentBearer([process.execPath, join(fileURLToPath(import.meta.url), "..", "no-such-program", "cotal.js"), "agent-bearer"]);
    issued++;
    return mint(Date.now(), 300_000, `t${issued}`);
  },
  sentinelCreds: "creds",
  registerPresence: false,
  watchPresence: false,
  consume: false,
});
const warnings: string[] = [];
ep.on("error", () => {});
ep.on("warning", (err: Error) => { warnings.push(err.message); });
const internals = ep as unknown as Internals;

/** One renewal at a pinned `now`. Returns the retry delay it armed, if it armed one. */
const renewAt = async (nowMs: number): Promise<number | undefined> => {
  const realNow = Date.now;
  const realSetTimeout = globalThis.setTimeout;
  let armed: number | undefined;
  Date.now = () => nowMs;
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    armed = ms ?? 0;
    const timer = realSetTimeout(fn, 3_600_000);
    timer.unref?.();
    return timer;
  }) as unknown as typeof setTimeout;
  try { await internals.credentials.refreshBearer(); }
  finally { Date.now = realNow; globalThis.setTimeout = realSetTimeout; }
  return armed;
};

try {
  console.log("bearer-outage-recovery.smoke:");
  await internals.credentials.refreshBearer(true);
  const held = internals.cred.currentBearer;
  c("the connection holds a token before the outage", typeof held === "string");

  // A 45-minute outage, renewal attempts as the retry timer would make them.
  down = true;
  const start = Date.now();
  const delays: Array<{ at: number; delay: number | undefined }> = [];
  let threw = false;
  for (let at = start; at < start + 45 * 60_000;) {
    let delay: number | undefined;
    try { delay = await renewAt(at); } catch { threw = true; break; }
    delays.push({ at: at - start, delay });
    at += delay ?? 60_000;
  }
  c("no renewal during the outage throws or ends the endpoint", !threw && !internals.lifecycle.stopped);
  c("  every failed renewal arms another attempt", delays.length > 0 && delays.every((d) => typeof d.delay === "number" && d.delay > 0));
  c("  at most 10 s apart for the first five minutes", delays.filter((d) => d.at < 300_000).every((d) => d.delay! <= 10_000));
  c("  and at most a minute apart after that", delays.every((d) => d.delay! <= 60_000));
  c("  the outage is reported once for the whole run", warnings.filter((w) => /bearer refresh failed/.test(w)).length === 1);
  c("  the token held before the outage is kept", internals.cred.currentBearer === held);

  down = false;
  await renewAt(start + 45 * 60_000);
  c("the first renewal after the outage is adopted", internals.cred.currentBearer !== held && issued === 2);
  c("  and ends the run of failures", internals.cred.bearerRenewalFailures === 0);

  // The program that renews is away for a moment, as while an update replaces it.
  missing = true;
  const kept = internals.cred.currentBearer, before = warnings.length, away = await renewAt(start + 46 * 60_000);
  c("a renewal whose program is missing says so", warnings.length === before + 1 && /bearer refresh failed \([\s\S]*Cannot find module/.test(warnings.at(-1)!));
  c("  it is tried again within 10 s, and the token held is kept", away !== undefined && away > 0 && away <= 10_000 && internals.cred.currentBearer === kept);
  c("  and it does not read as a refused sign-in", internals.credentials.renewalAnswer === undefined && !internals.lifecycle.stopped);
  missing = false;
  await renewAt(start + 46 * 60_000 + 10_000);
  c("  the next renewal is adopted", internals.cred.currentBearer !== kept && internals.cred.bearerRenewalFailures === 0);

  // The rebuild loop's pacing (endpoint-reconnect.ts), however long the broker stays away.
  const waits = Array.from({ length: 40 }, () => internals.reconnection.nextRetryDelayMs());
  c("a dropped connection's redial waits are capped at a minute across 40 failed attempts", waits.every((w) => w > 0 && w <= 60_000));
  internals.reconnection.resetRetryDelay();
  c("  and a successful redial starts the next drop's wait from 3 s again", internals.reconnection.nextRetryDelayMs() <= 3_000);

  unreached++;
  console.log("  NOT REACHED a chat connection rides through a daemon worker swap (needs a real service on a test machine)");
} finally {
  await ep.stop();
}
console.log(`BEARER OUTAGE RECOVERY: ${passed} passed, ${failed} failed, ${unreached} not reached`);
console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
process.exit(failed ? 1 : 0);
