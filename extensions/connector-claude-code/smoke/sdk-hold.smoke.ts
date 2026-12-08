/** Which sessions are asked to keep a hold, and when the Stop hook insists on one. A host that runs
 *  Claude Code for the person may stop an idle session, which ends its Cotal connection or the watch
 *  on its pending request. The rule and the marks are the shipped ones; only the session is made up. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "cotal-sdk-hold-"));
// The marks live in this user's private directory under the temp directory, so the suite gets its own.
process.env.TMPDIR = root;
const { hosted, holdAnswer, markHold, markNeeded } = await import("../src/sdk-hold.js");

let pass = 0;
const check = (name: string, condition: unknown) => { assert(condition, name); pass++; console.log(`  ✓ ${name}`); };
try {
  const rule = (entrypoint: string | undefined, sdk?: string) =>
    hosted({ ...(entrypoint === undefined ? {} : { CLAUDE_CODE_ENTRYPOINT: entrypoint }), ...(sdk === undefined ? {} : { CLAUDE_AGENT_SDK_VERSION: sdk }) });
  check("Claude Code's own terminal is asked for no hold", !rule(undefined) && !rule("") && !rule("cli"));
  check("an Agent SDK app is, under the SDK's own entrypoint names", rule("sdk-ts") && rule("sdk-py") && rule("sdk-cli"));
  check("  and under a name the app chose, with the version the SDK exports", rule("t3-code", "0.3.1") && rule("orca", "0.3.319"));
  check("  whatever name it reports, the terminal's included", rule("cli", "0.3.319") && rule(undefined, "0.3.319"));
  check("a host that starts Claude Code without the SDK is, by any name but the terminal's", rule("orca") && rule("some-ide") && rule("claude-vscode"));

  const session = "hold-rule-session";
  const stop = (fields: object = {}) => holdAnswer({ hook_event_name: "Stop", session_id: session, ...fields }, { managed: false });
  const blocks = (answer: ReturnType<typeof stop>) => answer?.decision === "block" && String(answer.reason).includes(` --hold ${session}`);
  delete process.env.CLAUDE_AGENT_SDK_VERSION;
  process.env.CLAUDE_CODE_ENTRYPOINT = "orca";
  check("a session this process follows nothing for ends its turn freely", stop() === undefined);
  markNeeded(session, "request", true);
  check("a session whose request the person has yet to decide continues to start a hold", blocks(stop()));
  check("  and is told the hold covers a pending request", /pending request/.test(String(stop()?.reason)));
  check("  but not once a block already continued it, nor for a subagent, nor a seat a manager runs",
    stop({ stop_hook_active: true }) === undefined && stop({ agent_id: "sub" }) === undefined
      && holdAnswer({ hook_event_name: "Stop", session_id: session }, { managed: true }) === undefined);
  process.env.CLAUDE_CODE_ENTRYPOINT = "cli";
  check("  and not in Claude Code's own terminal", stop() === undefined);
  process.env.CLAUDE_AGENT_SDK_VERSION = "0.3.319";
  check("  unless an Agent SDK app runs that terminal entrypoint", blocks(stop()));
  markNeeded(session, "connection", true);
  markNeeded(session, "request", false);
  check("the request's end keeps the mark while the connection it became is open", blocks(stop()));
  markNeeded(session, "connection", false);
  check("  and the connection's close clears it", stop() === undefined);
  markNeeded(session, "request", true);
  markHold(session);
  check("a turn ends freely while this session's hold runs", stop() === undefined);
  markNeeded(session, "request", false);
  console.log(`SDK HOLD RULE TESTS PASSED (${pass} checks)`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
