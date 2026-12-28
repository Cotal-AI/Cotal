import { resolve } from "node:path";
import { resolveAuthProvider, type FlagSpec, type FlagValues, type KeptSignIns, type ParsedArgs } from "@cotal-ai/core";
import { CommandFailure, FULL_ACCESS_RESET_TEXT, FULL_ACCESS_TEXT, fullAccessChoice, fullAccessPath, homeCotalDir, jsonFlag, mcpBlockedBy, mcpConsentPath, mcpSetting, plainFlag, presentationOf, readFullAccess, resetMcpConsent, setFullAccess, setMcpConsent, setSkillsConsent, skillsBlockedBy, skillsConsentPath, writeResult, type FullAccessChoice, type Presentation } from "@cotal-ai/workspace";
import * as prompts from "../lib/prompts.js";
import { canPrompt } from "./meshes-wizard.js";

export const hostFlags = [jsonFlag, plainFlag] as const satisfies readonly FlagSpec[];

/** What this computer's user allows: `cotal host skills`, `cotal host mcp` and `cotal host full-access`. */
export async function host(args: ParsedArgs): Promise<void> {
  const presentation = presentationOf(args.values as FlagValues<typeof hostFlags>);
  const [topic, word, extra] = args.positionals;
  if (extra === undefined && topic === "mcp" && (word === undefined || word === "allow" || word === "deny" || word === "reset")) return mcp(presentation, word);
  if (extra === undefined && topic === "skills" && (word === undefined || word === "allow" || word === "deny")) return skills(presentation, word);
  if (extra === undefined && topic === "full-access" && (word === undefined || word === "allow" || word === "never" || word === "reset")) return fullAccess(presentation, word);
  throw new CommandFailure("refused", "USAGE_INVALID", topic === "full-access"
    ? "usage: cotal host full-access [allow | never | reset]" : topic === "mcp"
    ? "usage: cotal host mcp [allow | deny | reset]" : topic === "skills"
    ? "usage: cotal host skills [allow | deny]" : "usage: cotal host <skills | mcp | full-access> [choice]");
}

function skills(presentation: Presentation, word: "allow" | "deny" | undefined): void {
  if (word !== undefined) setSkillsConsent(word === "allow");
  const blockedBy = skillsBlockedBy(), path = blockedBy ?? skillsConsentPath();
  const changes = blockedBy === undefined ? "on" : "off";
  writeResult(presentation, { command: "host skills", target: { path }, result: { changes }, completeness: "complete", warnings: [] },
    () => ({ sections: [{ title: "Skills from Cloud", blocks: [{ kind: "lines", lines: [
      changes === "on" ? "On. Run `cotal host skills deny` to block adding and changing." : path === skillsConsentPath() ? "Off. This blocks adding and changing. Run `cotal host skills allow` to allow them."
        : `Off. ${path} blocks adding and changing. Run \`cotal host skills allow\` without COTAL_HOME to allow them.`,
      "Reading and switching skills off are still possible.",
    ] }] }] }));
}

/** The accounts signed in on this computer account, or undefined where the sign-in provider can't tell. */
function keptSignIns(): KeptSignIns | undefined {
  try { return resolveAuthProvider().keptSignIns?.(); } catch { return undefined; }
}

/**
 * `cotal host mcp [allow | deny | reset]`: whether MCP servers from Cloud run here. With no word it reads
 * the setting. With no choice saved they run in the user's own agents, on a computer they registered for
 * themselves, and `reset` goes back to that. `allow` in the result is the answer those agents get. The
 * Manager gives it to each agent at launch, and a `deny` also counts for agents that already run.
 */
function mcp(presentation: Presentation, word: "allow" | "deny" | "reset" | undefined): void {
  if (word === "reset") resetMcpConsent();
  else if (word !== undefined) setMcpConsent(word === "allow");
  const setting = mcpSetting(), blockedBy = mcpBlockedBy(), own = resolve(mcpConsentPath()), path = blockedBy[0]?.path ?? mcpConsentPath();
  const kept = keptSignIns(), severalAccounts = (kept?.accounts.length ?? 0) > 1, signInsRead = kept?.complete ?? false, unreadableSignIns = kept?.unreadable ?? [];
  // The home's own `allow` accepts them without knowing whose each sign-in is.
  const unclear = (kept?.unclear ?? true) && mcpSetting(homeCotalDir(), homeCotalDir()) !== "allow";
  // Each of these keeps them off without the others, so each one is said with its own way back.
  const reasons = [
    ...blockedBy.map((choice) => {
      const here = resolve(choice.path) === own, why = choice.unreadable ? `The saved choice in ${choice.path} can't be read.` : here ? "Your saved choice keeps them off." : `The choice saved in ${choice.path} keeps them off here too.`;
      return here ? `${why} Run \`cotal host mcp reset\` to accept them again for your own agents, where you registered this computer for yourself. \`allow\` instead of \`reset\` accepts them for every agent a Manager starts here.`
        : `${why} Run \`cotal host mcp reset\` without COTAL_HOME to take it back.`;
    }),
    ...(severalAccounts ? ["More than one account is signed in on this computer account. `cotal logout` signs one out."] : []),
    ...unreadableSignIns.map((file) => `The saved sign-ins in ${file} can't be read. Delete that file and sign in again with \`cotal login\`.`),
    ...(unclear ? ["Cotal can't tell who else is signed in on this computer account. `cotal host mcp allow` accepts them all the same, for every agent a Manager starts here."] : []),
  ];
  const allow = reasons.length === 0;
  const state = reasons.length === 1 ? `Off. ${reasons[0]}`
    : reasons.length ? "Off, and each of these keeps them off:"
    : setting === "allow" ? "Allowed for every agent a Manager starts here from now on. `cotal host mcp reset` goes back to your own agents only."
    : "Allowed for your own agents where you registered this computer for yourself. Other agents don't accept them until you run `cotal host mcp allow`.";
  writeResult(presentation, {
    command: "host mcp",
    target: { path },
    result: { allow, setting, blockedBy, severalAccounts, signInsRead, unreadableSignIns },
    completeness: "complete",
    warnings: [],
  }, () => ({ sections: [{ title: "MCP servers from Cloud", blocks: [{ kind: "lines", lines: [
    state,
    ...(reasons.length > 1 ? reasons : []),
    ...(allow ? [
      "A server runs as this computer account, with what the account can reach, like the agent's own tools.",
      "If another account has replaced yours here since you registered this computer, agents don't accept them until you sign in with yours again.",
      ...(word === "allow" || word === "reset" ? ["Agents that already run keep the answer they were started with until you restart them."] : ["Switch them off with `cotal host mcp deny`."]),
    ] : []),
    ...(word === "deny" ? ["Agents that already run refuse new ones from now on. Servers they already have stay until you remove them or restart the agent."] : []),
  ] }] }] }));
}

const STATES: Record<FullAccessChoice | "unreadable", string> = {
  undecided: "Not decided. Agents and workflow runs that Cotal started on this computer can start Claude Code with Full access. A start by you, by anyone else, or by an agent Cotal can't check is refused until you run `cotal host full-access allow`.",
  allowed: "Allowed. Everyone who may start agents on this computer can start Claude Code with Full access.",
  never: "Never. Every new start of Claude Code with Full access is refused, and one that is under way and not yet through its last check.",
  unreadable: "The saved choice can't be read, so nobody can start Claude Code with Full access. Choose again with `cotal host full-access allow`, `never` or `reset`.",
};

/**
 * `cotal host full-access [allow | never | reset]`: whether Claude Code may run here without its
 * terminal and without asking for anything. With no word it reads the choice. `allow` shows the whole
 * warning and takes a yes typed in a terminal, and so does a `reset` that lets agents start again. No
 * flag answers for the person. `never` only takes away, so it asks nothing and is written in any case. The
 * other two only replace the decision that this run read, so one that came later stays.
 */
async function fullAccess(presentation: Presentation, word: "allow" | "never" | "reset" | undefined): Promise<void> {
  const before = readFullAccess();
  const wanted = word === "allow" ? "allowed" : word === "reset" ? "undecided" : before.choice;
  let answered = true;
  if (word === "never") setFullAccess("never");
  else if (wanted !== before.choice && wanted !== "unreadable") {
    if (wanted === "allowed") answered = await yes("host full-access allow", presentation, FULL_ACCESS_TEXT, "Allow Full access for Claude Code on this computer?");
    else if (before.choice !== "allowed") answered = await yes("host full-access reset", presentation,
      [FULL_ACCESS_RESET_TEXT], "Let them?");
    if (answered && !setFullAccess(wanted, undefined, before))
      throw new CommandFailure("refused", "CONFLICT", "This computer's choice changed while the command ran, so the newer one stays.", { remedy: "read it with `cotal host full-access`, then run this command again" });
  }
  const choice = fullAccessChoice();
  writeResult(presentation, {
    command: "host full-access",
    target: { path: fullAccessPath() },
    result: { choice },
    completeness: "complete",
    warnings: [],
  }, () => ({ sections: [{ title: "Full access for Claude Code without a terminal", blocks: [{ kind: "lines", lines: [
    ...(answered ? [] : ["Nothing was changed."]),
    STATES[choice],
    "This is for your account on this computer. Claude Code in a terminal asks by itself.",
    ...(choice === "never" && word !== undefined ? ["Agents that already run keep going until you stop them."] : []),
  ] }] }] }));
}

/** Show a person the whole text and take their typed yes. */
async function yes(command: string, presentation: Presentation, text: readonly string[], message: string): Promise<boolean> {
  if (!canPrompt() || presentation === "json")
    throw new CommandFailure("refused", "USAGE_INVALID", `\`cotal ${command}\` asks a person, so it needs a terminal and has no flag that answers for them.`, { remedy: `run \`cotal ${command}\` in a terminal on this computer` });
  if (process.env.COTAL_LIFECYCLE_UID || process.env.COTAL_MANAGER_INSTANCE)
    throw new CommandFailure("refused", "USAGE_INVALID", "This is an agent's session, and an agent can't answer for you.", { remedy: `run \`cotal ${command}\` in a terminal of your own on this computer` });
  for (const paragraph of text) prompts.log.message(prompts.logLines(paragraph, process.stdout));
  return await prompts.confirm({ message, initialValue: false }) === true;
}
