/**
 * The OpenCode plugin folder `cotal setup` and `cotal update` write for chats the person opens
 * (setup.ts), driven with NO write reporter, as `cotal update`'s refresh calls it. Runs the built
 * package, because setup reads the plugin bundle beside its own built file, in a disposable
 * COTAL_HOME.
 *
 *  (a) loaded: a refresh writes `next/` and leaves `current/` byte for byte as it was;
 *  (b) not loaded: a refresh writes `current/` and `index.js`;
 *  (c) a cold install with no reporter writes `current/` and `index.js`;
 *  (d) the entry promotes a staged `next/` on OpenCode's next start.
 *
 * Run: pnpm smoke:opencode-plugin-refresh
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSuite } from "@cotal-ai/smoke-kit";
import { promote } from "../src/personal-loader.js";

const { check, finish } = createSuite();
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const home = mkdtempSync(join(tmpdir(), "cotal-opencode-refresh-"));
process.env.COTAL_HOME = home;
const dir = join(home, "opencode-plugin");
const CLI = [process.execPath, "/opt/cotal/cotal.js"];

const built = resolve("extensions/connector-opencode/dist/index.js");
const { opencodeSetupProvider: provider } = await import(pathToFileURL(built).href) as typeof import("../src/setup.js");
const install = (cotal = CLI) => provider.connector!.run({ cotal });
const refresh = (cotal = CLI) => provider.refresh!.run({ cotal });
const snapshot = (sub: string): Map<string, string> => {
  const root = join(dir, sub);
  if (!existsSync(root)) return new Map();
  return new Map(readdirSync(root).sort().map((f) => [f, readFileSync(join(root, f)).toString("base64")]));
};
const same = (a: Map<string, string>, b: Map<string, string>) => a.size === b.size && [...a].every(([k, v]) => b.get(k) === v);
/** A live pid in the lease: this process, so the refresh treats the plugin as loaded. */
const lease = (pid: number) => writeFileSync(join(dir, "loaded.json"), `${JSON.stringify({ pid })}\n`);
/** A pid that is gone: past the kernel's pid range, so `kill(pid, 0)` answers ESRCH. */
const GONE = 4_194_304 + 1;

try {
  // (c) a cold install, with no reporter.
  await install();
  check("(c) a cold install with no reporter writes current/ with the plugin, its CLI record and release",
    ["plugin.js", "cli.json", "release", "docs-index.bin", "docs-bundle.bin"].every((f) => existsSync(join(dir, "current", f))), [...snapshot("current").keys()]);
  check("(c) ...and the entry index.js", existsSync(join(dir, "index.js")));

  // A refresh for another CLI changes the folder's bytes, as a `cotal update` does.
  const NEXT_CLI = [process.execPath, "/opt/cotal-next/cotal.js"];

  // (a) loaded: next/ is written, current/ is left as it was.
  lease(process.pid);
  const before = snapshot("current");
  const entryBefore = readFileSync(join(dir, "index.js"));
  const staged = await refresh(NEXT_CLI);
  check("(a) a loaded plugin's refresh answers that the update is staged", /staged in/.test(String(staged)), staged);
  check("(a) ...and next/ exists with the new CLI record", existsSync(join(dir, "next", "release")) && readFileSync(join(dir, "next", "cli.json"), "utf8").includes("/opt/cotal-next/"), [...snapshot("next").keys()]);
  check("(a) ...and current/ and index.js are byte for byte as they were", same(before, snapshot("current")) && readFileSync(join(dir, "index.js")).equals(entryBefore));

  // (d) the next start promotes next/.
  promote(dir);
  check("(d) the next start promotes the staged plugin into current/ and clears next/",
    readFileSync(join(dir, "current", "cli.json"), "utf8").includes("/opt/cotal-next/") && !existsSync(join(dir, "next")));

  // (b) not loaded: current/ and index.js are written now.
  lease(GONE);
  rmSync(join(dir, "index.js"));
  const third = [process.execPath, "/opt/cotal-third/cotal.js"];
  await refresh(third);
  check("(b) a refresh with no OpenCode holding the plugin writes current/ now",
    readFileSync(join(dir, "current", "cli.json"), "utf8").includes("/opt/cotal-third/") && !existsSync(join(dir, "next")));
  check("(b) ...and writes index.js", existsSync(join(dir, "index.js")));
} finally {
  rmSync(home, { recursive: true, force: true });
}
finish();
