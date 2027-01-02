/**
 * The `smoke:ci` chain file's PARSER, which is the thing this migration actually introduced.
 *
 * The chain used to be a single `&&` string in package.json. A string has no syntax: there was
 * nothing to mis-parse. A text file has syntax - comments, blank lines, whitespace - and every one
 * of those is a new way for an entry to mean something other than what it looks like.
 *
 * WHY THIS IS SEPARATE FROM THE CHAIN'S OWN CHECKS. `smoke:gate-inventory` grades the chain's
 * CONTENT: that every entry resolves to a defined script, that nothing is duplicated, that it is
 * not empty. Those checks pass against a parser that mishandles all three shapes below, because
 * the real chain file currently contains no comment, no blank line and no trailing space - so the
 * first person to add one is the person who finds out. Proving the migration preserved the chain
 * proves nothing about the parser, since the proof ran on a well-formed file.
 *
 * THE EMPTY CASE IS THE LOAD-BEARING ONE. The chain-level guard says "a chain of fewer than two
 * suites fails". That is only true if an empty chain cannot be produced SILENTLY - so a missing or
 * unreadable file must throw at the reader rather than return `[]` and let the guard decide. Which
 * of the two fires is asserted here rather than left as a property nobody wrote down.
 *
 * Run: pnpm smoke:ci-suites
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCiSuites, readCiSuites, CI_SUITES_PATH } from "./ci-suites.mjs";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish, passed, failed } = createSuite();
const parse = (raw: string): string[] | string => {
  try {
    return parseCiSuites(raw, "<fixture>") as string[];
  } catch (e) {
    return `THREW: ${(e as Error).message}`;
  }
};
const same = (a: unknown, b: string[]) => JSON.stringify(a) === JSON.stringify(b);

console.log("ci-suites: the chain file's parser");

// The root entrypoint must produce the dist/ that package-importing suites grade. The hosted CI
// workflow also builds before invoking shard.mjs directly, but `pnpm smoke:ci` is the documented
// local gate and must not depend on ambient artifacts from an earlier checkout or edit.
const packageScripts = (JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
  scripts?: Record<string, string>;
}).scripts ?? {};
check(
  "smoke:ci builds before starting its shard",
  packageScripts["smoke:ci"] === "pnpm build && node bin/smoke/shard.mjs 0 1",
  packageScripts["smoke:ci"],
);

// ---- Comments and blanks are removed, and are NOT entries --------------------------------------
const withNoise = ["# a heading", "", "smoke:alpha", "   ", "# trailing note", "smoke:beta", ""].join("\n");
check(
  "comments and blank lines are dropped, and the entries survive in order",
  same(parse(withNoise), ["smoke:alpha", "smoke:beta"]),
  parse(withNoise),
);
// A whitespace-only line trimmed to "" must be dropped as blank, not fall through to the name test.
check("a whitespace-only line is a blank, not a malformed entry", !String(parse("   \nsmoke:a")).startsWith("THREW"));
// An indented comment is still a comment.
check("an indented comment is still a comment", same(parse("   # note\nsmoke:a"), ["smoke:a"]));

// ---- Trailing whitespace NORMALISES: one obvious meaning, so trimming cannot pick a wrong one ---
check("a trailing space on an entry is trimmed, not carried into the script name", same(parse("smoke:a  "), ["smoke:a"]));
check("a leading space on an entry is trimmed", same(parse("  smoke:a"), ["smoke:a"]));
check("a carriage return does not survive into the name", same(parse("smoke:a\r\nsmoke:b"), ["smoke:a", "smoke:b"]));
check(
  "the bare root smoke script is a valid chain entry",
  same(parse("smoke\nsmoke:a"), ["smoke", "smoke:a"]),
  parse("smoke\nsmoke:a"),
);

// ---- A `pnpm ` prefix REFUSES: every line of the old chain looked like this ---------------------
const pnpmPrefixed = parse("smoke:a\npnpm smoke:b");
check(
  "a copied-in `pnpm smoke:x` line is refused, not silently run as a script of that name",
  String(pnpmPrefixed).startsWith("THREW"),
  pnpmPrefixed,
);
check("the refusal says what to do about it", /drop the `pnpm ` prefix/.test(String(pnpmPrefixed)), pnpmPrefixed);
check("the refusal names the line number", /<fixture>:2:/.test(String(pnpmPrefixed)), pnpmPrefixed);

// ---- Anything else that is not a script name refuses, with its line ------------------------------
for (const bad of ["not-a-suite", "smoke:", "smoke::", "smoke::a", "smoke:a:", "check", "&& pnpm smoke:a", "smoke:a && smoke:b"]) {
  check(`a line that is not a smoke script name is refused: ${JSON.stringify(bad)}`, String(parse(bad)).startsWith("THREW"));
}
// A malformed line must NOT be skipped: a chain that silently drops what it could not parse runs
// fewer suites than it prints, which is the failure this whole migration is downstream of.
check(
  "a malformed line aborts the parse rather than being skipped",
  String(parse("smoke:a\nnonsense\nsmoke:b")).startsWith("THREW"),
);

// ---- Empty must not be producible silently -----------------------------------------------------
// A file of only comments parses to [] legitimately - that is the chain-level guard's business.
check("a file of only comments parses to an empty list", same(parse("# nothing here\n\n"), []));
// But a MISSING file must throw at the reader. If this returned [] instead, the chain-level
// "cannot be empty" check would be reporting a policy failure for what is actually a missing file,
// and a `smoke:ci` pointed at nothing would look like a chain someone emptied on purpose.
let missingThrew = false;
try {
  readCiSuites(join(String(CI_SUITES_PATH), "..", "no-such-chain-file.txt"));
} catch {
  missingThrew = true;
}
check("a MISSING chain file throws at the reader rather than yielding an empty chain", missingThrew);

// ---- The real file is parsed by this same parser ------------------------------------------------
let real: string[] | undefined;
let realError = "";
try {
  real = readCiSuites() as string[];
} catch (error) {
  realError = (error as Error).message;
}
check(
  "the real chain file parses, and holds more than one suite",
  realError === "" && Array.isArray(real) && real.length > 1,
  realError || real?.length,
);

// The hosted job runs a short list, and the whole gate runs elsewhere. A name only on the short list would run nowhere else.
const gate = new Set(real);
const hosted = readCiSuites(join(process.cwd(), "bin/smoke/hosted-suites.txt")) as string[];
check("every suite of the hosted list is in the gate", hosted.length > 0 && hosted.every((suite) => gate.has(suite)), hosted.filter((suite) => !gate.has(suite)));
check("the hosted list names no suite the runner skips by policy", hosted.every((suite) => !/^smoke:mutation(?:-|$)/.test(suite)), hosted.filter((suite) => /^smoke:mutation(?:-|$)/.test(suite)));
check("the hosted list names each suite once", new Set(hosted).size === hosted.length, hosted.filter((suite, i) => hosted.indexOf(suite) !== i));

// The platform job builds once, then disables pnpm's pre/post hooks for the suite step.
const platform = readCiSuites(join(process.cwd(), "bin/smoke/platform-suites.txt")) as string[];
const standaloneBuilds = new Map<string, string>([
  ...["who-roster", "history-read", "docs-ext-read", "daemon-full-access", "desktop-waiting-bridge", "daemon-agent-app-status-win", "daemon-agent-app-script-win", "daemon-cloud-view"]
    .map((suite) => [`smoke:${suite}`, "pnpm --filter cotal-ai... build"] as const),
  ["smoke:win32-custody", "pnpm --filter @cotal-ai/workspace... build"] as const,
]);
const missingBuilds = [...standaloneBuilds].filter(([name, build]) => !platform.includes(name) || packageScripts[`pre${name}`] !== build);
check("standalone platform commands still build their dependencies", !missingBuilds.length, missingBuilds);
const unsafeHooks = platform.filter((name) => (`pre${name}` in packageScripts && !standaloneBuilds.has(name)) || `post${name}` in packageScripts);
check("the platform job skips only builds", !unsafeHooks.length, unsafeHooks);
const rebuilds = platform.filter((name) => /\bpnpm\b.*\bbuild\b/.test(packageScripts[name] ?? ""));
check("platform suites do not rebuild the checkout inline", !rebuilds.length, rebuilds);

// ---- Simultaneous tail appends must stop for ordering ------------------------------------------------
// `merge=union` kept both additions but placed the incoming branch block before main's newer block.
// Because the chain is assigned by index, that clean merge silently moved main's suites to different
// runners. Exercise Git itself here: both additions survive only after an explicit resolution.
const mergeRoot = mkdtempSync(join(tmpdir(), "ci-suites-merge-"));
let simultaneousAppendsConflict = false;
try {
  mkdirSync(join(mergeRoot, "bin/smoke"), { recursive: true });
  writeFileSync(join(mergeRoot, ".gitattributes"), readFileSync(join(process.cwd(), ".gitattributes")));
  writeFileSync(join(mergeRoot, "bin/smoke/ci-suites.txt"), "smoke:base\n");
  const git = (args: string[]) => execFileSync("git", args, {
    cwd: mergeRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  git(["init", "-q"]);
  git(["config", "user.name", "CI suites smoke"]);
  git(["config", "user.email", "ci-suites-smoke@example.invalid"]);
  git(["add", "."]);
  git(["commit", "-qm", "base"]);
  git(["branch", "incoming"]);
  writeFileSync(join(mergeRoot, "bin/smoke/ci-suites.txt"), "smoke:base\nsmoke:main\n");
  git(["add", "bin/smoke/ci-suites.txt"]);
  git(["commit", "-qm", "main append"]);
  git(["branch", "main-side"]);
  git(["checkout", "-q", "incoming"]);
  writeFileSync(join(mergeRoot, "bin/smoke/ci-suites.txt"), "smoke:base\nsmoke:branch\n");
  git(["add", "bin/smoke/ci-suites.txt"]);
  git(["commit", "-qm", "branch append"]);
  const merged = spawnSync("git", ["merge", "main-side", "--no-edit"], {
    cwd: mergeRoot,
    encoding: "utf8",
  });
  simultaneousAppendsConflict = merged.status === 1 &&
    git(["status", "--short", "bin/smoke/ci-suites.txt"]).trim() === "UU bin/smoke/ci-suites.txt" &&
    git(["ls-files", "-u", "bin/smoke/ci-suites.txt"]).trim().split("\n").length === 3;
} finally {
  rmSync(mergeRoot, { recursive: true, force: true });
}
check(
  "simultaneous tail appends conflict instead of silently choosing shard-changing order",
  simultaneousAppendsConflict,
);

const EXPECTED = 30;
check(
  `every cell ran - ${EXPECTED} expected, so a cell that stops existing is not mistaken for one that passed`,
  passed() + failed() === EXPECTED,
  `${passed() + failed()} cells reported`,
);

console.log(`SUITE COMPLETE: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() === 0 ? 0 : 1);
