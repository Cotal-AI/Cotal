/** A local Manager process is skipped by the update's local census only when the service's own records bind it to
 *  the Manager the hosted census read: the unit identity names its pid and boot-scoped birth, and the cleanup record
 *  names the instance the service reported. A missing, unreadable or contradicted record is unresolved, never
 *  skipped by directory. Real records on disk, real processes. Linux only (processBirth and the unit records).
 *
 *  Run: pnpm smoke:update-hosted-coverage */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { spaceSegment } from "@cotal-ai/workspace";
import { processBirth } from "../daemon/lifetime.js";
import { writeManagerCleanup } from "../daemon/manager-cleanup.js";
import { hostedCoverage, UNCOVERED_MANAGER } from "../daemon/update-hosted-coverage.js";

if (process.platform !== "linux") skipSuite("update-hosted-coverage: the unit records and process births it binds are Linux records here");
const { check, finish } = createSuite();
const home = mkdtempSync(join(tmpdir(), "hosted-coverage-"));
const SPACE = "coverage-space", INSTANCE = "a".repeat(26), OTHER = "b".repeat(26);
const children: ReturnType<typeof spawn>[] = [];
const live = async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  children.push(child);
  await new Promise(resolve => setTimeout(resolve, 100));
  return { pid: child.pid!, birth: processBirth(child.pid!)! };
};
const writeUnit = (space: string, pid: number, birth: string, launchOverride?: string) => {
  const dir = join(home, "daemon", spaceSegment(space));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(32).toString("hex");
  writeFileSync(join(dir, "manager-unit.json"), JSON.stringify({ v: 1, nonce, version: "2.0.0" }), { mode: 0o600 });
  writeFileSync(join(dir, "manager-unit.json.pid"), JSON.stringify({ pid, birth, launch: launchOverride ?? createHash("sha256").update(nonce).digest("hex"), invocation: "i".repeat(32) }), { mode: 0o600 });
};
const writeCleanup = (space: string, instanceId: string) => writeManagerCleanup(home, { version: 1, space, provider: "cotal", root: join(home, "root"),
  storeIdentity: { kind: "fs", root: join(home, "root"), id: randomUUID() }, instanceId, phase: "hosted" } as never);
const row = (pid: number, instanceId = INSTANCE, space = SPACE) => ({ space, state: "starting" as const, restarts: 0, pid, instanceId });
const reset = () => rmSync(join(home, "daemon"), { recursive: true, force: true });

try {
  {
    const m = await live(); reset(); writeUnit(SPACE, m.pid, m.birth); writeCleanup(SPACE, INSTANCE);
    check("unit records and cleanup bind the process to the read row: covered", hostedCoverage(home, { hostedHandoff: true, managers: [row(m.pid)] })(m.pid) === "covered");
  }
  {
    const m = await live(); reset(); writeUnit(SPACE, m.pid, "another-birth"); writeCleanup(SPACE, INSTANCE);
    check("the same pid with another birth is unresolved", hostedCoverage(home, { hostedHandoff: true, managers: [row(m.pid)] })(m.pid) === "unresolved");
  }
  {
    const m = await live(); reset(); writeUnit(SPACE, m.pid, m.birth); writeCleanup(SPACE, OTHER);
    check("a cleanup record naming another instance is unresolved", hostedCoverage(home, { hostedHandoff: true, managers: [row(m.pid)] })(m.pid) === "unresolved");
  }
  {
    const m = await live(); reset(); writeUnit(SPACE, m.pid, m.birth, "0".repeat(64)); writeCleanup(SPACE, INSTANCE);
    check("an identity whose launch does not match its ticket is unresolved", hostedCoverage(home, { hostedHandoff: true, managers: [row(m.pid)] })(m.pid) === "unresolved");
  }
  {
    const m = await live(); const other = await live(); reset(); writeUnit(SPACE, other.pid, other.birth); writeCleanup(SPACE, INSTANCE);
    check("records naming another process do not cover this one", hostedCoverage(home, { hostedHandoff: true, managers: [row(other.pid)] })(m.pid) !== "covered");
  }
  {
    const m = await live(); reset(); writeCleanup(SPACE, INSTANCE);
    check("a native service whose unit record was removed is unresolved, not skipped by directory", hostedCoverage(home, { hostedHandoff: true, managers: [row(m.pid)] })(m.pid) === "unresolved");
  }
  {
    const m = await live(); reset();
    check("a service with no unit records (in-process children) keeps the named directory limit", hostedCoverage(home, { managers: [row(m.pid)] })(m.pid) === "no-records");
  }
  {
    const m = await live(); reset(); writeUnit(SPACE, m.pid, m.birth); writeCleanup(SPACE, INSTANCE);
    const covered = hostedCoverage(home, { hostedHandoff: true, managers: [row(m.pid)] });
    children.find(child => child.pid === m.pid)!.kill("SIGKILL");
    await new Promise(resolve => setTimeout(resolve, 200));
    check("a process that ended after the read is not covered by its old record", covered(m.pid) !== "covered");
  }
  check("the refusal is the reviewer's sentence", UNCOVERED_MANAGER(42) === "The update cannot verify that Manager PID 42 is covered by the hosted Manager check. It may have running agents.");
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(home, { recursive: true, force: true });
}
finish();
