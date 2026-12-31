/**
 * How a hosted Manager reads the account's application PATH from Bash as the login shell: a quick one answers at once, a slow one is read
 * once however many ask, and what it says follows, one that breaks gives none and says why, one that never ends is given up, and none
 * outlives the process that asked.
 *
 * Run: pnpm smoke:account-path-read
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os, { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";

const bash = ["/bin/bash", "/usr/bin/bash"].find(existsSync);
if (process.platform === "win32" || !bash) skipSuite("the login shell these cells read is Bash");
const { check, finish } = createSuite();
const home = realpathSync(mkdtempSync(join(tmpdir(), "account-path-"))), added = join(home, "login-bin"), pids = join(home, "login.pids");
mkdirSync(added, { mode: 0o700 });
process.env.PATH = (process.env.PATH ?? "").split(":").filter(isAbsolute).join(":");
process.env.HOME = home;
const real = os.userInfo;
os.userInfo = ((options?: { encoding: BufferEncoding }) => ({ ...real(options), shell: bash })) as typeof os.userInfo;
syncBuiltinESMExports();
const { accountApplicationPath } = await import("../daemon/desktop-path.js");
/** Every login shell writes down its number, does `text` and then names one more folder. */
const profile = (text: string) => { rmSync(pids, { force: true }); writeFileSync(join(home, ".bash_profile"), `printf '%s\n' "$$" >> "${pids}"\n${text}\nexport PATH="${added}:$PATH"\n`); };
const shells = () => existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n") : [];
const runs = (pid: string) => { try { process.kill(Number(pid), 0); return spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).stdout.trim().startsWith("Z") ? false : true; } catch { return false; } };
const ended = async (all: string[]) => { for (let i = 0; i < 100 && all.some(runs); i++) await new Promise(resolve => setTimeout(resolve, 20)); return !all.some(runs); };
const names = (read: object) => "path" in read && String(read.path).split(":").includes(added);

try {
  profile(":");
  check("a quick login shell gives its PATH at once", names(await accountApplicationPath()));

  profile("sleep 3");
  const from = Date.now(), [one, two] = await Promise.all([accountApplicationPath(), accountApplicationPath()]), took = Date.now() - from;
  check("a slow one holds a status up for no longer than 1.5 seconds", took < 2_400 && "unavailableReason" in one && /took longer than 1\.5 seconds/.test(one.unavailableReason), { took, one });
  const [whole, same] = [await ("rest" in one ? one.rest : undefined), await ("rest" in two ? two.rest : undefined)];
  check("what it says follows, for everybody who asked", !!whole && names(whole) && whole === same, { whole, same });
  check("two questions start one login shell", shells().length === 1, shells());

  for (const [what, text, reason] of [
    ["ends with an error", "exit 7", /the login shell exited with status 7\./],
    ["starts another program instead", "exec true", /the read failed\./],
    ["prints more than 64 KiB", "head -c 70000 /dev/zero | tr '\\0' x", /the login shell printed more than 64 KiB while starting\./],
  ] as const) {
    profile(text);
    const quick = await accountApplicationPath();
    check(`one that ${what} gives no PATH and says why`, "unavailableReason" in quick && reason.test(quick.unavailableReason) && !quick.rest, quick);
    profile(`sleep 2\n${text}`);
    const slow = await accountApplicationPath(), last = await ("rest" in slow ? slow.rest : undefined);
    check(`and so does a slow one that ${what}`, !!last && "unavailableReason" in last && reason.test(last.unavailableReason) && !last.rest && shells().length === 1, { slow, last });
  }

  profile("sleep 317");
  const hung = await accountApplicationPath(), since = Date.now(), end = await ("rest" in hung ? hung.rest : undefined);
  check("one that never ends is given up after 10 seconds", !!end && "unavailableReason" in end && /timed out after 10 seconds/.test(end.unavailableReason) && !end.rest && Date.now() - since < 12_000, end);
  check("and it is ended", shells().length === 1 && await ended(shells()), shells());

  rmSync(pids, { force: true });
  const asks = `import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; const real = os.userInfo; os.userInfo = options => ({ ...real(options), shell: ${JSON.stringify(bash)} }); syncBuiltinESMExports();
    const { accountApplicationPath } = await import(${JSON.stringify(new URL("../daemon/desktop-path.ts", import.meta.url).href)}); await accountApplicationPath(); process.exit(0);`;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", asks], { cwd: join(import.meta.dirname, ".."), env: process.env, encoding: "utf8", timeout: 60_000 });
  check("a process that ends while the shell is still read leaves no shell behind", child.status === 0 && shells().length === 1 && await ended(shells()), { status: child.status, stderr: child.stderr.slice(-600), shells: shells() });
} finally {
  for (const pid of shells()) if (runs(pid)) process.kill(Number(pid), "SIGKILL");
  os.userInfo = real;
  syncBuiltinESMExports();
  rmSync(home, { recursive: true, force: true });
}
finish();
