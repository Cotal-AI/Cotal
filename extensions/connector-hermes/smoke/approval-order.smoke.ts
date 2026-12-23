/**
 * Keep each Hermes approval answer bound to its own prompt when two native questions wait in one
 * session, including answers that arrive out of opening order, a held answer, a duplicate and a
 * stale answer.
 *
 * Run: pnpm smoke:hermes-approval-order
 */
import {
  type AgentPrompt,
  type CotalEndpoint,
  type EpPrincipalServeContext,
  type PromptState,
  type PromptsOutput,
} from "@cotal-ai/core";
import { createPromptDesk, type ServedPromptDesk } from "../../connector-core/src/prompt-desk.js";
import { createHermesApprovals, type HermesApprovals } from "../src/approvals.js";

const SESSION = "agent:main:cotal:dm:operator";
const CASE_LIMIT_MS = 15_000;

interface Observation {
  opened: string[];
  answered: string[];
  applied: string[];
  callerResults: string[];
}

interface Expected {
  applied: string[];
  callerResults: string[];
}

interface World {
  desk: ServedPromptDesk;
  approvals: HermesApprovals;
  nativeWaiting: string[];
  applied: string[];
  closed: boolean;
}

function world(observation: Observation): World {
  let seq = 0;
  const ep = {
    nextPromptsSeq: () => ++seq,
    setPromptsPresence: async () => {},
    maxPayload: 1 << 20,
  } as unknown as CotalEndpoint;
  const desk = createPromptDesk(ep, () => {});
  const w = { desk, nativeWaiting: ["A", "B"], applied: observation.applied, closed: false } as unknown as World;
  w.approvals = createHermesApprovals({
    desk: () => desk,
    send: ({ choice }) => {
      const native = w.nativeWaiting.shift() ?? "none";
      w.applied.push(`${native}:${choice}`);
      queueMicrotask(() => {
        if (!w.closed) w.approvals.ended({ t: "approval_end", session: SESSION, outcome: choice });
      });
      return true;
    },
    warn: () => {},
  });
  return w;
}

function call(w: World, command: string, args: Record<string, unknown>, requestId: string): unknown {
  const def = w.desk.handlers().find((candidate) => candidate.command === command);
  if (!def) throw new Error(`setup: prompt desk does not serve ${command}`);
  return def.handler({
    endpoint: "agent",
    principal: {
      owner: "u_alice",
      actor: "hermes",
      uid: "a".repeat(26),
      runtimeId: "r".repeat(16),
    },
    caller: { owner: "u_alice", actor: "web", uid: "w".repeat(26) },
    authority: "owner",
    request: { v: 1, id: requestId, command, args },
    receivedAtMonotonicMs: performance.now(),
    replyFits: () => true,
    signal: new AbortController().signal,
  } as unknown as EpPrincipalServeContext);
}

function ask(w: World, id: "A" | "B"): void {
  w.approvals.request({
    t: "approval",
    id,
    session: SESSION,
    command: `command-${id}`,
    description: `question-${id}`,
    tool: "terminal",
    toolCallId: `call-${id}`,
    choices: ["once", "deny"],
    note: false,
    timeoutMs: 60_000,
  });
}

function promptIds(w: World): string[] {
  const listed = call(w, "prompts", {}, "list") as PromptsOutput;
  return listed.open.map((prompt) => prompt.id);
}

function readPrompt(w: World, id: string): AgentPrompt {
  return (call(w, "prompt", { id }, `read-${id}`) as { prompt: AgentPrompt }).prompt;
}

function stateName(state: PromptState): string {
  if (state.kind === "sent") return `sent-${state.delivery}`;
  if (state.kind === "closed") return `closed-${state.outcome.kind}`;
  return state.kind;
}

function refusalName(error: unknown): string {
  const got = error as { code?: unknown; outcome?: unknown };
  const code = typeof got?.code === "string" ? got.code : "error";
  const outcome = typeof got?.outcome === "string" ? got.outcome : "unknown";
  return `refused:${code}:${outcome}`;
}

async function answer(w: World, prompt: AgentPrompt, option: "once" | "deny", label: string): Promise<string> {
  try {
    const reply = await Promise.resolve(call(w, "prompt-answer", {
      id: prompt.id,
      digest: prompt.digest,
      option,
    }, `answer-${label}`)) as { state: PromptState };
    return `${label}:ok:${stateName(reply.state)}`;
  } catch (error) {
    return `${label}:${refusalName(error)}`;
  }
}

function setup(observation: Observation): { w: World; a: AgentPrompt; b: AgentPrompt } {
  const w = world(observation);
  ask(w, "A");
  ask(w, "B");
  const ids = promptIds(w);
  if (ids.length !== 2 || !ids[0] || !ids[1]) {
    w.closed = true;
    w.desk.close();
    throw new Error("setup: two prompts did not open");
  }
  observation.opened.push("A", "B");
  return { w, a: readPrompt(w, ids[0]), b: readPrompt(w, ids[1]) };
}

const cases: Array<[string, Expected, (observation: Observation) => Promise<void>]> = [
  ["C0", { applied: ["A:once", "B:deny"], callerResults: ["A:ok:closed-answered", "B:ok:closed-answered"] }, async (observation) => {
    const { w, a, b } = setup(observation);
    try {
      observation.answered.push("A:once");
      observation.callerResults.push(await answer(w, a, "once", "A"));
      observation.answered.push("B:deny");
      observation.callerResults.push(await answer(w, b, "deny", "B"));
    } finally {
      w.closed = true;
      w.desk.close();
    }
  }],
  ["C1", { applied: ["A:once", "B:deny"], callerResults: ["B:ok:closed-answered", "A:ok:closed-answered"] }, async (observation) => {
    const { w, a, b } = setup(observation);
    try {
      observation.answered.push("B:deny", "A:once");
      const bResult = answer(w, b, "deny", "B");
      const aResult = answer(w, a, "once", "A");
      observation.callerResults.push(...await Promise.all([bResult, aResult]));
    } finally {
      w.closed = true;
      w.desk.close();
    }
  }],
  ["C2", { applied: [], callerResults: ["B:ok:sent-unconfirmed"] }, async (observation) => {
    const { w, b } = setup(observation);
    try {
      observation.answered.push("B:deny");
      observation.callerResults.push(await answer(w, b, "deny", "B"));
    } finally {
      w.closed = true;
      w.desk.close();
    }
  }],
  ["C3", { applied: ["A:once"], callerResults: ["A#1:ok:closed-answered", "A#2:ok:closed-answered"] }, async (observation) => {
    const { w, a } = setup(observation);
    try {
      observation.answered.push("A#1:once");
      observation.callerResults.push(await answer(w, a, "once", "A#1"));
      observation.answered.push("A#2:once");
      observation.callerResults.push(await answer(w, a, "once", "A#2"));
    } finally {
      w.closed = true;
      w.desk.close();
    }
  }],
  ["C4", { applied: ["A:once"], callerResults: ["A#1:ok:closed-answered", "A#2:refused:conflict:not-executed"] }, async (observation) => {
    const { w, a } = setup(observation);
    try {
      observation.answered.push("A#1:once");
      observation.callerResults.push(await answer(w, a, "once", "A#1"));
      observation.answered.push("A#2:deny");
      observation.callerResults.push(await answer(w, a, "deny", "A#2"));
    } finally {
      w.closed = true;
      w.desk.close();
    }
  }],
];

const emptyObservation = (): Observation => ({ opened: [], answered: [], applied: [], callerResults: [] });
const same = (left: string[], right: string[]): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);
const values = (items: string[]): string => `[${items.join(",")}]`;
const line = (name: string, observation: Observation, suffix: string, elapsedMs: number): string =>
  `OBS ${name} opened=${values(observation.opened)} answered=${values(observation.answered)} ` +
  `applied=${values(observation.applied)} caller_results=${values(observation.callerResults)}` +
  `${suffix} elapsed_ms=${Math.round(elapsedMs)}`;

let failures = 0;
for (const [name, expected, observe] of cases) {
  const observation = emptyObservation();
  const started = performance.now();
  let timeout: NodeJS.Timeout | undefined;
  try {
    const result = await Promise.race([
      observe(observation).then(() => "observed" as const),
      new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), CASE_LIMIT_MS);
      }),
    ]);
    if (result === "timeout") {
      failures++;
      console.log(line(name, observation, " result=timeout", performance.now() - started));
      continue;
    }
    if (!same(observation.applied, expected.applied) || !same(observation.callerResults, expected.callerResults)) {
      failures++;
      console.log(line(name, observation, " result=unexpected", performance.now() - started));
      continue;
    }
    console.log(line(name, observation, "", performance.now() - started));
  } catch {
    failures++;
    console.log(line(name, observation, " result=setup-failed", performance.now() - started));
  } finally {
    clearTimeout(timeout);
  }
}

console.log(`COTAL_SMOKE_SENTINEL cells=${cases.length} passed=${cases.length - failures} failed=${failures}`);
process.exitCode = failures === 0 ? 0 : 1;
