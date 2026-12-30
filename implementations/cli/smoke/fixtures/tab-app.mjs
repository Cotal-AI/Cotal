/** A stand-in for the command lines of cmux and Orca: each tab is a session on the server that the `tmux` on PATH reaches.
 *  Once `<folder>/restarted` exists it answers as the app does after a restart: Orca gives every terminal a new handle, and
 *  cmux counts its short names anew. `team-boot-again-live.smoke.ts` installs it under both names. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [app, folder, ...args] = process.argv.slice(2);
const restarted = existsSync(join(folder, "restarted"));
const option = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const tmux = (...words) => execFileSync("tmux", words, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tabs = () => {
  let lines = [];
  try { lines = tmux("list-sessions", "-F", "#{session_id} #{session_name}").split("\n").filter(Boolean); } catch { /* No server, so no tab. */ }
  return lines.map((line) => {
    const [number, name] = line.slice(1).split(" ");
    return { name, short: `workspace:${Number(number) + (restarted ? 100 : 0)}`, handle: restarted ? `${name}_again` : name };
  });
};
const open = (name, command) => { tmux("new-session", "-d", "-s", name, "-x", "200", "-y", "50", "-c", process.cwd(), command); };

function cmux() {
  if (args.includes("new-workspace")) {
    const name = randomUUID();
    open(name, JSON.parse(option("--layout")).pane.surfaces[0].command);
    return `OK ${tabs().find((tab) => tab.name === name).short}`;
  }
  if (args.includes("list-workspaces")) return tabs().map((tab) => `  ${tab.short}  ${tab.name}  agent`).join("\n");
  if (args.includes("close-workspace")) {
    const tab = tabs().find((one) => [one.name, one.short].includes(option("--workspace")));
    if (!tab) throw new Error("not_found: Workspace not found");
    tmux("kill-session", "-t", tab.name);
  }
  return "OK";
}

async function orca() {
  const [noun, verb] = args;
  if (noun === "status") return { runtime: { reachable: true } };
  if (noun === "worktree") return { worktree: { id: "one", path: process.cwd() } };
  const row = ({ handle }) => ({ handle, ptyId: null, connected: true });
  if (verb === "list") return { terminals: tabs().map(row) };
  if (verb === "create") {
    const name = `term_${randomUUID()}`;
    open(name, option("--command"));
    return { terminal: row(tabs().find((tab) => tab.name === name)) };
  }
  const find = () => tabs().find((tab) => tab.handle === option("--terminal"));
  const tab = find();
  if (!tab) throw Object.assign(new Error("no such terminal"), { code: "terminal_not_found" });
  if (verb === "show") return { terminal: row(tab) };
  if (verb === "read") return { terminal: { tail: tmux("capture-pane", "-p", "-t", tab.name).split("\n") } };
  if (verb === "close") tmux("kill-session", "-t", tab.name);
  if (verb !== "wait") return {};
  for (const until = Date.now() + Number(option("--timeout-ms")); find(); await sleep(100))
    if (Date.now() > until) throw Object.assign(new Error("still open"), { code: "timeout" });
  return { wait: { condition: "exit", satisfied: true, status: "exited" } };
}

try {
  console.log(app === "cmux" ? cmux() : JSON.stringify({ ok: true, result: await orca() }));
} catch (error) {
  if (app === "cmux") console.error(`Error: ${error.message}`);
  else console.log(JSON.stringify({ ok: false, error: { code: error.code ?? "failed", message: error.message } }));
  process.exitCode = 1;
}
