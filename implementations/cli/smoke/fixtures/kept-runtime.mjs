/** A test runtime like those of cmux, Orca and Herdr: each agent runs in a terminal of its own, here a tmux session, and its
 *  handle carries no reference, so a restarted Manager can't reach it. `team-boot-again-live.smoke.ts` installs it. */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registry } from "@cotal-ai/core";

const tmux = (...args) => execFileSync("tmux", args, { encoding: "utf8" }).trim();
const quoted = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const isOpen = (pane) => {
  try { return tmux("list-panes", "-a", "-F", "#{pane_id}").split("\n").includes(pane); } catch { return false; }
};

registry.register({
  kind: "runtime",
  name: "kept",
  available: () => true,
  create: () => ({
    kind: "kept",
    streamsTerminal: false,
    spawn(name, spec, cwd) {
      // A file, because tmux bounds the length of a command.
      const script = join(homedir(), `kept-${name}-${Date.now()}.sh`);
      const env = Object.entries(spec.env ?? {}).map(([key, value]) => `${key}=${value}`);
      writeFileSync(script, `exec env -i ${[...env, spec.command, ...spec.args].map(quoted).join(" ")}\n`, { mode: 0o600 });
      const pane = tmux("new-session", "-d", "-P", "-F", "#{pane_id}", "-x", "200", "-y", "50", "-c", cwd, "sh", script);
      return {
        name,
        kind: "kept",
        status: () => isOpen(pane) ? "running" : "exited",
        stop: () => { if (isOpen(pane)) tmux("kill-pane", "-t", pane); },
        waitForExit: async () => { while (isOpen(pane)) await new Promise((done) => setTimeout(done, 100)); },
        interrupt: () => { tmux("send-keys", "-t", pane, "C-c"); },
        attach: () => { throw new Error("watch this agent in its own terminal"); },
      };
    },
  }),
});
