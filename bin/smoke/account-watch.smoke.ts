/**
 * This computer's vitals for somebody who is looking at them in the account: asked about only where the server has the question, sent only while it says that
 * somebody looks, and ended at once by a stop, an update and a sign-out.
 *
 * Run: pnpm smoke:daemon-account-restart (one of its suites)
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AccountMachineLiveRefused, askAccountMachineWatch, saveIdpSession, sendAccountMachineVitals } from "@cotal-ai/auth";
import type { ComputerVitals } from "@cotal-ai/manager/vitals";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"].includes(key)) delete process.env[key];
const root = mkdtempSync(join(tmpdir(), "watch-"));
process.env.HOME = join(root, "person");
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.COTAL_HOME = join(root, "cotal");
for (const dir of [process.env.HOME, process.env.COTAL_HOME]) mkdirSync(dir, { mode: 0o700 });
const { createAccountComputer } = await import("../daemon/account.js");
const { createAccountReconciler } = await import("../daemon/account-reconcile.js");
const { createAccountWatches } = await import("../daemon/account-watch.js");
const { createHostedManagers } = await import("../daemon/manager.js");
const { createServiceConnections } = await import("../daemon/service.js");
const { check, finish } = createSuite();

type Reply = { status: number; body?: unknown; headers?: Record<string, string>; after?: number } | "hold";
const NOBODY: Reply = { status: 204 }, looks = (intervalMs: number, forMs: number): Reply => ({ status: 200, body: { intervalMs, forMs } });
let watchReply: (count: number) => Reply = () => NOBODY, vitalsReply: (count: number) => Reply = () => ({ status: 204 }), announce: Record<string, unknown> = {}, revision = 1;
let asks: { at: number; line: string; auth?: string }[] = [], samples: { at: number; body: ComputerVitals }[] = [], open = 0, mostOpen = 0, held = 0, others = 0;
const forget = () => { asks = []; samples = []; mostOpen = 0; };
const machineId = crypto.randomUUID(), route = `/api/cli/machines/${machineId}`;
async function answer(res: ServerResponse, reply: Reply): Promise<void> {
  if (reply === "hold") { held++; res.once("close", () => { held--; }); return; }
  if (reply.after) await delay(reply.after);
  res.writeHead(reply.status, reply.headers).end(reply.body === undefined ? undefined : typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
}
async function text(req: IncomingMessage): Promise<string> { let body = ""; for await (const chunk of req) body += String(chunk); return body; }
const server = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  void (async () => {
    const body = await text(req), tail = req.url!.slice("/api/cli/machines/".length + 36);
    if (tail === "/watch") { asks.push({ at: performance.now(), line: `${req.method} ${req.url}`, auth: req.headers.authorization }); await answer(res, watchReply(asks.length)); return; }
    if (tail === "/vitals" && req.method === "PUT") {
      samples.push({ at: performance.now(), body: JSON.parse(body) as ComputerVitals });
      mostOpen = Math.max(mostOpen, ++open);
      await answer(res, vitalsReply(samples.length)).finally(() => { open--; });
      return;
    }
    const id = req.url!.split("/")[4]!;
    if (tail === "" && req.method === "PUT") { res.end(JSON.stringify({ v: 1, machine: { id, lastSeenAt: new Date().toISOString(), revision } })); return; }
    if (tail === "/spaces") { res.end(JSON.stringify({ v: 1, machineId: id, revision, bindingRevisions: {}, account: { idpUrl, issuer, sub: "owner" }, spaces: [], ...announce })); return; }
    others++; res.writeHead(404).end("{}");
  })();
});
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const issuer = `http://127.0.0.1:${(server.address() as { port: number }).port}`, idpUrl = `${issuer}/api/auth`;
const signedIn = (name: string) => { const home = join(root, name); mkdirSync(home, { mode: 0o700 }); saveIdpSession(home, idpUrl, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 }); return home; };
const until = async (test: () => boolean, ms: number) => { for (const end = performance.now() + ms; !test() && performance.now() < end;) await delay(20); return test(); };
const took = async (work: Promise<unknown>) => { const from = performance.now(); await work; return performance.now() - from; };
const said = async (work: Promise<unknown>): Promise<unknown> => { try { await work; return undefined; } catch (error) { return error; } };

try {
  // The two requests.
  const home = signedIn("requests"), to = { dir: home, idpUrl, machineId, signal: new AbortController().signal };
  check("where nobody looks there is nothing to send", await askAccountMachineWatch(to) === undefined);
  check("the question is a GET at this computer's own route, with the account's sign-in", asks[0]?.line === `GET ${route}/watch` && asks[0].auth === "Bearer fixture-session", asks[0]);
  watchReply = () => looks(1_000, 30_000);
  check("where somebody looks the server says how often and for how long", JSON.stringify(await askAccountMachineWatch(to)) === JSON.stringify({ intervalMs: 1_000, forMs: 30_000 }));
  const wrong = [{ intervalMs: 499, forMs: 30_000 }, { intervalMs: "1000", forMs: 30_000 }, { intervalMs: 1_000, forMs: 0 }, { intervalMs: 1_000, forMs: 300_001 }, { intervalMs: 1_000, until: "2030-01-01T00:00:00Z" }, null, [], "no JSON"];
  const refusedAnswers: unknown[] = [];
  for (const body of wrong) { watchReply = () => ({ status: 200, body: body === null ? "null" : body }); refusedAnswers.push(await said(askAccountMachineWatch(to))); }
  check("an answer that is too fast, too long or no answer at all is refused", refusedAnswers.length === 8 && refusedAnswers.every(error => error instanceof Error && !(error instanceof AccountMachineLiveRefused)), refusedAnswers.map(String));
  const statuses: unknown[] = [];
  for (const status of [302, 401, 404, 503]) { watchReply = () => ({ status, body: {}, headers: { location: `${issuer}/elsewhere` } }); const error = await said(askAccountMachineWatch(to)); statuses.push(error instanceof AccountMachineLiveRefused ? error.status : error); }
  check("every other status is a refusal with that status, and no redirect is followed", JSON.stringify(statuses) === "[302,401,404,503]" && others === 0, { statuses, others });
  watchReply = () => ({ status: 429, headers: { "retry-after": "7" } });
  check("a rate limit brings its wait", (await said(askAccountMachineWatch(to)) as AccountMachineLiveRefused).retryAfterMs === 7_000);
  const disks = [{ mount: "/", totalBytes: 100, freeBytes: 40 }];
  const vitals: ComputerVitals = { sampledAt: "2030-01-01T00:00:00.000Z", cpu: { logicalCount: 1, utilisationPercent: 5, intervalMs: 1_000 }, memory: { totalBytes: 10, availableBytes: 5 }, filesystems: disks, uptimeSeconds: 1 };
  const taken = await sendAccountMachineVitals({ ...to, vitals }), sent = samples.at(-1)!.body;
  vitalsReply = () => ({ status: 409 });
  const kept = await sendAccountMachineVitals({ ...to, vitals });
  vitalsReply = () => ({ status: 503 });
  const failed = await said(sendAccountMachineVitals({ ...to, vitals }));
  check("a sample goes out as it is; 409 means that nobody looks any more, and 503 is a refusal", taken && !kept && failed instanceof AccountMachineLiveRefused && failed.status === 503 && JSON.stringify(sent) === JSON.stringify(vitals), { taken, kept, failed: String(failed), sent });
  const before = asks.length;
  check("a computer id of another shape is refused before anything is sent", await said(askAccountMachineWatch({ ...to, machineId: "../../elsewhere" })) instanceof Error && asks.length === before);

  // One account's questions and samples.
  const lines: string[] = [];
  let disksNow: ComputerVitals | undefined = vitals;
  const watches = createAccountWatches(home, () => disksNow, line => lines.push(line));
  const account = (more = {}) => ({ state: { mode: "account", idpUrl, machineId }, watch: true, abort: new AbortController(), ...more });
  vitalsReply = () => ({ status: 204 }); watchReply = () => NOBODY; forget();
  watches.follow(account({ watch: undefined })); watches.follow(account({ watch: false })); watches.follow(account({ state: { mode: "account" } }));
  await delay(600);
  check("a server that doesn't say it has the question is never asked", asks.length === 0, asks.length);

  const quiet = account(); watches.follow(quiet); watches.follow(quiet);
  await until(() => asks.length === 2, 12_000); await delay(1_200); await watches.stop();
  const gaps = asks.slice(1).map((ask, i) => Math.round(ask.at - asks[i]!.at));
  check("a server that says at once that nobody looks is asked again after ten seconds, by one question at a time, and gets no sample", gaps.length === 1 && gaps[0]! >= 9_980 && gaps[0]! <= 11_000 && samples.length === 0, { gaps, samples: samples.length });

  forget(); watchReply = count => count === 1 ? { status: 204, after: 10_300 } : "hold";
  watches.follow(account()); await until(() => held === 1, 13_000);
  const next = asks.length === 2 ? Math.round(asks[1]!.at - asks[0]!.at) : undefined; await watches.stop();
  check("a server that held the question longer than that is asked again at once", next !== undefined && next >= 10_280 && next <= 10_800, next);

  forget(); watchReply = count => count === 1 ? looks(500, 2_600) : NOBODY;
  watches.follow(account()); await delay(4_200); await watches.stop();
  const spaces = samples.slice(1).map((sample, i) => Math.round(sample.at - samples[i]!.at)), last = samples.at(-1)?.body;
  check("somebody who looks gets a sample in every interval, for as long as the server said and no longer", samples.length >= 4 && samples.length <= 5 && spaces.every(gap => gap >= 350) && asks.length >= 2 && samples.at(-1)!.at - asks[0]!.at <= 2_800, { count: samples.length, spaces });
  check("each is measured fresh, over the interval just passed", new Set(samples.map(({ body }) => body.sampledAt)).size === samples.length && samples.every(({ body }) => body.cpu.intervalMs >= 480 && body.cpu.utilisationPercent >= 0 && body.memory.totalBytes > 10), last);
  check("the disks are the ones the last ordinary sample found", samples.every(({ body }) => JSON.stringify(body.filesystems) === JSON.stringify(disks)), last?.filesystems);
  check("a sample has the fields of the ordinary one and no others", last !== undefined && JSON.stringify(Object.keys(last).sort()) === JSON.stringify(Object.keys(vitals).sort()), Object.keys(last ?? {}));

  forget(); watchReply = count => count === 1 ? looks(500, 60_000) : "hold"; vitalsReply = count => ({ status: count === 2 ? 409 : 204 });
  watches.follow(account()); await until(() => samples.length === 2 && held === 1, 5_000); await delay(1_200);
  check("when the server says that nobody looks any more, no sample follows and the question is asked again", samples.length === 2 && asks.length === 2, { samples: samples.length, asks: asks.length });
  check("a stop ends a question the server holds, at once", await took(watches.stop()) < 300 && await until(() => held === 0, 1_000), held);
  const after = asks.length; await delay(1_300);
  check("and nothing is asked after it", asks.length === after);

  forget(); watchReply = count => count === 1 ? looks(500, 4_000) : "hold"; vitalsReply = () => ({ status: 204, after: 1_300 });
  watches.follow(account()); await until(() => held === 1, 9_000);
  check("a server that is slow to take a sample never has two at a time, and the ones in between are left out", mostOpen === 1 && samples.length >= 2 && samples.length <= 3, { mostOpen, count: samples.length });
  const out = account(); await watches.stop(); forget(); watchReply = () => "hold"; vitalsReply = () => ({ status: 204 });
  watches.follow(out); await until(() => held === 1, 3_000); out.abort.abort();
  check("a sign-out ends the held question", await until(() => held === 0, 500), held);
  const expired = account(); watches.follow(expired); await until(() => held === 1, 3_000); expired.state.mode = "sign-in-required"; watches.follow(expired);
  check("so does a sign-in the server no longer takes", await until(() => held === 0, 500), held);
  const older = account(); watches.follow(older); await until(() => held === 1, 3_000); older.watch = false; watches.follow(older);
  check("so does a server that no longer has the question", await until(() => held === 0, 500), held);
  check("none of these ends is a line in the log", lines.length === 0, lines);

  forget(); disksNow = undefined; watchReply = count => count === 1 ? looks(500, 20_000) : "hold";
  watches.follow(account()); await delay(1_300); const without = samples.length; disksNow = vitals;
  check("before the first ordinary sample nothing is sent, and after it the samples begin", await until(() => samples.length > 0, 2_000) && without === 0, without);
  check("a stop ends a sample that is being measured, at once", await took(watches.stop()) < 300);

  forget(); watchReply = () => ({ status: 503 });
  // The first wait is a random share of five seconds: here three of them.
  const random = Math.random; Math.random = () => 0.6;
  const busy = account(); watches.follow(busy); await until(() => lines.length === 1, 3_000);
  for (const end = performance.now() + 2_000; performance.now() < end; await delay(50)) watches.follow(busy);
  const asked = asks.length;
  const again = await until(() => { watches.follow(busy); return asks.length > 1; }, 6_000), firstWait = asks[1]!.at - asks[0]!.at;
  Math.random = random;
  await delay(200); watchReply = () => "hold";
  const back = await until(() => { watches.follow(busy); return held === 1; }, 12_000); watchReply = () => NOBODY;
  check("a refusal ends the questions for its wait, however many polls come meanwhile, and a later poll starts them again", asked === 1 && again && back && firstWait >= 2_950, { asked, again, back, firstWait });
  await watches.stop(); forget(); watchReply = () => NOBODY; watches.follow(busy); await until(() => lines.length === 2, 3_000); await watches.stop();
  check("the log says once that it is retrying and once that it is back, without an address or an id", JSON.stringify(lines) === JSON.stringify(["daemon: account computer live vitals are retrying (503)", "daemon: account computer live vitals are reachable"]), lines);
  forget(); watchReply = count => count === 1 ? { status: 429, headers: { "retry-after": "2" } } : NOBODY;
  const limited = account(); watches.follow(limited); await until(() => { watches.follow(limited); return asks.length > 1; }, 9_000);
  check("a rate limit is waited out", asks[1]!.at - asks[0]!.at >= 1_990, asks.map(ask => Math.round(ask.at)));
  await watches.stop();

  // The background service's own account computer.
  forget(); watchReply = () => "hold";
  const own = signedIn("computer"), reconciler = createAccountReconciler(own, createServiceConnections(own), createHostedManagers(own));
  const computer = createAccountComputer(own, "test", reconciler);
  try {
    await computer.start(); await delay(400);
    check("today's servers don't have the question, and no computer asks it there", asks.length === 0 && computer.status().hostSupport === "supported", { asks: asks.length, status: computer.status() });
    announce = { watch: true }; revision++;
    check("the answer with this computer's spaces says that the server has it, and the computer asks", await until(() => held === 1, 12_000), { held, status: computer.status() });
    check("the held question doesn't count as work under way", !computer.retainStopBusy());
    const pause = await took(computer.pause());
    check("a pause for an update ends it", pause < 2_500 && await until(() => held === 0, 500), { pause, held });
    const paused = asks.length; await delay(1_500);
    check("nothing is asked during the pause", asks.length === paused);
    computer.resume();
    check("after it the computer asks again", await until(() => held === 1, 12_000) && asks.length === paused + 1, { held, asks: asks.length, paused });
    const closing = await took(computer.close());
    check("the service's stop ends it too", closing < 2_500 && await until(() => held === 0, 500), { closing, held });
  } finally { await computer.close(); }
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
}
finish();
