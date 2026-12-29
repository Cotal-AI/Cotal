/** A hosted run's channel wait on a user-auth mesh, over a stand-in for the issuing host (SPEC 14.8): its place, what it
 *  does without an answer, and what ends it. No broker.
 *  Run: pnpm exec tsx implementations/runtime/smoke/run-channel-wait.smoke.ts */
import { EpEnvelopeError, RUN_READ_WAIT_MS, RunReadRefused, type RunAdmissionView, type RunChannelRead, type RunChannelReads } from "@cotal-ai/core";
import { Cancelled, type JournalEntry } from "@cotal-ai/lang";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createRunChannelWaitHost } from "../src/run-channel-wait.js";
import type { RunScopeAuthority } from "../src/run-scope-authority.js";

const { check, finish } = createSuite();
// The wait's own timers do not hold a process open.
const alive = setInterval(() => undefined, 1_000);
const ID = "wait-1", CHANNEL = "build", BODY = "the words of the message";
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Answer = Awaited<ReturnType<RunChannelReads["read"]>>;

/** One channel, the host that reads it, and the wait's journal entry. */
function fixture(external: Record<string, unknown> = { waitChannel: CHANNEL }) {
  const log: { sequence: number; subject: string; data: string }[] = [];
  const asked: RunChannelRead[] = [];
  let last = 4;
  const entry = { run: "run-1", kind: "wait", state: "pending", requestId: ID, external: { ...external } };
  const state = {
    listed: true, revoked: undefined as string | undefined, cancelled: undefined as string | undefined, allow: [CHANNEL],
    /** Replaces the host's answer to the next reads, while it stands. */
    instead: undefined as ((read: RunChannelRead) => Promise<Answer>) | undefined,
  };
  const post = (body = BODY): number => {
    log.push({ sequence: ++last, subject: "s", data: Buffer.from(body).toString("base64") });
    return last;
  };
  const answer = async (read: RunChannelRead): Promise<Answer> => {
    if (read.after === undefined) return { authorized: true, messages: [], after: last };
    const until = performance.now() + (read.waitMs ?? 0);
    for (;;) {
      const messages = log.filter(({ sequence }) => sequence > read.after!).slice(0, read.limit ?? 16);
      if (messages.length > 0) return { authorized: true, messages, after: messages.at(-1)!.sequence };
      if (performance.now() >= until) return { authorized: true, messages: [], after: Math.max(read.after, last) };
      await pause(20);
    }
  };
  const reads: RunChannelReads = { listed: () => state.listed, read: async (read) => { asked.push(read); return (state.instead ?? answer)(read); } };
  const authority = { wait: async () => entry as unknown as JournalEntry, matchedMessage: async () => entry as unknown as JournalEntry } as unknown as RunScopeAuthority;
  const admission = async () => ({ admission: { runId: "run-1", delegation: { scope: ["run"], allowSubscribe: state.allow, allowPublish: [] } },
    ...(state.revoked !== undefined ? { revoked: { version: 1, runId: "run-1", reason: state.revoked, by: "operator", revokedAt: 1 } } : {}) }) as unknown as RunAdmissionView;
  const host = createRunChannelWaitHost(reads, authority, admission, () => state.cancelled);
  return { host, state, asked, log, post, entry, answer, text: async () => (await host.fetch(ID)).map(({ data }) => Buffer.from(data).toString()) };
}
const down = async (): Promise<Answer> => { throw new Error("connect ECONNREFUSED"); };
const refusal = async (what: () => Promise<unknown>): Promise<Error | undefined> => what().then(() => undefined, (error: unknown) => error as Error);

{
  const f = fixture();
  f.post("before the wait");
  await f.host.open(ID, CHANNEL);
  check("a wait that is open and has no answer yet has no place", f.host.place(ID) === undefined && f.host.readAt(ID) === undefined);
  const first = await f.text();
  check("the first request names no place and asks for no time", JSON.stringify(f.asked) === JSON.stringify([{ channel: CHANNEL }]) && first.length === 0, f.asked);
  check("its answer is the wait's place", f.host.place(ID) === 5 && typeof f.host.readAt(ID) === "number");
  f.post("one");
  const seen = await f.text();
  check("a message behind the place arrives, and one before it does not", JSON.stringify(seen) === '["one"]', seen.length);
  check("the second request names the place and asks the host to wait", f.asked[1]?.after === 5 && f.asked[1].waitMs === RUN_READ_WAIT_MS, f.asked[1]);
  check("the place to record stays where the wait began", f.host.place(ID) === 5);
  f.state.instead = async () => ({ authorized: true, messages: f.log, after: 6 });
  check("a message that comes a second time is dropped", (await f.text()).length === 0);
}
{
  const f = fixture();
  await f.host.open(ID, CHANNEL);
  await f.text();
  f.post("one");
  f.state.instead = down;
  const began = performance.now();
  const none = await f.text();
  check("no answer: nothing arrives and the wait stays", none.length === 0 && f.host.place(ID) === 4);
  f.state.instead = undefined;
  let after: string[] = [];
  while (after.length === 0 && performance.now() - began < 10_000) after = await f.text();
  check("the message arrives once the host answers again, after a pause", JSON.stringify(after) === '["one"]' && f.asked.at(-1)?.after === 4 && performance.now() - began >= 1_900, { arrived: after.length, asked: f.asked });
}
{
  const f = fixture();
  await f.host.open(ID, CHANNEL);
  await f.text();
  f.post();
  f.state.instead = async () => ({ authorized: false });
  const lost = await refusal(() => f.host.fetch(ID));
  check("a no ends the wait and names the run and the channel", lost instanceof EpEnvelopeError && lost.code === "permission-denied" && lost.message.includes("run-1") && lost.message.includes(`"${CHANNEL}"`), lost);
  check("nothing of the message stands in it", !String(lost?.message).includes(BODY) && !String(lost?.message).includes(Buffer.from(BODY).toString("base64")));
  f.state.instead = async () => { throw new RunReadRefused("failed-precondition", "the run is not running"); };
  const refused = await refusal(() => f.host.fetch(ID));
  check("another refusal of the read ends the wait under its code", refused instanceof EpEnvelopeError && refused.code === "failed-precondition", refused);
}
{
  const f = fixture();
  f.state.listed = false;
  const refused = await refusal(() => f.host.open(ID, CHANNEL));
  check("a new wait is refused at a host that does not list the request, and nothing is asked", refused instanceof EpEnvelopeError && refused.code === "unimplemented" && f.asked.length === 0, refused);
  const g = fixture({ waitChannel: CHANNEL, waitAfter: 4 });
  g.state.listed = false;
  g.post("one");
  await g.host.open(ID, CHANNEL);
  const taken = await g.text();
  check("a wait that was open before goes on behind its recorded place", JSON.stringify(taken) === '["one"]' && g.asked[0]?.after === 4, { arrived: taken.length, asked: g.asked });
}
{
  const f = fixture();
  f.state.allow = ["other"];
  const outside = await refusal(() => f.host.open(ID, CHANNEL));
  check("a channel outside the run's admission is refused before the host is asked", outside !== undefined && f.asked.length === 0, outside);
  const g = fixture();
  await g.host.open(ID, CHANNEL);
  await g.text();
  g.post();
  g.state.instead = async (read) => { g.state.revoked = "stop"; return g.answer(read); };
  const revoked = await refusal(() => g.host.fetch(ID));
  check("a run that is revoked while a read is open gets nothing of it", revoked instanceof Error && !revoked.message.includes(BODY), revoked?.name);
  g.state.cancelled = "no longer needed";
  check("a cancelled run says that it was cancelled", await refusal(() => g.host.fetch(ID)) instanceof Cancelled);
}
{
  const f = fixture({ waitChannel: CHANNEL, waitAfter: 4, chatSeq: 5 });
  f.post("the match"); f.post("the next one");
  const found = await f.host.messageAt(ID, 5);
  check("a recorded match is read again by its place", found !== undefined && Buffer.from(found).toString() === "the match" && JSON.stringify(f.asked) === JSON.stringify([{ channel: CHANNEL, after: 4, limit: 1 }]), f.asked);
  f.log.shift();
  const gone = await refusal(() => f.host.messageAt(ID, 5));
  check("a match that is gone fails the step, and the next message does not take its place", gone !== undefined && /no longer exists/.test(gone.message), gone);
  const g = fixture({ waitChannel: CHANNEL, waitAfter: 4, chatSeq: 5 });
  g.post("the match");
  g.state.instead = down;
  const later = await g.host.messageAt(ID, 5);
  g.state.instead = undefined;
  let again: Uint8Array | undefined;
  for (let i = 0; i < 4 && again === undefined; i++) again = await g.host.messageAt(ID, 5);
  check("a match that cannot be read now is asked for again", later === undefined && again !== undefined && Buffer.from(again).toString() === "the match");
}
{
  const WINDOW = 300;
  const f = fixture();
  await f.host.open(ID, CHANNEL);
  f.state.instead = down;
  await f.text();
  await pause(WINDOW);
  check("an idle window does not end while nobody could read the channel", !f.host.quiet(ID, WINDOW));
  f.state.instead = undefined;
  while (f.host.place(ID) === undefined) await f.text();
  check("it begins with the wait's place at the earliest", !f.host.quiet(ID, WINDOW));
  await pause(WINDOW);
  check("silence before the window's end proves nothing", !f.host.quiet(ID, WINDOW));
  await f.text();
  check("a read after its end that brought nothing ends the wait", f.host.quiet(ID, WINDOW) && f.asked.at(-1)?.waitMs === 0, f.asked.at(-1));
  const g = fixture();
  await g.host.open(ID, CHANNEL);
  await g.text();
  await pause(WINDOW);
  g.host.quiet(ID, WINDOW);
  g.post("still busy");
  check("a message that such a read brings keeps the wait open", (await g.text()).length === 1 && !g.host.quiet(ID, WINDOW));
}
{
  const f = fixture();
  await f.host.open(ID, CHANNEL);
  await f.text();
  const began = performance.now();
  const none = await f.text(), took = performance.now() - began;
  check("a look at an open read ends within two seconds, and the read stays open", none.length === 0 && took < 3_000 && f.asked.length === 2, { took });
  f.post("one");
  check("the next look brings what the same read found", JSON.stringify(await f.text()) === '["one"]' && f.asked.length === 2, f.asked.length);
  await f.host.close(ID);
  check("a wait that is over has no place", f.host.place(ID) === undefined);
}
{
  const f = fixture();
  await f.host.open(ID, CHANNEL);
  await f.text();
  f.post();
  f.state.instead = async (read) => ({ ...await f.answer(read), gap: true });
  const lost = await refusal(() => f.host.fetch(ID));
  check("an answer that cannot rule out missing messages ends the wait, and hands out nothing", lost instanceof EpEnvelopeError && lost.code === "failed-precondition" && /removed/.test(lost.message) && !lost.message.includes(BODY), lost?.name);
  const g = fixture({ waitChannel: CHANNEL, waitAfter: 4, chatSeq: 5 });
  g.post("the match");
  g.state.instead = async (read) => ({ ...await g.answer(read), gap: true });
  const found = await g.host.messageAt(ID, 5);
  check("a recorded match that is there is taken all the same", found !== undefined && Buffer.from(found).toString() === "the match");
}
{
  const f = fixture();
  await f.host.open(ID, CHANNEL);
  await f.text();
  for (let i = 0; i < 520; i++) f.post(`n${i}`);
  const places: (number | undefined)[] = [];
  for (let i = 0; i < 33; i++) { await f.text(); places.push(f.host.place(ID)); }
  // 32 answers of 16 bring 512 messages. The next request finds them all looked at.
  check("after many messages the step records a place that all of them lie before", places.slice(0, 32).every((place) => place === 4) && places[32] === 4 + 512, places);
  const g = fixture({ waitChannel: CHANNEL, waitAfter: 4 });
  g.post("one"); g.post("two");
  await g.host.open(ID, CHANNEL);
  await g.text();
  const kept = g.host.place(ID);
  g.post("three");
  await g.text();
  check("an attempt that took the wait up records its own place once it has moved on", kept === 4 && g.host.place(ID) === 6, { kept, place: g.host.place(ID) });
}
clearInterval(alive);
finish();
