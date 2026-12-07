import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const MAX_STARTS = 4096;
const SEARCH_MS = 90_000;
const BATCH_SIZE = 64;
const FIXTURE_MS = 15_000;
const censusScript = fileURLToPath(new URL("./windows-stop-process-census.ps1", import.meta.url));

// Every candidate is held by its IPC connection. Only the matching root starts a real child.
const rootScript = `
  const { spawn } = require('node:child_process');
  process.once('message', () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], {
      stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true,
    });
    child.stdin.on('error', () => {});
    child.once('spawn', () => {
      if (process.connected) process.send(child.pid);
      else child.stdin.end();
    });
    process.once('disconnect', () => child.stdin.end());
  });
`;

function census() {
  const report = JSON.parse(execFileSync(process.env.WINDOWS_STOP_SMOKE_PWSH ?? "pwsh.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-File", censusScript, "-ProbePid", String(process.pid),
  ], { encoding: "utf8", timeout: 30_000, windowsHide: true }));
  for (const state of [report.CallerDebugPrivilege, report.ProbeDebugPrivilege]) {
    assert.ok(state === "disabled" || state === "absent", `expected debug privilege off, got ${state}`);
  }
  assert.equal(report.Census.Source, "SystemProcessInformation");
  return report;
}

function start() {
  const child = spawn(process.execPath, ["-e", rootScript], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true,
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  const ready = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => resolve(child.pid));
  });
  return { child, closed, ready };
}

async function release({ child, closed }) {
  if (child.connected) child.disconnect();
  if (await Promise.race([closed.then(() => true), delay(FIXTURE_MS, false, { ref: false })])) return;
  // The ChildProcess retains the handle to this start. Never signal a census PID.
  child.kill();
  assert.ok(await Promise.race([closed.then(() => true), delay(FIXTURE_MS, false, { ref: false })]),
    `could not confirm fixture PID ${child.pid} exited`);
}

async function findRoot(targetIds) {
  const deadline = performance.now() + SEARCH_MS;
  let starts = 0;
  while (starts < MAX_STARTS && performance.now() < deadline) {
    const batch = [];
    let root;
    try {
      for (let i = 0; i < BATCH_SIZE && starts < MAX_STARTS && performance.now() < deadline; i++) {
        const fixture = start();
        batch.push(fixture);
        starts++;
        const pid = await fixture.ready;
        if (targetIds.includes(pid)) {
          root = fixture;
          return { root, pid, starts };
        }
      }
    } finally {
      const cleanups = await Promise.allSettled(batch.filter((fixture) => fixture !== root).map(release));
      const failed = cleanups.find((result) => result.status === "rejected");
      if (failed) {
        if (root) await release(root);
        throw failed.reason;
      }
    }
  }
  throw new Error(`not arranged: no target PID was assigned after ${starts} starts (bounds: ${MAX_STARTS} starts, ${SEARCH_MS / 1000}s)`);
}

async function realChild(root) {
  const ready = new Promise((resolve, reject) => {
    root.once("message", resolve);
    root.once("exit", () => reject(new Error("fixture root exited before reporting its child")));
    root.send("start", (error) => { if (error) reject(error); });
  });
  const pid = await Promise.race([ready, delay(FIXTURE_MS, undefined, { ref: false })]);
  assert.ok(Number.isInteger(pid) && pid > 0, "fixture root did not report its child PID");
  return pid;
}

async function run() {
  const { win32ProcessBinding } = await import("../packages/workspace/src/win32-process.ts");
  const native = win32ProcessBinding();
  const initial = census();
  const candidates = initial.Census.Rows.filter((row) => row.OpenError === 5 && row.CreateTime &&
    row.ParentPid > 0 && !row.ParentPidPresentAtSnapshot);
  const targetIds = [...new Set(candidates.map((row) => row.ParentPid))].sort((a, b) => a - b);
  console.log(JSON.stringify({ targetIds, callerDebugPrivilege: initial.CallerDebugPrivilege, probeDebugPrivilege: initial.ProbeDebugPrivilege, maxStarts: MAX_STARTS, searchSeconds: SEARCH_MS / 1000 }));
  assert.ok(targetIds.length, "not arranged: no denied process with a missing recorded parent");
  const { root, pid, starts } = await findRoot(targetIds);
  try {
    const childPid = await realChild(root.child);
    const rootBirth = native.creationToken(pid);
    const childBirth = native.creationToken(childPid);
    assert.ok(rootBirth && childBirth, "fixture creation times must be readable");
    const deniedRows = census().Census.Rows.filter((row) => row.OpenError === 5 && row.ParentPid === pid &&
      row.ParentCreateTime === rootBirth && row.OlderThanParent === true &&
      candidates.some((candidate) => candidate.Pid === row.Pid && candidate.CreateTime === row.CreateTime));
    console.log(JSON.stringify({ starts, root: { pid, birth: rootBirth }, child: { pid: childPid, birth: childBirth },
      denied: deniedRows.map(({ Pid, Name, CreateTime }) => ({ pid: Pid, name: Name, createTime: CreateTime })) }));
    assert.ok(deniedRows.length, "not arranged: the original denied row was no longer present, older and unopenable");
    const tree = native.processTree(pid, rootBirth);
    try {
      const actual = tree.map((member) => [member.pid, member.token]).sort(([a], [b]) => a - b);
      const expected = [[pid, rootBirth], [childPid, childBirth]].sort(([a], [b]) => a - b);
      assert.deepEqual(actual, expected);
    } finally {
      for (const member of tree) member.close();
    }
  } finally { await release(root); }
  console.log("PASS Windows stop captured only the root and its real child despite a denied stale parent PID");
}

if (process.platform !== "win32") console.log("SKIP Windows stale parent PID smoke requires Windows");
else await run();
