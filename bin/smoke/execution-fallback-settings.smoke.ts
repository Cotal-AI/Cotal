import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUpdateSettings } from "@cotal-ai/workspace";
import { retainExecutionGeneration } from "../execution-store.js";
import { completeExecutionTransaction, journalExecutionTransaction, publishExecutionTransaction } from "../execution-transaction.js";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite("retained generations exist on Linux and macOS only");

process.umask(0o022);
const repo = join(import.meta.dirname, "../..");
const bootstrap = join(repo, "bin/dist/cotal.js");
const { engines } = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8"));
const scratch = mkdtempSync(join(tmpdir(), "execution-fallback-settings-"));
const AUTOMATIC = "It will not install 0.2.0 again by itself";
const MANUAL = "Run `cotal update --self` to try 0.2.0 again, or wait for a newer version.";
const program = "process.exit(3);";
const LABELS = ["control saved auto on", "damaged file", "no version", "one choice missing", "readable by others", "repeated name", "unsupported version"];
const SAME_RULES = "the bootstrap and the shared reader decide every saved file the same way";

let passed = 0, failed = 0, notReached = 0;
const done = (label: string, outcome: "PASS" | "FAIL" | "NOT REACHED"): void => {
  if (outcome === "PASS") passed++; else if (outcome === "FAIL") failed++; else notReached++;
  console.log(`${outcome} ${label}`);
};

function packageAt(directory: string, version: string, body: string): void {
  mkdirSync(join(directory, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" }, engines }));
  cpSync(bootstrap, join(directory, "dist/cotal.js"));
  chmodSync(join(directory, "dist/cotal.js"), 0o644);
  writeFileSync(join(directory, "dist/cotal-program.js"), body);
}

/** An installation at 0.1.0 with one retained update to 0.2.0 whose program always exits with an error, then four starts
 *  of it with the given saved update settings. Returns the sentence the bootstrap recorded, or why none was reached, and
 *  what the shared settings reader says of the same saved file. */
function recordedResult(name: string, saved: { readonly bytes: string; readonly mode: number } | undefined): { readonly result: string; readonly sharedAuto: boolean } | { readonly notReached: string } {
  const base = join(scratch, name), root = join(base, "prefix/lib/node_modules/cotal-ai"), home = join(base, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  packageAt(root, "0.1.0", "console.log('initial'); process.exit(0);");
  const source = join(base, "source", "cotal-ai");
  packageAt(source, "0.2.0", program);
  const journal = journalExecutionTransaction(root, retainExecutionGeneration(root, source));
  publishExecutionTransaction(root, journal);
  completeExecutionTransaction(root, journal);
  if (saved) {
    const file = join(home, "update-settings.json");
    writeFileSync(file, saved.bytes);
    chmodSync(file, saved.mode);
  }
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_HOME: home, COTAL_DAEMON_NATIVE_SERVICE: "1" };
  let last = "";
  for (let index = 1; index <= 4; index++) {
    last = spawnSync(process.execPath, [join(root, "dist/cotal.js"), "daemon", "serve"], { env, cwd: base, encoding: "utf8", timeout: 30_000 }).stdout.trim();
  }
  const attempt = join(home, "update-attempt.json");
  if (!existsSync(attempt)) return { notReached: `no fallback record after four failing starts (last output ${JSON.stringify(last)})` };
  const recorded = JSON.parse(readFileSync(attempt, "utf8")) as { result?: unknown };
  if (typeof recorded.result !== "string") return { notReached: "the fallback record has no result sentence" };
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  try { return { result: recorded.result, sharedAuto: readUpdateSettings().auto }; }
  finally { if (priorHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = priorHome; }
}

// The bootstrap keeps its own copy of the saved-choice rules, because it cannot load the shared reader before it hands
// off. This binds the two: for every file the cells save, the recorded sentence is the automatic one exactly when the
// shared reader turns automatic updates on.
const agreement: { readonly label: string; readonly sentence: string; readonly sharedAuto: boolean }[] = [];

function cell(label: string, saved: { readonly bytes: string; readonly mode: number } | undefined, expected: "automatic" | "manual"): void {
  let outcome: ReturnType<typeof recordedResult>;
  try { outcome = recordedResult(label, saved); }
  catch (error) { outcome = { notReached: `setup threw ${error instanceof Error ? error.message.split("\n")[0] : String(error)}` }; }
  if ("notReached" in outcome) { done(label, "NOT REACHED"); console.log(`  ${outcome.notReached}`); return; }
  const sentence = outcome.result.includes(AUTOMATIC) ? "automatic" : outcome.result.includes(MANUAL) ? "manual" : "other";
  agreement.push({ label, sentence, sharedAuto: outcome.sharedAuto });
  done(label, sentence === expected ? "PASS" : "FAIL");
  if (sentence !== expected) console.log(`  expected the ${expected} sentence, recorded the ${sentence} one`);
}

try {
  if (!existsSync(bootstrap)) {
    for (const label of [...LABELS, SAME_RULES]) done(label, "NOT REACHED");
    console.log("  bin/dist/cotal.js is not built");
  } else {
    const valid = JSON.stringify({ v: 1, auto: true, notify: true });
    cell("control saved auto on", { bytes: valid, mode: 0o600 }, "automatic");
    cell("damaged file", { bytes: "{not json", mode: 0o600 }, "manual");
    cell("no version", { bytes: JSON.stringify({ auto: true, notify: true }), mode: 0o600 }, "manual");
    cell("one choice missing", { bytes: JSON.stringify({ v: 1, notify: true }), mode: 0o600 }, "manual");
    cell("readable by others", { bytes: valid, mode: 0o644 }, "manual");
    cell("repeated name", { bytes: '{"v":1,"auto":false,"auto":true,"notify":true}', mode: 0o600 }, "manual");
    cell("unsupported version", { bytes: JSON.stringify({ v: 2, auto: true, notify: true }), mode: 0o600 }, "manual");
    if (agreement.length !== LABELS.length) {
      done(SAME_RULES, "NOT REACHED");
      console.log(`  ${LABELS.length - agreement.length} of the saved files gave no recorded sentence`);
    } else {
      const differ = agreement.filter(row => (row.sentence === "automatic") !== row.sharedAuto);
      done(SAME_RULES, differ.length === 0 ? "PASS" : "FAIL");
      for (const row of differ) console.log(`  ${row.label}: the bootstrap recorded the ${row.sentence} sentence, the shared reader says automatic ${row.sharedAuto ? "on" : "off"}`);
    }
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }

console.log(`execution fallback settings: ${passed} passed, ${failed} failed; ${notReached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || notReached > 0 ? 1 : 0);
