import { existsSync, readFileSync, rmSync } from "node:fs";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { canonicalRoot, CommandFailure, daemonManagerRoot, homeCotalDir, localProcessPath, oneLine, shellPath } from "@cotal-ai/workspace";
import type { ManagerReply } from "@cotal-ai/workspace/control";
import { installedConnector } from "../lib/legacy-manager-report.js";
import { legacyStayLine } from "./update-legacy-cutover.js";
import { listedAgents, restartAsleepStep, restartStep, uncheckedAgentsLine, type RunningAgent, type StayingManager } from "./update-stay.js";

/** How often a busy agent is asked again. */
export const REST_POLL_MS = 3_000;
const CHECK_MS = 20_000;
const SLEEP_MS = 60_000;
const WAKE_MS = 60_000;
/** Waking starts an agent's program, so only a few start at the same time. */
const WAKES_AT_ONCE = 3;
/** How long a Manager that has just started may take to list the agents it holds asleep. */
const LISTED_MS = 30_000;

/** The record of an update, or of `cotal down --keep-agents`, whose agents are asleep, under a stack's `.cotal`. */
export const REST_RECORD = "update-rest.{space}.json";

/** An agent an update put to sleep. */
export interface RestingAgent {
  readonly name: string;
  readonly lifecycleUid: string;
  /** Agents sleep before the agent that started them and wake after it: the highest round wakes first. */
  readonly round: number;
  readonly askedAt: number;
  /** The start of the sleep, as the Manager answered. Missing when the update ended before the answer. */
  readonly asleepAt?: number;
}

/** What keeps an update waiting. `agent` is absent for a workflow run. `never`: neither time nor `--now` puts that
 *  agent to sleep. */
export interface Holder {
  readonly agent?: string;
  readonly reason: string;
  readonly since: number;
  readonly never?: true;
}

export interface RestRecord {
  readonly v: 1;
  /** `cotal down --keep-agents` put the agents to sleep, and the next `cotal up` wakes them. Missing for an update. */
  readonly by?: "stop";
  readonly space: string;
  readonly targetVersion: string;
  readonly agents: readonly RestingAgent[];
  readonly waitingFor: readonly Holder[];
}

/** The Manager whose agents rest while a new version of it starts. */
export interface RestHost {
  /** The agents rest for a stop of the whole stack. Missing for an update. */
  readonly by?: "stop";
  readonly space: string;
  readonly root: string;
  readonly targetVersion: string;
}

export interface RestDeps {
  readonly ask: (command: string, args: Record<string, unknown> | undefined, timeoutMs: number) => Promise<ManagerReply>;
  /** Whether the new version's connector can put an agent to sleep and reopen its conversation. */
  readonly reopens: (connector: string) => Promise<boolean>;
  /** A person is at the terminal and can end the wait. */
  readonly watched: boolean;
  /** The lifecycle of the agent the update itself runs in, if it runs in one. */
  readonly self?: string;
  /** Wait until the next question. True when the person ended the wait. */
  readonly pause: (ms: number) => Promise<boolean>;
  readonly out: (line: string) => void;
  /** Asked before each round of sleep. `blind`: the agents that cannot say whether sleep would end a command in the
   *  background. A reason ends the rest there. Given by the background service, which prints no `--now` line: an agent
   *  that a person puts to sleep while it waits is not its own. */
  readonly before?: (blind: readonly string[]) => Promise<string | undefined>;
}

/** Whether the installed connector of an agent can put it to sleep and reopen its conversation. */
export async function reopensAfterSleep(name: string): Promise<boolean> {
  const connector = await installedConnector(name);
  return connector?.supportsSleep === true && connector.supportsSessionReopen === true;
}

/** `asleep`: no agent runs on the Manager any more. `older`: the Manager cannot say whether an agent could
 *  sleep. `unread`: its list could not be read. `cannot`: agents that can never sleep.
 *  `busy`: agents or runs the update did not wait for any longer. `inside`: the update runs in one of the agents
 *  that would have to sleep. */
export type RestOutcome =
  | { readonly kind: "asleep" }
  | { readonly kind: "older" }
  | { readonly kind: "unread" }
  | { readonly kind: "inside"; readonly agent: string }
  | { readonly kind: "cannot"; readonly holders: readonly Holder[] }
  | { readonly kind: "busy"; readonly holders: readonly Holder[] };

const recordPath = (host: Pick<RestHost, "root" | "space">): string => localProcessPath(REST_RECORD, host);

/** The agents an update left asleep, or undefined when it left none. */
export function readRestRecord(host: Pick<RestHost, "root" | "space">): RestRecord | undefined {
  const path = recordPath(host);
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const record = JSON.parse(raw) as RestRecord;
    if (record.v === 1 && record.space === host.space && Array.isArray(record.waitingFor) && Array.isArray(record.agents) &&
      record.agents.every((agent) => typeof agent.name === "string" && typeof agent.lifecycleUid === "string" && Number.isInteger(agent.round) && Number.isInteger(agent.askedAt)))
      return record;
  } catch { /* It is named below. */ }
  throw new CommandFailure("refused", "SCHEMA_INVALID", `the record of the agents an update put to sleep could not be read: ${path}`, { remedy: "`cotal ps` lists the agents that are asleep, and `cotal wake <name>` wakes one. Remove the file when they are awake" });
}

/** What a person reads while the background service of this computer has the agents of a Manager it hosts asleep for a
 *  move. The record is the service's then, and it wakes them. */
export function serviceMovesLine({ space, root, targetVersion }: RestHost): string | undefined {
  if (canonicalRoot(root) !== canonicalRoot(daemonManagerRoot(space, homeCotalDir())) || !existsSync(recordPath({ space, root }))) return undefined;
  return `The background service is moving the agent host for ${space} to Cotal ${targetVersion} and has put its agents to sleep for that. It wakes them by itself. \`cotal daemon status\` shows how it goes.`;
}

function saveRestRecord(host: RestHost, record: RestRecord): void {
  if (record.agents.length === 0) rmSync(recordPath(host), { force: true });
  else writeSecretFileAtomic(recordPath(host), `${JSON.stringify(record, null, 2)}\n`);
}

export const named = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The command that puts a busy agent to sleep at once and keeps its conversation. */
export const nowLine = (space: string, agent: string): string => `    cotal sleep ${shellPath(agent)} --now --space ${shellPath(space)}`;

/** What holds the update, each with the command that ends it. `mark` begins the line of a reason. */
export function holderLines(space: string, holders: readonly Holder[], mark: (holder: Holder) => string = () => ""): string[] {
  return holders.flatMap((holder) => [`  ${mark(holder)}${holder.reason}`, ...(holder.agent === undefined || holder.never ? [] : [nowLine(space, holder.agent)])]);
}

/** The agents of a Manager's list with their lifecycles. */
const agentRows = (rows: unknown): { name: string; lifecycleUid: string; status: unknown }[] =>
  (Array.isArray(rows) ? rows as { name?: unknown; lifecycleUid?: unknown; status?: unknown }[] : [])
    .flatMap(({ name, lifecycleUid, status }) => typeof name === "string" && typeof lifecycleUid === "string" ? [{ name, lifecycleUid, status }] : []);

/** The agents of a record, with those it waited for that sleep by now: the printed `--now` line put them to sleep
 *  for the update, so the update wakes them as well. They sleep last and wake first. */
function restingWith(record: RestRecord, rows: unknown): RestingAgent[] {
  const round = Math.max(0, ...record.agents.map((agent) => agent.round)) + 1;
  const used = agentRows(rows).filter(({ name, status }) => status === "asleep" && !record.agents.some((agent) => agent.name === name))
    .flatMap(({ name, lifecycleUid }) => record.waitingFor.filter(({ agent }) => agent === name).slice(0, 1).map(({ since }) => ({ name, lifecycleUid, round, askedAt: since })));
  return [...record.agents, ...used];
}

type Answer =
  | { readonly kind: "free"; readonly lifecycleUid: string; readonly blind: boolean; readonly parent: boolean }
  | { readonly kind: "busy" | "never"; readonly reason: string }
  | { readonly kind: "older" };

/** Words of a Manager from before launch options were kept. It refuses an agent started with some, however often it is asked. */
const OPTIONS_NOT_KEPT = "imperative launch options have no non-secret durable source";

/** Ask, without changing anything, whether one agent could sleep now. */
async function askAgent({ name, connector }: RunningAgent, host: RestHost, deps: RestDeps): Promise<Answer> {
  if (!await deps.reopens(connector))
    return { kind: "never", reason: `${name} runs on a connector that Cotal ${host.targetVersion} cannot put to sleep and wake again` };
  const reply = await asked(deps, "sleep", { name, check: true }, CHECK_MS);
  if (reply.ok) {
    const { lifecycleUid, check } = (reply.data ?? {}) as { lifecycleUid?: unknown; check?: { background?: unknown; terminals?: unknown; children?: unknown; moreChildren?: unknown } };
    if (typeof lifecycleUid !== "string" || !check) return { kind: "busy", reason: `${name}: the agent host's answer could not be read` };
    if (check.moreChildren === true) return { kind: "never", reason: `${name} has running agents it started, and this sign-in cannot reach all of them` };
    if (typeof check.terminals === "number" && check.terminals > 0) return { kind: "busy", reason: `${name} has a terminal attached to it` };
    return { kind: "free", lifecycleUid, blind: check.background !== "none", parent: Array.isArray(check.children) && check.children.length > 0 };
  }
  // A Manager from before the question refuses the argument, and one from before sleep has no such command.
  if (reply.code === "bad-request" || (reply.code === "unimplemented" && reply.preSubmitRefusal) || unlisted(reply)) return { kind: "older" };
  if (reply.error?.includes(OPTIONS_NOT_KEPT))
    return { kind: "never", reason: `${name} was started with launch options that the running agent host does not keep, so it cannot come back with them after a sleep` };
  return { kind: reply.code === "unimplemented" || reply.code === "permission-denied" ? "never" : "busy", reason: refusal(name, reply) };
}

async function asked(deps: Pick<RestDeps, "ask">, command: string, args: Record<string, unknown> | undefined, timeoutMs: number): Promise<ManagerReply> {
  try { return await deps.ask(command, args, timeoutMs); }
  catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}

/** Whether the Manager does not list a command the request needs, so nothing was sent. A name it does not know is
 *  answered, or refused while the name is looked up. */
const unlisted = (reply: ManagerReply): boolean => reply.code === "not-found" && !reply.answered && !reply.preSubmitRefusal;

function refusal(name: string, reply: ManagerReply): string {
  const reason = oneLine(reply.error ?? "the agent host gave no reason");
  return reason.includes(name) ? reason : `${name}: ${reason}`;
}

/** Workflow runs in progress, or undefined where the Manager does not list them for this sign-in. A run whose next
 *  step asks a sleeping agent would fail. */
async function liveRuns(deps: RestDeps): Promise<string[] | undefined> {
  const reply = await asked(deps, "runPs", undefined, CHECK_MS);
  if (unlisted(reply)) return undefined;
  // The Manager's own answer where it hosts no workflow runs at all.
  if (reply.code === "unimplemented" && reply.answered) return [];
  if (reply.ok && Array.isArray(reply.data))
    return (reply.data as { runId?: unknown; state?: unknown }[]).filter((run) => run.state === "running").map((run) => `workflow run ${oneLine(String(run.runId))} is in progress`);
  return [`the workflow runs on the agent host could not be read: ${oneLine(reply.error ?? "no list")}`];
}

/** Whether a recorded agent still sleeps the sleep this update began. A Manager answers `sleep` on a sleeping agent
 *  with the start of that sleep. Undefined when it did not tell. */
async function stillOurs(agent: RestingAgent, deps: RestDeps): Promise<RestingAgent | "gone" | undefined> {
  const from = Date.now();
  const reply = await asked(deps, "sleep", { name: agent.name }, SLEEP_MS);
  if (!reply.ok) return reply.code === "not-found" && !unlisted(reply) ? "gone" : undefined;
  const { lifecycleUid, asleepAt } = (reply.data ?? {}) as { lifecycleUid?: unknown; asleepAt?: unknown };
  if (typeof asleepAt !== "number") return undefined;
  // Awake since the list was read, it fell asleep by this very request.
  const ours = asleepAt >= from || (agent.asleepAt === undefined ? asleepAt >= agent.askedAt : asleepAt === agent.asleepAt);
  return ours && lifecycleUid === agent.lifecycleUid ? { ...agent, asleepAt } : "gone";
}

/** Put every running agent of a Manager to sleep, the agents another one started before it.
 *
 *  All of them are asked before each round of sleep, so the first one sleeps only when all could. An agent that
 *  starts a turn after that is named and waited for. Each sleep is written down before it is asked for: an update
 *  that ends in between leaves a record, and the next `cotal update` or `cotal up` goes on from it. */
export async function restAgents(host: RestHost, deps: RestDeps): Promise<RestOutcome> {
  const begun = readRestRecord(host);
  const who = host.by === "stop" ? "This stop" : "The update";
  let record: RestRecord = { v: 1, ...(host.by ? { by: host.by } : {}), space: host.space, targetVersion: host.targetVersion, agents: begun?.agents ?? [], waitingFor: begun?.waitingFor ?? [] };
  const keep = (change: Partial<RestRecord>): void => { record = { ...record, ...change }; saveRestRecord(host, record); };
  /** A name in the record says that a printed line may put that agent to sleep for the update. */
  const recorded = (holders: readonly Holder[]): readonly Holder[] => deps.before ? holders.map(({ agent, ...holder }) => holder) : holders;
  let refused: Omit<Holder, "since">[] = [];
  /** The recorded sleeps this run began or has seen to be the update's own. */
  const known = new Set<RestingAgent>();
  let told = "";
  let blindTold = false;
  for (;;) {
    const listed = await asked(deps, "ps", undefined, CHECK_MS);
    const running = listed.ok ? listedAgents(listed.data)?.running : undefined;
    if (!running) return { kind: "unread" };
    // An agent of the record that runs again was woken, or its sleep never came about.
    const still = restingWith(record, listed.data).filter((agent) => !running.some(({ name }) => name === agent.name));
    const seen = await Promise.all(still.map(async (agent) => known.has(agent) ? agent : await stillOurs(agent, deps)));
    // One that a person put to sleep, before or since, stays asleep, so it leaves the record.
    const resting = seen.flatMap((agent, i) => agent === "gone" ? [] : [agent ?? still[i]!]);
    for (const agent of seen) if (typeof agent === "object") known.add(agent);
    if (resting.length !== record.agents.length || resting.some((agent) => !record.agents.includes(agent))) keep({ agents: resting });
    if (seen.includes(undefined)) return { kind: "unread" };
    if (running.length === 0) {
      keep({ waitingFor: [] });
      return { kind: "asleep" };
    }
    const answers = await Promise.all(running.map(async (agent) => ({ name: agent.name, ...await askAgent(agent, host, deps) })));
    const began = record.agents.length > 0;
    if (answers.some((answer) => answer.kind === "older")) return { kind: "older" };
    // The turn or the background command that runs this update would have to end first.
    const inside = agentRows(listed.data).find(({ name, lifecycleUid }) => lifecycleUid === deps.self && running.some((agent) => agent.name === name));
    if (inside) return { kind: "inside", agent: inside.name };
    const never = answers.flatMap((answer) => answer.kind === "never" ? [{ agent: answer.name, reason: answer.reason, since: Date.now(), never: true as const }] : []);
    if (never.length > 0) {
      // Waiting does not change it, so the update ends here also when others sleep already.
      if (began) keep({ waitingFor: recorded(never) });
      return { kind: "cannot", holders: never };
    }
    const busy = answers.flatMap((answer) => answer.kind === "busy" ? [{ agent: answer.name, reason: answer.reason }] : []);
    const free = answers.flatMap((answer) => answer.kind === "free" ? [answer] : []);
    const runs = await liveRuns(deps);
    const holds = [...busy, ...refused.filter(({ agent }) => free.some(({ name }) => name === agent)), ...(runs ?? []).map((reason) => ({ reason }))];
    refused = [];
    if (holds.length > 0) {
      const holders = holds.map(({ agent, reason }: Omit<Holder, "since">): Holder => ({ ...(agent === undefined ? {} : { agent }), reason, since: record.waitingFor.find((before) => (deps.before || before.agent === agent) && before.reason === reason)?.since ?? Date.now() }));
      if (!began && !deps.watched) return { kind: "busy", holders };
      record = { ...record, waitingFor: recorded(holders) };
      if (began) saveRestRecord(host, record);
      const now = JSON.stringify(holds);
      if (now !== told) for (const line of waitLines(host, record, deps.watched)) deps.out(line);
      told = now;
      if (await deps.pause(REST_POLL_MS)) return { kind: "busy", holders };
      continue;
    }
    told = "";
    const blind = free.filter((answer) => answer.blind).map(({ name }) => name);
    const kept = await deps.before?.(blind);
    if (kept !== undefined) return { kind: "busy", holders: [{ reason: kept, since: Date.now() }] };
    if (!blindTold) {
      if (blind.length > 0) deps.out(`${who} cannot see whether ${named(blind)} ${blind.length > 1 ? "run" : "runs"} a command in the background. Such a command ends when the agent goes to sleep.`);
      if (!runs) deps.out(`${who} cannot see whether a workflow run is in progress there. A step that asks a sleeping agent fails.`);
      blindTold = blind.length > 0 || !runs;
    }
    // Each agent another one started sleeps first. Agents that name only each other sleep together.
    const childless = free.filter((answer) => !answer.parent);
    const next = childless.length > 0 ? childless : free;
    const round = Math.max(0, ...record.agents.map((agent) => agent.round)) + 1, askedAt = Date.now();
    const others = (names: readonly string[]) => record.agents.filter((agent) => !names.includes(agent.name));
    keep({ waitingFor: [], agents: [...others(next.map(({ name }) => name)), ...next.map(({ name, lifecycleUid }) => ({ name, lifecycleUid, round, askedAt }))] });
    await Promise.all(next.map(async ({ name, lifecycleUid }) => {
      const reply = await asked(deps, "sleep", { name }, SLEEP_MS);
      const asleepAt = reply.ok ? (reply.data as { asleepAt?: unknown } | undefined)?.asleepAt : undefined;
      // An earlier sleep is a person's, who was faster than this request.
      if (typeof asleepAt === "number" && asleepAt < askedAt) keep({ agents: others([name]) });
      else if (typeof asleepAt === "number") {
        const agent = { name, lifecycleUid, round, askedAt, asleepAt };
        known.add(agent);
        keep({ agents: [...others([name]), agent] });
      }
      else {
        refused.push({ agent: name, reason: refusal(name, reply) });
        // A refused sleep did not happen, so a later one is a person's. Without a definite answer the agent may be
        // asleep: it keeps its place in the record, and the next list tells.
        if (reply.answered && reply.outcome === "not-executed") keep({ agents: others([name]) });
      }
    }));
  }
}

/** What a person reads while the update or the stop waits. */
function waitLines(host: RestHost, record: RestRecord, watched: boolean): string[] {
  const stop = host.by === "stop", space = host.space, asleep = record.agents.map((agent) => agent.name), waiting = record.waitingFor.flatMap(({ agent }) => agent === undefined ? [] : [agent]);
  return [
    stop ? `The stack of ${space} stops when its agents are asleep. This stop waits, because:`
      : `The agent host for ${space} moves to Cotal ${host.targetVersion} when its agents are asleep. The update waits, because:`,
    ...holderLines(space, record.waitingFor),
    ...(asleep.length > 0 ? [`  Asleep until then: ${named(asleep)}.`] : []),
    ...(waiting.length > 0 ? [`  A \`--now\` line above ends what that agent is doing and keeps its conversation. ${stop ? "The next `cotal up`" : "The update"} wakes it with the others.`] : []),
    ...(asleep.length > 0 ? waiting.map((name) => `  If ${name} waits for an answer from one of the sleeping agents, its turn can't end by itself; the line above ends it.`) : []),
    ...(watched ? [asleep.length > 0 ? `  Ctrl-C stops the wait. ${stop ? "`cotal down --keep-agents` goes on from here later, and `cotal up` wakes the sleeping agents." : "`cotal update` goes on from here later."}` : "  Ctrl-C stops the wait. Nothing has changed on the agent host yet."] : []),
  ];
}

/** What a person reads when the agents did not all go to sleep, so the Manager stays on its earlier version. */
export function restStayLines(manager: StayingManager, rest: Exclude<RestOutcome, { kind: "asleep" | "older" }>, record: RestRecord | undefined): string[] {
  const stay = legacyStayLine(manager.space, manager.oldVersion), left = restingLines(record, manager.root);
  if (rest.kind === "unread") return [uncheckedAgentsLine(manager), ...left];
  if (rest.kind === "inside") return [`${stay} ${rest.agent} runs this update, and it would have to go to sleep for it. Run \`cotal update\` in a terminal outside the agents of this agent host.`, ...left];
  if (left.length > 0) return [stay, ...left];
  const waiting = "Its agents keep working, but no new agent can start there until it restarts.", end = `This ends its agents: ${restartStep(manager, manager.stack)}`;
  if (rest.kind === "cannot") return [
    `${stay} The update moves it only when all its agents can go to sleep and wake again. ${waiting}`,
    ...rest.holders.map(({ reason }) => `  ${reason}`),
    `To finish the update, restart it. ${end}`,
  ];
  return [
    `${stay} The update moves it when its agents are asleep, and these are busy. ${waiting}`,
    ...holderLines(manager.space, rest.holders),
    "Run `cotal update` again when they are done. A `--now` line above ends what that agent is doing and keeps its conversation. It then sleeps until you run `cotal wake <name>`.",
    `To restart it instead, without keeping its agents: ${restartStep(manager, manager.stack)}`,
  ];
}

/** What a person reads about agents an update or a stop left asleep in the folder `root`, or nothing. `finish` is false where other
 *  lines say how the update can be finished. */
export function restingLines(record: RestRecord | undefined, root: string, finish = true): string[] {
  if (!record || record.agents.length === 0) return [];
  const names = record.agents.map((agent) => agent.name), since = new Date(Math.min(...record.agents.map((agent) => agent.askedAt))).toISOString();
  if (record.by === "stop") return [
    `\`cotal down --keep-agents\` put ${named(names)} to sleep on the agent host for ${record.space} at ${since}. Messages for ${names.length > 1 ? "them" : "it"} are kept.`,
    `Run \`cotal up\` in ${oneLine(root)} to wake ${names.length > 1 ? "them" : "it"}.`,
  ];
  const host = { space: record.space, root }, keep = restartAsleepStep(host);
  return [
    `An update to Cotal ${record.targetVersion} put ${named(names)} to sleep on the agent host for ${record.space} at ${since}. Messages for ${names.length > 1 ? "them" : "it"} are kept.`,
    ...holderLines(record.space, record.waitingFor, ({ since: from }) => `Waiting since ${new Date(from).toISOString()}: `),
    ...(record.waitingFor.some(({ never }) => never) ? [`The update can't go on while that agent runs. To restart the agent host, which ends ${keep ? "the agents that still run" : "its agents, the sleeping ones too"}: ${keep ?? restartStep(host)}`] : []),
    ...(finish ? [`Run \`cotal update\` to finish it. That wakes ${names.length > 1 ? "them" : "it"}.`] : []),
  ];
}

export interface WakeDeps extends Pick<RestDeps, "ask"> {
  readonly pause: (ms: number) => Promise<unknown>;
  /** The start of an agent's present sleep, as the space shows it. Given when this run did not put the agents to sleep
   *  itself: only the recorded sleep is ended. */
  readonly sleepStart?: (lifecycleUid: string) => Promise<number | undefined>;
  /** Whether the stack is to stop. No further agent wakes then, and the rest stay in the record. */
  readonly stopped?: () => boolean;
}

/** How the agents of a finished update came back. */
export interface WakeOutcome {
  readonly awake: readonly string[];
  readonly asleep: readonly { readonly name: string; readonly reason: string }[];
  /** Agents the Manager does not list any more. */
  readonly gone: readonly string[];
  /** Agents that stay in the record because a stop came before they were awake. */
  readonly kept?: readonly string[];
}

/** Wake the agents an update put to sleep, and no other. One that does not wake holds up none of the others and
 *  stays in the record. */
export async function wakeRested(host: RestHost, deps: WakeDeps): Promise<WakeOutcome> {
  let left = readRestRecord(host);
  const awake: string[] = [], gone: string[] = [], asleep: { name: string; reason: string }[] = [];
  if (!left) return { awake, asleep, gone };
  const outcome = (): WakeOutcome => {
    const kept = deps.stopped?.() ? left!.agents.flatMap(({ name }) => asleep.some((refused) => refused.name === name) ? [] : [name]) : [];
    return { awake, asleep, gone, ...(kept.length > 0 ? { kept } : {}) };
  };
  const drop = (agent: RestingAgent): void => { left = { ...left!, agents: left!.agents.filter((other) => other !== agent) }; saveRestRecord(host, left); };
  const rows = async (): Promise<Map<string, unknown> | undefined> => {
    const reply = await asked(deps, "ps", undefined, CHECK_MS);
    if (!reply.ok || !Array.isArray(reply.data)) return undefined;
    left = { ...left!, agents: restingWith(left!, reply.data) };
    return new Map((reply.data as { lifecycleUid?: unknown; status?: unknown }[]).map((row) => [String(row.lifecycleUid), row.status]));
  };
  let listed = await rows();
  for (const giveUpAt = Date.now() + LISTED_MS; (!listed || left.agents.some((agent) => !listed!.has(agent.lifecycleUid))) && Date.now() < giveUpAt && !deps.stopped?.(); listed = await rows()) await deps.pause(1_000);
  const agents = left.agents;
  if (deps.stopped?.()) return outcome();
  if (!listed) return { awake, gone, asleep: agents.map(({ name }) => ({ name, reason: `${name}: the agent host did not list its agents` })) };
  const wake = async (agent: RestingAgent): Promise<void> => {
    const { name, lifecycleUid } = agent, status = listed!.get(lifecycleUid);
    if (status === undefined) { gone.push(name); return drop(agent); }
    if (status !== "asleep" && status !== "waking") return drop(agent);
    if (deps.sleepStart) {
      const at = await deps.sleepStart(lifecycleUid);
      if (at === undefined) { asleep.push({ name, reason: `${name}: the space does not show since when it sleeps` }); return; }
      if (agent.asleepAt === undefined ? at < agent.askedAt : at !== agent.asleepAt) return drop(agent);
    }
    if (deps.stopped?.()) return;
    const reply = await asked(deps, "wake", { name }, WAKE_MS);
    if (reply.ok || (await rows())?.get(lifecycleUid) === "running") { awake.push(name); return drop(agent); }
    // A stop ends the host, and with it the answer to a wake that was already sent.
    if (!deps.stopped?.()) asleep.push({ name, reason: refusal(name, reply) });
  };
  for (const round of [...new Set(agents.map((agent) => agent.round))].sort((a, b) => b - a)) {
    const waiting = agents.filter((agent) => agent.round === round);
    while (waiting.length > 0 && !deps.stopped?.()) await Promise.all(waiting.splice(0, WAKES_AT_ONCE).map(wake));
  }
  return outcome();
}

/** What a person reads once the agents were woken. */
export function wokenLines(space: string, { awake, asleep, gone, kept = [] }: WakeOutcome, by?: RestRecord["by"]): string[] {
  return [
    ...(awake.length > 0 ? [`Awake again in the space ${space}, each in its conversation: ${named(awake)}.`] : []),
    ...(gone.length > 0 ? [`The agent host for ${space} no longer lists ${named(gone)}, which the ${by ?? "update"} had put to sleep.`] : []),
    ...(kept.length > 0 ? [`Not woken, because a stop was requested: ${named(kept)}. The next \`cotal up\` wakes ${kept.length > 1 ? "them" : "it"}.`] : []),
    ...asleep.flatMap(({ name, reason }) => [`Still asleep: ${reason}`, `    cotal wake ${shellPath(name)} --space ${shellPath(space)}`]),
  ];
}
