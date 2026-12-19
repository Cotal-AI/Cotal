/**
 * The words a reader shows for a prompt (SPEC 13.22), on `PromptList` and `promptOutcomeLabel` with no
 * transport:
 *
 *  - every closed outcome has one label, each saying only what its state carries: an outcome with an
 *    accepted answer never reads as withdrawn, and no label names the terminal or claims the
 *    conversation ended;
 *  - losing the prompts (presence shows none, or a call answers `unavailable`) keeps each open or sent
 *    prompt with the can't-be-reached words, and a gap with the same runtime then restores the very
 *    prompt that was open;
 *  - only presence under another runtime proves the process stopped, and only then do the stopped
 *    words show; a prompt the process had closed is never kept;
 *  - the kept rows are bounded.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import type { PromptState, PromptSummary, PromptsOutput } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import { PROMPT_STOPPED_LABEL, PROMPT_UNREACHABLE_LABEL, PromptList, UNREACHABLE_PROMPTS_MAX, promptOutcomeLabel } from "../src/prompts.js";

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
    ["undelivered", closedAs({ kind: "undelivered", answer }), "Your answer was not handed to the agent."],
    ["local", closedAs({ kind: "local", seen: NONE }), "Answered outside Cotal."],
    ["local, late", closedAs({ kind: "local", seen: NONE, late: answer }), "Answered elsewhere first. Your answer was not used."],
    ["expired", closedAs({ kind: "expired" }), "Expired."],
    ["withdrawn", closedAs({ kind: "withdrawn", seen: NONE }), "Closed with no answer from Cotal."],
  ];
  for (const [name, state, want] of cases) check(`${name}: ${JSON.stringify(want)}`, promptOutcomeLabel(state) === want, promptOutcomeLabel(state));
  const labels = [...cases.map(([, s]) => promptOutcomeLabel(s) ?? ""), PROMPT_UNREACHABLE_LABEL, PROMPT_STOPPED_LABEL];
  check("no outcome with an accepted answer reads as withdrawn or closed with no answer",
    cases.filter(([, s]) => s.kind === "closed" && "answer" in (s.outcome as object)).every(([, s]) => !/withdrawn|no answer/i.test(promptOutcomeLabel(s)!)));
  check("no label names the terminal, a harness, or claims the conversation ended",
    labels.every((l) => !/terminal|claude|codex|ended with the conversation|moved back/i.test(l)), labels);
  check("undelivered does not claim the harness stopped waiting", !/stopped waiting/.test(promptOutcomeLabel(cases[4]![1])!));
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
  check("then presence under another runtime proves r1 stopped, and only now the stopped words show",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "stopped" && r.label === PROMPT_STOPPED_LABEL), l.unreachable());
}
{
  const l = new PromptList();
  take(l, "r1", 3);
  l.presence({ runtime: "r2", seq: 0 });
  check("presence moving straight to another runtime: kept with the stopped words",
    l.unreachable().length === 2 && l.unreachable().every((r) => r.why === "stopped" && r.label === PROMPT_STOPPED_LABEL), l.unreachable());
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
