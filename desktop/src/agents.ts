/** Pure view model for the daemon's local, public agent observations. */
export interface LocalAgent { name: string; lifecycleUid?: string; application: string; model?: string; space: string; cwd: string; startedAt: string; state: "running" | "exited"; /** The agent runs without a terminal. */ terminal?: false; terminalReason?: "claude-first-run" }
/** `starting` names the unreadable spaces whose agent host is not running yet, so there is nothing to read. */
export interface AgentInventory { agents: LocalAgent[]; unreadable: string[]; starting: string[]; tooLong?: string[]; available: boolean }
export function agentInventory(status: Record<string, unknown>): AgentInventory {
  if (!Array.isArray(status.agents)) return { agents: [], unreadable: [], starting: [], available: false };
  const agents: LocalAgent[] = [], unreadable: string[] = [], starting: string[] = [], tooLong: string[] = [];
  for (const raw of status.agents) {
    if (!raw || typeof raw !== "object" || typeof raw.space !== "string") throw new Error("Unsupported agent inventory.");
    if (raw.state === "unreadable") {
      unreadable.push(raw.space);
      if (raw.starting === true) starting.push(raw.space);
      else if (raw.reason === "list-too-long") tooLong.push(raw.space);
      continue;
    }
    if (raw.state !== "read" || !Array.isArray(raw.agents)) throw new Error("Unsupported agent inventory.");
    for (const a of raw.agents) {
      if (!a || ["name", "application", "cwd", "startedAt"].some(key => typeof a[key] !== "string") || !Number.isFinite(Date.parse(a.startedAt)) || !["running", "exited"].includes(a.state) || ![undefined, false].includes(a.terminal)) throw new Error("Unsupported agent inventory.");
      agents.push({ name: a.name, ...(typeof a.lifecycleUid === "string" ? { lifecycleUid: a.lifecycleUid } : {}), application: applicationName(a.application), ...(typeof a.model === "string" ? { model: a.model } : {}), space: raw.space, cwd: a.cwd, startedAt: a.startedAt, state: a.state, ...(a.terminal === false ? { terminal: false as const } : {}),
        ...(a.terminal === false && a.terminalReason === "claude-first-run" ? { terminalReason: "claude-first-run" as const } : {}) });
    }
  }
  agents.sort((a, b) => a.space.localeCompare(b.space) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { agents, unreadable, starting, ...(tooLong.length ? { tooLong } : {}), available: true };
}
/** The name a running-agent row shows. A missing or whitespace-only name is not one. This inventory
 *  has no separate id, so the row says it is unnamed rather than inventing one. */
export function shownAgentName(name: string): string {
  return name.trim() ? name : "(unnamed)";
}
export function runningAgentNamesInSpaces(status: Record<string, unknown>): string[] | undefined {
  try {
    const inventory = agentInventory(status);
    if (!inventory.available || inventory.unreadable.length) return undefined;
    return inventory.agents.filter(a => a.state === "running").map(a => `${shownAgentName(a.name)} (${a.application})`);
  } catch { return undefined; }
}
export function applicationName(value: string): string {
  const names: Record<string, string> = { "claude-code": "Claude Code", claude: "Claude Code", codex: "Codex", jcode: "Jcode", opencode: "OpenCode", pi: "pi", hermes: "Hermes" };
  // An extension names its own agent, so a name such as "constructor" must not find what every object has.
  return Object.hasOwn(names, value) ? names[value]! : value;
}
/** Splits a folder so the last segment, which tells two agents apart, stays whole while the rest is cut first. */
export function splitPath(path: string): [string, string] {
  const match = /^(.*)([\\/][^\\/]+[\\/]*)$/s.exec(path);
  return match ? [match[1]!, match[2]!] : ["", path];
}
export function runningFor(startedAt: string, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000);
  if (minutes < 1) return "Just started";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
