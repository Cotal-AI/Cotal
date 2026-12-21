/**
 * The one place a Codex launch materializes a skill stack.
 *
 * WHAT IS PROVEN. The home this writes into is Cotal's, not the person's: the connector pins
 * `COTAL_CODEX_HOME` to the manager's workspace root (or the launch directory for a standalone
 * spawn) and the host derives a per-agent `CODEX_HOME` under it (`codexSeatHome` →
 * `<root>/.cotal/codex/<seat>`, made and hardened by `prepareCodexHome` in host.ts). The person's
 * own `~/.codex` is never that directory; the only thing the seat home borrows from it is a link
 * to `auth.json`. So writing into `<CODEX_HOME>/skills` cannot touch a person's skills. The home
 * is keyed by space and seat name and outlives one launch, so every launch of the seat goes through
 * this function: one that names no stack takes away the links an earlier launch left.
 *
 * WHAT IS NOT PROVEN, and why this function is on its own. Codex documents no flag, env name or
 * config key for an extra skills root, and the vendor documentation does not say that it lists
 * skills from `$CODEX_HOME/skills`. This path is therefore a hypothesis about where Codex looks,
 * not a documented contract.
 *
 * THE OBSERVATION THAT SETTLES IT. The connector already asks the real binary what it can see:
 * `AppServerDriver.listSkills()` (app-server.ts) sends `skills/list` with `forceReload: true` and
 * returns what Codex answers. A proof starts a real `codex app-server` with `CODEX_HOME` pointed at
 * a scratch directory, materializes this stack into `<scratch>/skills`, calls `skills/list` for a
 * working directory with no repo skills of its own, and reads the answer:
 *   - `cstack-fix-bug` in the list confirms the path, and this function stays.
 *   - absent, the path is refuted; the Codex arm becomes a refusal through `refuseStacks`, as the
 *     adopted Hermes profile already is, and nothing is written into the home.
 * `bin/smoke/stack-discovery-codex.proof.ts` (`pnpm proof:stack-discovery-codex`) runs that
 * observation and prints the name Codex lists the skill under.
 */
import { join } from "node:path";
import { materializeStackSkills } from "@cotal-ai/connector-core";
import type { LaunchOpts } from "@cotal-ai/core";
import { codexSeatHome } from "./session.js";

/** The seat's own `CODEX_HOME`, derived the way host.ts derives it from the launch's data root. */
export function codexStackSkillsRoot(opts: Pick<LaunchOpts, "space" | "name" | "workspaceRoot">): string {
  return join(codexSeatHome(opts.workspaceRoot ?? process.cwd(), opts.space, opts.name), "skills");
}

/** Put the launch's stacks in the seat's own Codex home. Returns the links it left. A launch that
 *  names no stack leaves none, makes no folder, and removes the links an earlier launch made. */
export function materializeCodexStackSkills(opts: Pick<LaunchOpts, "space" | "name" | "workspaceRoot" | "stacks">): string[] {
  return materializeStackSkills("codex", codexStackSkillsRoot(opts), opts.stacks ?? []);
}
