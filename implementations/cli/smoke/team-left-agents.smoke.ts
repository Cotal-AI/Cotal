/** Offline: which agents a team boot finds as left by an earlier stop, what it removes, and which files among the seat records
 *  keep a stop from counting as one that ended every agent. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

  // What the boot does under its lock, after the operator was asked about `found`.
  const retry = "`cotal team boot team.yaml`", remove = () => removeLeftAgents(root, space, found, retry), files = () => readdirSync(seats).sort().join(), before = files();
  for (const [what, name, text] of [["is new", "new", reference("tmux")], ["has other bytes", "one", reference("orca")]] as const) {
    const path = join(seats, `${name}.runtime-ref`), was = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    writeFileSync(path, text, { mode: 0o600 });
    const all = files(), refused = refusal(remove), kept = files();
    check(`a reference that ${what} since the boot looked refuses with the same command as the way out, and every file stays`,
      refused?.code === "CONFLICT" && (refused.target as { agents?: string[] }).agents?.join() === name && refused.remedy?.includes(retry) === true && kept === all, { refused: refused?.message, target: refused?.target, remedy: refused?.remedy, kept });
    if (was === undefined) rmSync(path); else writeFileSync(path, was, { mode: 0o600 });
  }
  rmSync(join(seats, "two.runtime-ref"));
  const late = refusal(remove), stay = files();
  check("otherwise the references that were named are removed and nothing else, and one that is gone by then is no error",
    before.includes("two.runtime-ref") && late === undefined && stay === [".runtime-ref", "asleep.json", "kept.json", "kept.runtime-ref"].join(), { late: late?.message, stay });

  if (process.platform !== "win32") {
    writeFileSync(join(seats, "new.runtime-ref"), reference("tmux"), { mode: 0o600 });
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
