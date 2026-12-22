/**
 * Every smoke or test file that names a sign-in writer runs under a private OS user home.
 *
 * Run: pnpm smoke:user-home-census   (reads source; needs no broker)
 *
 * `COTAL_HOME` moves the Cotal home but not the OS user's own Cotal folder, which only `HOME`,
 * `USERPROFILE` or `LOCALAPPDATA` move. A suite that signs in under `COTAL_HOME` alone can write
 * into the real user folder of the machine running it. This census walks `git ls-files` smoke and
 * test files, and a file that names a session writer or passes a CLI `login --idp` argv must import
 * `privateUserHome` from `@cotal-ai/smoke-kit`. A file that overrides `HOME` itself passes, as does
 * a helper whose caller selects the user home and says so with the {@link CALLER_SELECTED} marker
 * and a reason.
 *
 * This census is the early warning: it reads source and catches a new suite before it runs, and it
 * can miss a writer reached through a helper it does not name. The shard runner's user-folder guard
 * (bin/smoke/user-folder-guard.mjs) is the acceptance: it watches the real folder.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";

/** Marks a helper that writes only into homes its caller passes; the reason follows the colon. */
const CALLER_SELECTED = "USER_HOME_CALLER_SELECTED";
const CODE = /\.(?:[cm]?[jt]s|tsx)$/;
const WRITER = /\b(?:saveIdpSession|commitStagedIdpSession|establishIdpSession)\b|["'`]login["'`]\s*,\s*["'`]--idp["'`]|["'`]daemon["'`]\s*,\s*["'`]login["'`]/;
const IMPORTS = /import\s*\{[^}]*\bprivateUserHome\b[^}]*\}\s*from\s*["']@cotal-ai\/smoke-kit["']|\{[^}]*\bprivateUserHome\b[^}]*\}\s*=\s*await\s+import\(\s*["']@cotal-ai\/smoke-kit["']\s*\)/;
const OVERRIDES_HOME = /(?<![\w$])HOME\s*:(?!:)|(?<![\w$.])HOME\s*=(?!=)|\.HOME\s*=(?!=)|\[\s*["'`]HOME["'`]\s*\]\s*=(?!=)/;

type Verdict = "imports privateUserHome" | "overrides HOME" | "caller selects the user home" | "MISSING privateUserHome";

/** Each smoke or test file in `repo` that names a sign-in writer, with how it keeps out of the real user folder. */
function census(repo: string, skip?: string): Array<{ file: string; verdict: Verdict; reason?: string }> {
  const files = execFileSync("git", ["-C", repo, "ls-files", "-z", "--", "*smoke*", "*/test/*"], { encoding: "utf8" })
    .split("\0").filter((file) => CODE.test(file) && file !== skip);
  const out: Array<{ file: string; verdict: Verdict; reason?: string }> = [];
  for (const file of files) {
    const source = readFileSync(join(repo, file), "utf8");
    if (!WRITER.test(source)) continue;
    const reason = new RegExp(`${CALLER_SELECTED}:[ \\t]*(\\S.*)`).exec(source)?.[1];
    out.push(IMPORTS.test(source) ? { file, verdict: "imports privateUserHome" }
      : OVERRIDES_HOME.test(source) ? { file, verdict: "overrides HOME" }
      : reason ? { file, verdict: "caller selects the user home", reason }
      : { file, verdict: "MISSING privateUserHome" });
  }
  return out;
}

const repo = join(import.meta.dirname, "..", "..", "..");
// This file names the writers in order to find them.
const self = relative(repo, import.meta.filename).split("\\").join("/");
const { check, finish } = createSuite();

const found = census(repo, self);
for (const { file, verdict, reason } of found) console.log(`  · ${file}: ${verdict}${reason ? ` (${reason})` : ""}`);
const count = (verdict: Verdict) => found.filter((f) => f.verdict === verdict).length;
console.log(`  · ${found.length} files name a sign-in writer: ${count("imports privateUserHome")} import privateUserHome, ` +
  `${count("overrides HOME")} override HOME, ${count("caller selects the user home")} have a caller that selects it`);

// A census that matched nothing would report a clean repo, so the population must be non-trivial.
check("the census finds the repo's sign-in writers at all", found.length >= 50, found.length);
const missing = found.filter((f) => f.verdict === "MISSING privateUserHome").map((f) => f.file);
check("every smoke or test file that names a sign-in writer runs under a private user home", missing.length === 0,
  `\n    ${missing.join("\n    ")}\n  Fix: import privateUserHome from @cotal-ai/smoke-kit and call it before the sign-in.`);

// The detector's own proof: a planted suite that calls a writer with no private home must fail, and
// the same suite once moved must pass. Without this, a pattern that stopped matching reads as clean.
const scratch = mkdtempSync(join(tmpdir(), "cotal-user-home-census-"));
try {
  execFileSync("git", ["init", "-q", scratch]);
  mkdirSync(join(scratch, "smoke"));
  const planted = join(scratch, "smoke", "planted.smoke.ts");
  const write = (body: string) => {
    writeFileSync(planted, body);
    execFileSync("git", ["-C", scratch, "add", "-A"]);
    return census(scratch);
  };
  const plantedWriter = `saveIdpSession(home, "https://idp.example/api/auth", session);\n`;
  const bare = write(`import { saveIdpSession } from "@cotal-ai/auth";\nprocess.env.COTAL_HOME = home;\n${plantedWriter}`);
  check("a planted suite that signs in under COTAL_HOME alone fails, naming it",
    bare.length === 1 && bare[0]!.file === "smoke/planted.smoke.ts" && bare[0]!.verdict === "MISSING privateUserHome", bare);
  const argv = write(`spawn("tsx", ["bin/cotal.ts", "login", "--idp", idp], { env: { ...process.env, COTAL_HOME: home } });\n`);
  check("a planted suite that runs a CLI login under COTAL_HOME alone fails", argv[0]?.verdict === "MISSING privateUserHome", argv);
  const moved = write(`import { saveIdpSession } from "@cotal-ai/auth";\nimport { privateUserHome } from "@cotal-ai/smoke-kit";\nprivateUserHome();\n${plantedWriter}`);
  check("the same suite moved onto privateUserHome passes", moved[0]?.verdict === "imports privateUserHome", moved);
  const empty = write(`// ${CALLER_SELECTED}:\n${plantedWriter}`);
  check("a caller-selected marker with no reason does not excuse a file", empty[0]?.verdict === "MISSING privateUserHome", empty);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

finish();
