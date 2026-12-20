/**
 * The words a reader shows for a prompt (SPEC 13.22), on `PromptList` and `promptOutcomeLabel` with no
 * transport:
 *
 *  - every closed outcome has one label, each saying only what its state carries: an outcome with an
 *    accepted answer never reads as withdrawn; no label names the terminal, orders two answers, names
 *    a destination past Cotal, says "your", or claims the conversation ended;
 *  - losing the prompts (presence shows none, or a call answers `unavailable`) keeps each open or sent
 *    prompt with the can't-be-reached words, and a gap with the same runtime then restores the very
 *    prompt that was open;
 *  - a kept prompt follows every later state seen for it: an answer accepted during the gap shows on
 *    the row, a delayed older list never brings it back to open, and a newer list does update it;
 *  - presence under another runtime, also one that serves no prompts yet, shows the restarted words;
 *    a prompt the process had closed is never kept;
 *  - the kept rows are bounded.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import type { PromptState, PromptSummary, PromptsOutput } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import { PROMPT_RESTARTED_LABEL, PROMPT_UNREACHABLE_LABEL, PromptList, UNREACHABLE_PROMPTS_MAX, promptOutcomeLabel } from "../src/prompts.js";

const { check, finish } = createSuite();
const at = "2026-12-19T00:00:00.000Z";
const answer = { by: { id: "u_alice.web", uid: "w".repeat(26), authority: "owner" as const }, option: "allow", effect: "proceed" as const, at };
const NONE = { tie: "none" as const };
const id = (n: number) => String.fromCharCode(97 + (n % 26)).repeat(25) + String.fromCharCode(97 + Math.floor(n / 26));
const summary = (n: number, state: PromptState): PromptSummary =>
  ({ id: id(n), digest: `sha256:${"0".repeat(64)}`, openedAt: at, expiresAt: at, state, kind: "permission", title: `Allow ${n}?`, contentBytes: 10 });
const list = (runtime: string, seq: number, open: PromptSummary[], closed: PromptSummary[] = []): PromptsOutput =>
  ({ runtime: { id: runtime, startedAt: 1 }, seq, open, closed });
const closedAs = (outcome: unknown): PromptState => ({ kind: "closed", at, outcome } as PromptState);

console.log("\nthe outcome labels");
{
  const cases: [string, PromptState, string | undefined][] = [
    ["open", { kind: "open" }, undefined],
    ["sent", { kind: "sent", answer, delivery: "delivered" }, undefined],
    ["answered", closedAs({ kind: "answered", answer }), "Answered."],
    ["unconfirmed", closedAs({ kind: "unconfirmed", answer, seen: NONE }), "Submitted. The agent did not confirm it applied."],
    ["undelivered", closedAs({ kind: "undelivered", answer }), "Cotal accepted the answer but could not pass it on."],
    ["local", closedAs({ kind: "local", seen: NONE }), "Answered outside Cotal."],
    ["local, late", closedAs({ kind: "local", seen: NONE, late: answer }), "Answered outside Cotal. The answer sent from Cotal was not used."],
    ["expired", closedAs({ kind: "expired" }), "Expired."],
    ["withdrawn", closedAs({ kind: "withdrawn", seen: NONE }), "Closed with no answer from Cotal."],
  ];
  for (const [name, state, want] of cases) check(`${name}: ${JSON.stringify(want)}`, promptOutcomeLabel(state) === want, promptOutcomeLabel(state));
  const labels = [...cases.map(([, s]) => promptOutcomeLabel(s) ?? ""), PROMPT_UNREACHABLE_LABEL, PROMPT_RESTARTED_LABEL];
  check("no outcome with an accepted answer reads as withdrawn or closed with no answer",
    cases.filter(([, s]) => s.kind === "closed" && "answer" in (s.outcome as object)).every(([, s]) => !/withdrawn|no answer/i.test(promptOutcomeLabel(s)!)));
  check("no label names the terminal, a harness, or claims the conversation ended",
    labels.every((l) => !/terminal|claude|codex|ended with the conversation|moved back/i.test(l)), labels);
  // What each state carries, checked as meaning, not only as words.
  check("no label orders two answers (first, before, after, late, earlier)", labels.every((l) => !/\b(first|before|after|late|earlier|then)\b/i.test(l)), labels);
  check("no label assumes the viewer answered", labels.every((l) => !/\byour\b|\byou\b/i.test(l)), labels);
  check("undelivered says Cotal took the answer and did not pass it on: it names neither the agent nor the harness as the one that refused or stopped waiting",
    /accepted/.test(promptOutcomeLabel(cases[4]![1])!) && !/agent|harness|stopped waiting/i.test(promptOutcomeLabel(cases[4]![1])!));
  check("local with late says the answer from Cotal was not used, and still says it was answered outside Cotal",
    /not used/.test(promptOutcomeLabel(cases[6]![1])!) && promptOutcomeLabel(cases[6]![1])!.startsWith(promptOutcomeLabel(cases[5]![1])!));
  check("only states with an accepted answer mention an answer from Cotal; withdrawn says Cotal gave none",
    /no answer from Cotal/.test(promptOutcomeLabel(cases[8]![1])!) && !/answer from Cotal|sent from Cotal/.test(promptOutcomeLabel(cases[5]![1])!));
}

console.log("\nprompts the reader loses");
const take = (l: PromptList, runtime: string, seq: number) => {
  const open = summary(1, { kind: "open" });
  const sent = summary(2, { kind: "sent", answer, delivery: "unconfirmed" });
  const done = summary(3, closedAs({ kind: "answered", answer }));
  l.presence({ runtime, seq });
  check(`${runtime}@${seq}: the list is taken`, l.take(list(runtime, seq, [open, sent], [done])));
  return { open, sent, done };
};
for (const how of ["presence shows no prompts", "a call answers unavailable"] as const) {
  const l = new PromptList();
  const { open, sent } = take(l, "r1", 3);
  check(`${how}: before, nothing is kept`, l.unreachable().length === 0);
  if (how === "presence shows no prompts") l.presence(undefined);
  else l.gone("r1", "unavailable");
  const rows = l.unreachable();
  check(`${how}: the open and the sent prompt are kept with the can't-be-reached words, and the closed one is not`,
    rows.length === 2 && rows.every((r) => r.why === "unreachable" && r.label === PROMPT_UNREACHABLE_LABEL && r.runtime === "r1")
      && rows[0]!.id === open.id && rows[1]!.id === sent.id && rows[1]!.state.kind === "sent", rows);
  check(`${how}: control, none of them shows as open`, l.open().length === 0, l.open());
  // The same process comes back at the same runtime and counter, and lists its prompts again.
  l.presence({ runtime: "r1", seq: 3 });
  check(`${how}: presence with the same runtime proves nothing stopped, so the words stay can't-be-reached`,
    l.unreachable().every((r) => r.why === "unreachable"), l.unreachable());
  l.take(list("r1", 3, [open, sent]));
  check(`${how}: the same runtime lists again, the very prompt that was open shows open, and nothing is kept`,
    l.unreachable().length === 0 && l.open().some((p) => p.id === open.id && p.state.kind === "open"), { kept: l.unreachable(), open: l.open() });
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence(undefined);
  check("a gap first: can't be reached", l.unreachable().every((r) => r.why === "unreachable") && l.unreachable().length === 2);
  l.presence({ runtime: "r2", seq: 0 });
  check("then presence under another runtime: the restarted words show",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "restarted" && r.label === PROMPT_RESTARTED_LABEL), l.unreachable());
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence({ runtime: "r2", seq: 0 });
  check("presence moving straight to another runtime: kept with the restarted words",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "restarted" && r.label === PROMPT_RESTARTED_LABEL), l.unreachable());
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence(undefined, "r1");
  check("control: presence with no prompts field and the same runtime stays can't-be-reached", l.unreachable().every((r) => r.why === "unreachable"), l.unreachable());
  l.presence(undefined, "r2");
  check("presence that shows another runtime and no prompts field yet already shows the restarted words",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "restarted"), l.unreachable());
}

console.log("\na kept prompt follows every later state");
{
  const l = new PromptList();
  const { open } = take(l, "r1", 3);
  l.presence(undefined);
  const sentState: PromptState = { kind: "sent", answer, delivery: "delivered" };
  const closedState = closedAs({ kind: "answered", answer });
  // An answer that was already out lands in the gap: first `sent`, then `closed`.
  const r1 = l.observe(open.id, sentState, "r1");
  const row1 = l.unreachable().find((r) => r.id === open.id);
  check("an answer accepted during a gap: the row shows sent, and the call gets sent back", row1?.state.kind === "sent" && r1?.kind === "sent", { row1, r1 });
  l.observe(open.id, closedState, "r1");
  check("... then closed", l.unreachable().find((r) => r.id === open.id)?.state.kind === "closed", l.unreachable());
  l.observe(open.id, { kind: "open" }, "r1");
  check("... and a later snapshot of open does not take it back", l.unreachable().find((r) => r.id === open.id)?.state.kind === "closed");
  // The same runtime comes back and lists at the old counter, with the prompt still open in that list.
  l.presence({ runtime: "r1", seq: 3 });
  const takenOld = l.take(list("r1", 3, [open]));
  check("a delayed list at the old counter is taken but does not restore open: the prompt stays closed and is not listed as open",
    takenOld && l.open().every((p) => p.id !== open.id) && l.unreachable().length === 0, { open: l.open(), kept: l.unreachable() });
  check("... and its kept state is closed", l.observe(open.id, { kind: "open" }, "r1")?.kind === "closed");
}
{
  const l = new PromptList();
  const { open } = take(l, "r1", 3);
  l.presence(undefined);
  l.observe(open.id, { kind: "sent", answer, delivery: "unconfirmed" }, "r1");
  l.presence({ runtime: "r1", seq: 5 });
  l.take(list("r1", 5, [], [summary(1, closedAs({ kind: "unconfirmed", answer, seen: NONE }))]));
  check("a list that is truly newer updates the prompt: sent moves on to closed",
    l.observe(open.id, { kind: "open" }, "r1")?.kind === "closed" && l.open().every((p) => p.id !== open.id), l.open());
}
{
  const l = new PromptList();
  const { open } = take(l, "r1", 3);
  l.presence(undefined);
  l.observe(open.id, { kind: "open" }, "r1");
  l.presence({ runtime: "r1", seq: 3 });
  l.take(list("r1", 3, [open]));
  check("control: with no answer in the gap, the same list restores the prompt as open", l.open().some((p) => p.id === open.id && p.state.kind === "open"), l.open());
}
{
  const l = new PromptList();
  for (let r = 0; r < 3; r++) {
    l.presence({ runtime: `r${r}`, seq: 1 });
    l.take(list(`r${r}`, 1, Array.from({ length: 20 }, (_, i) => summary(r * 20 + i, { kind: "open" }))));
  }
  l.presence(undefined);
  check(`the kept rows are bounded at ${UNREACHABLE_PROMPTS_MAX}, oldest dropped first`,
    l.unreachable().length === UNREACHABLE_PROMPTS_MAX && l.unreachable().at(-1)!.id === id(59), l.unreachable().length);
}

finish();
