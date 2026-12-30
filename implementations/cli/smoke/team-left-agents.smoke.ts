/** Offline: which agents a team boot finds as left by an earlier stop, what it removes, and which files among the seat records
 *  keep a stop from counting as one that ended every agent. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { canonicalRoot, isCommandFailure } from "@cotal-ai/workspace";
import { findLeftAgents, freshTeamAgentsEnded, recordFreshTeamStop, removeLeftAgents, writeFreshTeamAttempt } from "../src/lib/team-fresh.js";

const { check, finish } = createSuite();
const root = canonicalRoot(mkdtempSync(join(tmpdir(), "cotal-left-agents-"))), space = "left-agents", seats = join(root, ".cotal", "seat-records", space);
/** The space's seat records hold these files and no other. */
const hold = (files: Record<string, string>) => {
  rmSync(seats, { recursive: true, force: true });
  mkdirSync(seats, { recursive: true, mode: 0o700 });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(seats, name), text, { mode: 0o600 });
};
const reference = (kind: string) => `${JSON.stringify({ lifecycleUid: "a".repeat(26), kind, id: "@1" })}\n`;
const refusal = (run: () => unknown) => { try { run(); return undefined; } catch (error) { return isCommandFailure(error) ? error : undefined; } };
try {
  mkdirSync(join(root, ".cotal"), { mode: 0o700 });
  check("a space without seat records has no such agent", findLeftAgents(root, space).length === 0);

  hold({ "two.runtime-ref": reference("tmux"), "one.runtime-ref": "{", "kept.runtime-ref": reference("herdr"), "kept.json": "{}", "asleep.json": "{}", ".runtime-ref": "" });
  const found = findLeftAgents(root, space), seen = found.map((agent) => [agent.name, agent.runtime, agent.path]);
  check("only a reference without its seat record is found, by agent, runtime and file; one that names no runtime is found too",
    JSON.stringify(seen) === JSON.stringify([["one", undefined, join(seats, "one.runtime-ref")], ["two", "tmux", join(seats, "two.runtime-ref")]]), seen);

  writeFileSync(join(seats, "one.runtime-ref"), reference("orca"), { mode: 0o600 });
  writeFileSync(join(seats, "new.runtime-ref"), reference("tmux"), { mode: 0o600 });
  removeLeftAgents(found);
  const stay = readdirSync(seats).sort().join();
  check("of these files only one that still has the bytes it was found with is removed", stay === [".runtime-ref", "asleep.json", "kept.json", "kept.runtime-ref", "new.runtime-ref", "one.runtime-ref"].join(), stay);
  removeLeftAgents(found);
  check("one that is already gone is no error", !existsSync(join(seats, "two.runtime-ref")));

  if (process.platform !== "win32") {
    chmodSync(join(seats, "new.runtime-ref"), 0o644);
    const open = refusal(() => findLeftAgents(root, space));
    check("a reference that other accounts can read is refused by its path", open?.code === "PERMISSION_DENIED" && open.message.includes(join(seats, "new.runtime-ref")), open?.message);
  }

  let operation = 0;
  const ended = (files: Record<string, string>) => {
    hold(files);
    const id = `stop-${++operation}`;
    recordFreshTeamStop(root, space, id);
    return freshTeamAgentsEnded(root, { id });
  };
  check("a folder where no team was booted keeps no record of a stop", !ended({}));
  writeFreshTeamAttempt(root, { schemaVersion: 1, kind: "fresh-team-attempt", deploymentId: "0123456789abcdef", space, root, server: "nats://127.0.0.1:4999", authMode: "auth", manifestPath: join(root, "team.yaml"), createdAt: new Date().toISOString() });
  check("a stop that leaves nothing among the seat records counts as one that ended every agent", ended({}));
  check("so does one that leaves only references without their seat records", ended({ "one.runtime-ref": reference("tmux"), "two.runtime-ref": reference("tmux") }));
  for (const [what, files] of [
    ["a seat record", { "asleep.json": "{}" }],
    ["a reference with its seat record", { "one.runtime-ref": reference("tmux"), "one.json": "{}" }],
    ["a retirement beside such a reference", { "one.runtime-ref": reference("tmux"), [`${"a".repeat(26)}.retirement`]: "{}" }],
  ] as const) check(`one that leaves ${what} does not`, !ended(files));
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();
