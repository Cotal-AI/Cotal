import { strict as assert } from "node:assert";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

const run = (file: string, ...args: string[]) => spawnSync(file, args, { encoding: "utf8", timeout: 10_000 });
const launchctl = (...args: string[]) => run("/bin/launchctl", ...args);
const xml = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const version = (controls: string) => /pidversion=(\d+)/.exec(controls)?.[1];

async function job(helper: string, root: string, domain: string, index: number) {
  const label = `ai.cotal.coalition-probe.${process.pid}.${index}`;
  const plist = join(root, `${label}.plist`);
  const ready = join(root, `${label}.ready`);
  const target = `${domain}/${label}`;
  writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${[helper, "report", ready].map((s) => `<string>${xml(s)}</string>`).join("")}</array>
<key>AbandonProcessGroup</key><true/>
</dict></plist>`, { mode: 0o600 });
  const registered = launchctl("bootstrap", domain, plist);
  console.log(`bootstrap ${domain.split("/")[0]}: ${registered.status} ${registered.stderr.trim()}`);
  if (registered.status !== 0) return;
  const children: { pid: string; version: string }[] = [];
  let resource: string | undefined;
  try {
    assert.equal(existsSync(ready), false, "registration does not run the job");
    const started = launchctl("kickstart", target);
    assert.equal(started.status, 0, started.stderr);
    let response: string[] = [];
    for (let i = 0; i < 80 && response.length !== 4; i++) {
      await sleep(100);
      if (existsSync(ready)) response = readFileSync(ready, "utf8").trim().split(" ");
    }
    const pids = [response[0]!, response[1]!, response[3]!];
    console.log(`keychain via ${domain.split("/")[0]}: ${response[2]}`);
    assert.ok(pids.every((pid) => /^\d+$/.test(pid)), "launchd job reported all three PIDs");
    const pair = run(helper, ...pids).stdout.trim();
    console.log(`job, setsid child, posix_spawn child: ${pair.replaceAll("\n", " | ")}`);
    const controls = run(helper, "controls", pids[0]!).stdout.trim();
    console.log(controls);
    resource = /resource=(\d+)/.exec(controls)?.[1];
    for (const pid of pids.slice(1)) {
      const childVersion = version(run(helper, "controls", pid).stdout);
      if (childVersion) children.push({ pid, version: childVersion });
    }
    const killed = launchctl("kill", "SIGKILL", target);
    console.log(`launchctl kill: ${killed.status} ${killed.stderr.trim()}`);
    await sleep(300);
    console.log(`after launcher death: ${run(helper, ...pids).stdout.trim().replaceAll("\n", " | ")}`);
    console.log(run(helper, "controls", pids[1]!).stdout.trim());
    const removed = launchctl("bootout", target);
    console.log(`bootout: ${removed.status} ${removed.stderr.trim()}`);
    console.log(`after bootout: ${run(helper, ...pids).stdout.trim().replaceAll("\n", " | ")}`);
  } finally {
    launchctl("bootout", target);
    for (const child of children) run(helper, "controls", child.pid, child.version);
    if (resource) console.log(`closed resource coalition: ${run(helper, "usage", resource).stdout.trim()}`);
  }
}

export async function inspectDarwinCoalitions() {
  const root = mkdtempSync(join(tmpdir(), "darwin-coalition-probe-"));
  try {
    const helper = join(root, "coalition-probe");
    const build = run("/usr/bin/cc", "-Wall", "-Wextra", "-o", helper, fileURLToPath(new URL("darwin-coalition-probe.c", import.meta.url)));
    assert.equal(build.status, 0, build.stderr);
    console.log("pid unique-size error coalition-size error unique parent-unique resource jetsam responsible-pid");
    console.log(`direct: ${run(helper, String(process.pid), "1").stdout.trim().replaceAll("\n", " | ")}`);
    console.log(run(helper, "durability", root).stdout.trim());
    console.log(`keychain direct: ${run(helper, "keychain").stdout.trim()}`);
    const direct = spawn("/bin/sleep", ["20"], { stdio: "ignore" });
    try {
      const state = run(helper, "controls", String(direct.pid)).stdout.trim();
      const pin = version(state);
      console.log(pin ? run(helper, "controls", String(direct.pid), pin).stdout.trim() : state);
    }
    finally { direct.kill(); }
    console.log(`census: ${run(helper, "census").stdout.trim()}`);
    const uid = process.getuid!();
    for (const [i, domain] of [`gui/${uid}`, `user/${uid}`].entries()) {
      console.log(`${domain.split("/")[0]} domain status: ${launchctl("print", domain).status}`);
      await job(helper, root, domain, i);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.platform !== "darwin") skipSuite("launchd coalitions require macOS");
  await inspectDarwinCoalitions();
  emitSentinel({ passed: 1, failed: 0 });
}
