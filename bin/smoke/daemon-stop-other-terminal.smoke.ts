/**
 * `cotal daemon stop` in a terminal that doesn't reach the running service: another `XDG_RUNTIME_DIR`, another `HOME`, or both.
 * Such a terminal can't read which agents run, so stop says that and asks, and the answer "no" stops nothing. At the end the line
 * that `cotal daemon install` names under another `HOME` is typed in bash. It has to end that service and make an install work.
 *
 * It sets up the background service of the account that runs it. So it needs --real-systemd, a systemd user manager and a
 * disposable account without Cotal, and it removes the service and Cotal's home folder again.
 *
 * Run: pnpm smoke:daemon-stop-other-terminal --real-systemd
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { ptySpawn } from "../../implementations/cli/smoke/_console-pty.js";

assert.equal(process.platform, "linux", "this smoke requires Linux systemd");
assert.ok(process.argv.includes("--real-systemd"), "explicitly pass --real-systemd in a disposable account with a systemd user manager");

const { check, finish } = createSuite();
const UNIT = "cotal-daemon.service", UNREAD = "Cotal could not read which agents are running; any that are stop with the background service.";
const home = realpathSync(userInfo().homedir), cotalHome = join(home, ".cotal"), receiptAt = (folder: string) => join(folder, ".cotal", "daemon", "service-unit.json");
const systemctl = (...args: string[]) => spawnSync("/usr/bin/systemctl", ["--user", "--no-ask-password", "--no-pager", ...args], { encoding: "utf8", timeout: 20_000 });
const unit = (property: string) => systemctl("show", UNIT, `--property=${property}`, "--value").stdout.trim();
assert.equal(unit("LoadState"), "not-found", "this account already has a Cotal background service, or no systemd user manager answers");
assert.ok(!existsSync(cotalHome), `${cotalHome} is there; use an account without Cotal`);

process.umask(0o077);
const scratch = realpathSync(mkdtempSync(join(home, ".cotal-other-terminal-")));
const bin = join(scratch, "bin"), node = join(bin, "node"), other = join(scratch, "home"), runtime = join(scratch, "run");
for (const folder of [bin, other, join(other, ".cotal"), join(other, ".cotal", "daemon"), runtime]) mkdirSync(folder, { mode: 0o700 });
// A service only takes a Node.js that no other account can change.
copyFileSync(process.execPath, node);
chmodSync(node, 0o755);
writeFileSync(join(bin, "cotal"), `#!/bin/sh\nexec "${node}" "${fileURLToPath(new URL("../dist/cotal.js", import.meta.url))}" "$@"\n`, { mode: 0o755 });
const env: Record<string, string> = {
  ...Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && !/^(?:COTAL_|NODE_|XDG_(?:CONFIG|STATE|DATA|CACHE)_HOME$)/.test(entry[0]))),
  HOME: home, PATH: `${bin}:/usr/bin:/bin`, NO_COLOR: "1", ...smokeTelemetryOff,
};
const cotal = (args: string[], more: Record<string, string> = {}) => {
  const child = spawnSync(join(bin, "cotal"), ["daemon", ...args], { cwd: scratch, env: { ...env, ...more }, encoding: "utf8", timeout: 120_000 });
  let doc: { outcome?: string; error?: { remedy?: string } } | undefined;
  try { doc = JSON.parse(child.stdout); } catch { /* the check shows the text */ }
  return { status: child.status, doc, text: `${child.stdout}${child.stderr}` };
};
const plain = (text: string) => text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replaceAll("\r", "");

/** Runs `lines` one after the other in a bash of its own and gives `answer` to each question. */
async function terminal(lines: string[], answer: string, more: Record<string, string>): Promise<{ text: string; codes: number[]; asked: number }> {
  let text = "", asked = 0, seen = 0;
  const codes: number[] = [];
  const pty = ptySpawn("/bin/bash", ["--noprofile", "--norc", "-i"], { name: "xterm-256color", cols: 400, rows: 50, cwd: scratch, env: { ...env, ...more, PS1: "$ ", HISTFILE: "/dev/null" } });
  pty.onData((data) => {
    text += data;
    const at = plain(text).indexOf("[y/N]", seen);
    if (at < 0) return;
    seen = at + 5;
    asked++;
    pty.write(`${answer}\r`);
  });
  const until = async (done: () => boolean) => {
    for (const end = Date.now() + 120_000; !done(); await delay(100)) assert.ok(Date.now() < end, `the terminal did not go on: ${plain(text).slice(-1500)}`);
  };
  try {
    for (const [index, line] of lines.entries()) {
      // The next words are typed only at a prompt. Earlier ones would answer the program's question.
      const from = plain(text).length;
      if (index === 0) await until(() => plain(text).endsWith("$ "));
      const start = index === 0 ? plain(text).length : from;
      pty.write(`${line}\r`);
      await until(() => { const got = plain(text).slice(start); return got.includes("\n") && got.endsWith("$ "); });
      const mark = plain(text).length;
      pty.write(`echo ended-${index}-$?\r`);
      const code = () => new RegExp(`^ended-${index}-(\\d+)$`, "m").exec(plain(text).slice(mark))?.[1];
      await until(() => code() !== undefined && plain(text).endsWith("$ "));
      codes.push(Number(code()));
    }
  } finally { pty.kill(); }
  return { text: plain(text), codes, asked };
}

try {
  const installed = cotal(["install", "--json"]);
  assert.equal(installed.doc?.outcome, "ok", installed.text);
  for (const end = Date.now() + 60_000; cotal(["status", "--json"]).doc?.outcome !== "ok"; await delay(500)) assert.ok(Date.now() < end, "the service does not answer");
  const pid = unit("MainPID");
  const runs = () => unit("ActiveState") === "active" && unit("MainPID") === pid;
  check("the account's own service runs", Number(pid) > 0 && runs(), pid);

  const kept = async (where: string, more: Record<string, string>) => {
    const said = await terminal(["cotal daemon stop"], "n", more);
    check(`${where}: stop says that it could not read the agents, and asks`, said.asked === 1 && said.text.includes(UNREAD), said);
    check(`${where}: the answer "no" leaves the service running`, said.codes[0] === 0 && said.text.includes("Nothing was stopped.") && runs(), said);
    const unasked = cotal(["stop", "--json"], more);
    check(`${where}: without a terminal it stops nothing and names --yes`, unasked.status === 1 && unasked.text.includes(UNREAD) && unasked.text.includes("--yes") && runs(), unasked);
  };
  await kept("another XDG_RUNTIME_DIR", { XDG_RUNTIME_DIR: runtime });
  // As older versions left it: the service of the account, and its record in the terminal's other home.
  renameSync(receiptAt(home), receiptAt(other));
  await kept("another HOME", { HOME: other });
  await kept("another HOME and XDG_RUNTIME_DIR", { HOME: other, XDG_RUNTIME_DIR: runtime });

  const line = cotal(["install", "--json"], { HOME: other }).doc?.error?.remedy ?? "";
  check("install under another HOME names stop, uninstall and HOME in this order", line === `cotal daemon stop && cotal daemon uninstall; export HOME=${home}`, line);
  const followed = await terminal([line, "cotal daemon install"], "y", { HOME: other });
  check("that line asks, ends the old service and removes its record", followed.asked >= 1 && followed.codes[0] === 0 && !existsSync(receiptAt(other)), followed);
  check("install works in that terminal afterwards", followed.codes[1] === 0 && existsSync(receiptAt(home)) && unit("ActiveState") === "active" && unit("MainPID") !== pid, followed);
} finally {
  for (const folder of [other, home]) if (existsSync(receiptAt(folder))) cotal(["uninstall", "--yes", "--json"], { HOME: folder });
  const gone = unit("LoadState") === "not-found";
  check("nothing of the service is left", gone, unit("LoadState"));
  rmSync(scratch, { recursive: true, force: true });
  if (gone) rmSync(cotalHome, { recursive: true, force: true });
}
finish();
