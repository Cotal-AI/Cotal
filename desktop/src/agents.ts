import type { ComputerAccount } from "./model";
import { revealInScroller } from "./reveal";
import { updateScrollThumb } from "./scrollbars";

/** Pure view model for the daemon's local, public agent observations. */
export interface LocalAgent { name: string; lifecycleUid?: string; application: string; model?: string; space: string; cwd: string; startedAt: string; state: "running" | "exited"; /** The agent runs without a terminal. */ terminal?: false }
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
      agents.push({ name: a.name, ...(typeof a.lifecycleUid === "string" ? { lifecycleUid: a.lifecycleUid } : {}), application: applicationName(a.application), ...(typeof a.model === "string" ? { model: a.model } : {}), space: raw.space, cwd: a.cwd, startedAt: a.startedAt, state: a.state, ...(a.terminal === false ? { terminal: false as const } : {}) });
    }
  }
  agents.sort((a, b) => a.space.localeCompare(b.space) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { agents, unreadable, starting, ...(tooLong.length ? { tooLong } : {}), available: true };
}
export type AgentAction = "agent-stop" | "agent-terminal";
export type PendingAgentAction = { op: AgentAction; space: string; name: string; end: () => void } | null;
type Controls = { pending: ReadonlyMap<string, PendingAgentAction>; act: (key: string, agent: LocalAgent, op: AgentAction) => void };

function span(parent: Element, className: string): HTMLElement {
  const node = document.createElement("span");
  node.className = className;
  parent.append(node);
  return node;
}

function createRow(key: string, agent: LocalAgent, controls?: Controls): HTMLLIElement {
  const row = document.createElement("li");
  row.className = "agent-row";
  row.dataset.key = key;
  const name = span(row, "agent-name"), shown = shownAgentName(agent.name);
  name.textContent = shortFolder(shown, 28);
  name.title = shown;
  name.setAttribute("aria-label", shown);
  span(row, "agent-meta application-chip");
  const folder = span(row, "agent-folder"), path = span(folder, "agent-path");
  span(path, "agent-path-head");
  span(path, "agent-path-tail");
  span(folder, "agent-space").textContent = `· ${agent.space}`;
  span(row, "agent-time");
  if (agent.lifecycleUid && controls) {
    const actions = span(row, "agent-actions");
    for (const op of ["agent-stop", "agent-terminal"] as const) {
      const button = document.createElement("button");
      button.className = "text-button"; button.type = "button"; button.dataset.op = op;
      button.textContent = op === "agent-stop" ? "Stop" : "Open in Terminal";
      button.setAttribute("aria-label", `${button.textContent} ${shown}`);
      button.addEventListener("click", () => {
        if (button.isConnected && !button.disabled && !button.closest("[hidden]")) controls.act(key, agent, op);
      });
      actions.append(button);
    }
  }
  return row;
}

function label(node: HTMLElement, text: string, title = text): void {
  if (node.textContent !== text) node.textContent = text;
  node.title = title;
}

function updateRow(row: HTMLElement, agent: LocalAgent, terminal: boolean, pending?: PendingAgentAction): void {
  const [head, tail] = splitPath(agent.cwd);
  const folder = row.querySelector<HTMLElement>(".agent-folder")!;
  label(row.querySelector(".agent-meta")!, agent.model ? `${agent.application} · ${agent.model}` : agent.application);
  label(folder.querySelector(".agent-path-head")!, head);
  label(folder.querySelector(".agent-path-tail")!, tail);
  folder.title = agent.cwd;
  folder.setAttribute("aria-label", agent.cwd);
  label(row.querySelector(".agent-time")!, agent.state === "running" ? `Running · ${runningFor(agent.startedAt)}` : "Exited", `Started ${agent.startedAt}`);
  row.title = `${shownAgentName(agent.name)} · ${agent.application}${agent.model ? ` · Model: ${agent.model}` : ""}`;
  row.setAttribute("aria-label", `${row.title} · ${agent.cwd} · ${agent.space}`);
  if (agent.lifecycleUid) row.setAttribute("aria-busy", String(pending !== undefined));
  for (const button of row.querySelectorAll("button")) {
    button.hidden = pending?.op !== button.dataset.op && (agent.state !== "running" || button.dataset.op === "agent-terminal" && !terminal);
    button.disabled = pending !== undefined;
  }
}

export function renderAgents(status: Record<string, unknown>, root: HTMLElement, controls?: Controls): void {
  const account = status.account as (ComputerAccount & { accounts?: ComputerAccount[] }) | undefined;
  const removing = new Set((account?.accounts ?? (account ? [account] : [])).filter(item => item.mode === "account").flatMap(item => item.spaces ?? []).filter(row => row.desired === false).map(row => row.space));
  const inventory = agentInventory({ ...status, agents: Array.isArray(status.agents) ? status.agents.filter(row => !removing.has(row?.space)) : status.agents });
  const rows = new Map<string, LocalAgent>();
  for (const agent of inventory.agents) rows.set(JSON.stringify([agent.space, agent.name, agent.lifecycleUid ?? agent.startedAt]), agent);
  const running = [...rows].filter(([, agent]) => agent.state === "running");
  const exited = [...rows].filter(([, agent]) => agent.state === "exited");
  root.dataset.available = String(inventory.available);
  const heading = root.querySelector<HTMLElement>("#agents-heading")!;
  let count = heading.querySelector<HTMLElement>(".agent-count");
  if (!count) { count = document.createElement("span"); count.className = "agent-count"; heading.append(" ", count); }
  const tooLong = inventory.tooLong ?? [];
  const unanswered = inventory.unreadable.filter(space => !inventory.starting.includes(space) && !tooLong.includes(space));
  // A total is never claimed while a space is unknown: agents started before its host stopped may still be running.
  count.textContent = unanswered.length || !inventory.available ? "(could not read)" : tooLong.length ? `(${running.length} shown)` : inventory.starting.length ? `(${running.length || "none"} so far)` : `(${running.length})`;
  const list = root.querySelector<HTMLElement>("#agent-list")!;
  const warning = root.querySelector<HTMLElement>("#agents-unavailable")!;
  warning.hidden = inventory.available && !inventory.unreadable.length;
  warning.textContent = inventory.available ? [
    unanswered.length ? `Could not read agents in ${unanswered.join(", ")}.` : "",
    ...tooLong.map(space => `The agent list for ${space} is too long to show.`),
    ...inventory.starting.map(space => `Agents in ${space} show here once it has started.`),
  ].filter(Boolean).join(" ") : "Agent list unavailable.";

  const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  const box = focused?.getBoundingClientRect();
  const inView = box && box.height > 0 && box.top >= 0 && box.bottom <= document.documentElement.clientHeight;
  const previous = new Map(Array.from(list.children as HTMLCollectionOf<HTMLElement>, row => [row.dataset.key!, row]));
  // Retire missing rows before positioning survivors so removing a neighbour doesn't move the focused node.
  for (const [key, row] of previous) {
    if (rows.has(key)) continue;
    const pending = controls?.pending.get(key);
    if (pending && warning.hidden) {
      const { space, name } = pending;
      if (!removing.has(space) && !inventory.agents.some(a => a.space === space && a.name === name)) {
        row.querySelector(".agent-time")!.textContent = pending.op === "agent-stop" ? "Stopping…" : "Opening…";
        continue;
      }
    }
    row.remove();
  }
  let index = 0;
  for (const [key, agent] of [...running, ...exited]) {
    const row = previous.get(key) ?? createRow(key, agent, controls);
    updateRow(row, agent, status.agentTerminal === true && agent.terminal !== false, controls?.pending.get(key));
    const current = list.children.item(index);
    // Moving a focused row detaches its button. Move the rows it overtook instead.
    if (row.contains(focused)) {
      while (list.children[index] !== row) list.append(list.children[index]!);
    } else if (row !== current) list.insertBefore(row, current);
    index++;
  }
  if (focused && (!focused.isConnected || focused.hidden)) {
    heading.tabIndex = -1;
    heading.focus({ preventScroll: !inView });
  } else if (focused && inView) revealInScroller(focused);
  root.querySelector<HTMLElement>("#agents-empty")!.hidden = !!list.childElementCount || !warning.hidden;
  list.classList.toggle("agent-list-with-controls", !!list.querySelector("button:not([hidden])"));
  if (list.childElementCount > 6) list.tabIndex = 0;
  else list.removeAttribute("tabindex");
  if (controls && list.childElementCount !== previous.size) updateScrollThumb(list, "agent-list");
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
  return ({ "claude-code": "Claude Code", claude: "Claude Code", codex: "Codex", jcode: "Jcode", opencode: "OpenCode", pi: "pi", hermes: "Hermes" } as Record<string, string>)[value] ?? value;
}
/** Splits a folder so the last segment, which tells two agents apart, stays whole while the rest is cut first. */
function splitPath(path: string): [string, string] {
  const match = /^(.*)([\\/][^\\/]+[\\/]*)$/s.exec(path);
  return match ? [match[1]!, match[2]!] : ["", path];
}
export function shortFolder(path: string, limit = 42): string {
  if (path.length <= limit) return path;
  const side = Math.floor((limit - 1) / 2);
  return `${path.slice(0, side)}…${path.slice(-side)}`;
}
export function runningFor(startedAt: string, now = Date.now()): string {
  const minutes = Math.floor(Math.max(0, now - Date.parse(startedAt)) / 60_000);
  if (minutes < 1) return "Just started";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
