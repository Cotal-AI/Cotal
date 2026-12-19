/**
 * The words a reader shows for a prompt (SPEC 13.22), on `PromptList` and `promptOutcomeLabel` with no
 * transport:
 *
 *  - every closed outcome has one label, and only `withdrawn` reads "closed without an answer";
 *  - an outcome that carries an accepted answer is never labelled as withdrawn, and no label says
 *    "moved back to the terminal" or "ended with the conversation";
 *  - when the process that served a list stops (presence shows no prompts, another runtime, or a call
 *    finds it gone), the prompts it held open or sent stay in `stopped()` with the uncertainty copy,
 *    and a prompt it had closed does not;
 *  - the same runtime listing again clears them, and the stopped rows are bounded.
 *
 * Run: pnpm --filter @cotal-ai/owner-session test
 */
import type { PromptState, PromptSummary, PromptsOutput } from "@cotal-ai/core/agent-contract";
import { createSuite } from "@cotal-ai/smoke-kit";
import { PROMPT_STOPPED_LABEL, PromptList, STOPPED_PROMPTS_MAX, promptOutcomeLabel } from "../src/prompts.js";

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
    ["answered", closedAs({ kind: "answered", answer }), "answered"],
    ["unconfirmed", closedAs({ kind: "unconfirmed", answer, seen: NONE }), "submitted; the harness did not confirm it applied"],
    ["undelivered", closedAs({ kind: "undelivered", answer }), "not delivered; the harness had stopped waiting"],
    ["local", closedAs({ kind: "local", seen: NONE }), "answered in the terminal"],
    ["local, late", closedAs({ kind: "local", seen: NONE, late: answer }), "answered in the terminal before this answer arrived"],
    ["expired", closedAs({ kind: "expired" }), "expired"],
    ["withdrawn", closedAs({ kind: "withdrawn", seen: NONE }), "closed without an answer"],
  ];
  for (const [name, state, want] of cases) check(`${name}: ${JSON.stringify(want)}`, promptOutcomeLabel(state) === want, promptOutcomeLabel(state));
  const labels = cases.map(([, s]) => promptOutcomeLabel(s) ?? "");
  check("only withdrawn reads \"closed without an answer\"", labels.filter((l) => l === "closed without an answer").length === 1);
  check("no outcome with an accepted answer reads as withdrawn or without an answer",
    cases.filter(([, s]) => s.kind === "closed" && "answer" in (s.outcome as object)).every(([, s]) => !/without an answer|withdrawn/.test(promptOutcomeLabel(s)!)));
  check("no label claims the conversation ended or the prompt moved back to the terminal",
    [...labels, PROMPT_STOPPED_LABEL].every((l) => !/ended with the conversation|moved back/.test(l)));
}

console.log("\nprompts of a process that stopped");
for (const how of ["presence shows no prompts", "presence shows another runtime", "a call finds it gone"] as const) {
  const l = new PromptList();
  l.presence({ runtime: "r1", seq: 3 });
  const open = summary(1, { kind: "open" });
  const sent = summary(2, { kind: "sent", answer, delivery: "unconfirmed" });
  const done = summary(3, closedAs({ kind: "answered", answer }));
  check(`${how}: the list is taken`, l.take(list("r1", 3, [open, sent], [done])));
  check(`${how}: before it stops, nothing is stopped`, l.stopped().length === 0);
  if (how === "presence shows no prompts") l.presence(undefined);
  else if (how === "presence shows another runtime") l.presence({ runtime: "r2", seq: 0 });
  else l.gone("r1", "unavailable");
  const rows = l.stopped();
  check(`${how}: the open and the sent prompt stay, with the uncertainty copy, and the closed one does not`,
    rows.length === 2 && rows.every((r) => r.label === PROMPT_STOPPED_LABEL && r.runtime === "r1")
      && rows[0]!.id === open.id && rows[0]!.state.kind === "open" && rows[1]!.id === sent.id && rows[1]!.state.kind === "sent", rows);
  check(`${how}: control, no stopped prompt shows as open`, l.open().length === 0, l.open());
  if (how === "presence shows no prompts") {
    l.presence({ runtime: "r1", seq: 4 });
    l.take(list("r1", 4, [], [summary(1, closedAs({ kind: "withdrawn", seen: NONE }))]));
    check("the same runtime lists again: its own list speaks for them and the stopped rows go", l.stopped().length === 0, l.stopped());
  }
}
{
  const l = new PromptList();
  for (let r = 0; r < 3; r++) {
    l.presence({ runtime: `r${r}`, seq: 1 });
    l.take(list(`r${r}`, 1, Array.from({ length: 20 }, (_, i) => summary(r * 20 + i, { kind: "open" }))));
  }
  l.presence(undefined);
  check(`the stopped rows are bounded at ${STOPPED_PROMPTS_MAX}, oldest dropped first`,
    l.stopped().length === STOPPED_PROMPTS_MAX && l.stopped().at(-1)!.id === id(59), l.stopped().length);
}

finish();
