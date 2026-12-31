/** Which sessions count as run by an app that may stop them while idle, and the marks that say a
 *  conversation still holds a connection or a pending request, which a hold reads to know when to
 *  end. The rule and the marks are the shipped ones; only the session is made up. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "cotal-sdk-hold-"));
// The marks live in this user's private directory under the temp directory, so the suite gets its own.
process.env.TMPDIR = root;
const { connectNeeds, hosted, markNeeded, needed } = await import("../src/sdk-hold.js");

let pass = 0;
const check = (name: string, condition: unknown) => { assert(condition, name); pass++; console.log(`  ✓ ${name}`); };
try {
  const rule = (entrypoint: string | undefined, sdk?: string) =>
    hosted({ ...(entrypoint === undefined ? {} : { CLAUDE_CODE_ENTRYPOINT: entrypoint }), ...(sdk === undefined ? {} : { CLAUDE_AGENT_SDK_VERSION: sdk }) });
  check("Claude Code's own terminal is not an app that stops idle sessions", !rule(undefined) && !rule("") && !rule("cli"));
  check("an Agent SDK app is, under the SDK's own entrypoint names", rule("sdk-ts") && rule("sdk-py") && rule("sdk-cli"));
  check("  and under a name the app chose, with the version the SDK exports", rule("t3-code", "0.3.1") && rule("orca", "0.3.319"));
  check("  whatever name it reports, the terminal's included", rule("cli", "0.3.319") && rule(undefined, "0.3.319"));
  check("a host that starts Claude Code without the SDK is, by any name but the terminal's", rule("orca") && rule("some-ide") && rule("claude-vscode"));

  const session = "hold-rule-session";
  check("a session this process follows nothing for is not needed", !needed(session));
  markNeeded(session, "request", true);
  check("a session whose request the person has yet to decide is needed", needed(session));
  markNeeded(session, "connection", true);
  markNeeded(session, "request", false);
  check("the request's end keeps the mark while the connection it became is open", needed(session));
  markNeeded(session, "connection", false);
  check("  and the connection's close clears it", !needed(session));

  // The host stops following a request as the connect it became succeeds, before the server marks
  // the connection. The need is carried across that step, with no moment where nothing marks it.
  const carried = "hold-transition-session";
  const needs = connectNeeds();
  needs.following(carried, true);
  let between = false;
  await needs.open(async () => { needs.following(carried, false); between = needed(carried); return carried; }, (s) => s);
  check("a request that becomes a connection is still marked between the two", between);
  check("  and the connection is marked once the connect returns", needed(carried));
  markNeeded(carried, "connection", false);
  check("  and the connection's close clears it", !needed(carried));
  const failing = "hold-transition-failed";
  needs.following(failing, true);
  await needs.open(async (): Promise<string> => { needs.following(failing, false); throw new Error("connect failed"); }, (s) => s).catch(() => {});
  check("a connect that fails after the request ended leaves nothing marked", !needed(failing));
  console.log(`SDK HOLD RULE TESTS PASSED (${pass} checks)`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
