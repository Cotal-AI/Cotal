/**
 * LIVE: the seats outside custody that `cotal doctor auth` and `cotal manager seats` list, against a real
 * Manager (`pnpm smoke:seats-outside-custody:live`). The broker-free half is
 * `packages/workspace/smoke/seats-outside-custody.smoke.ts`.
 *
 *  1. The running Manager of a static space answers, beside a registered folder whose Manager record is
 *     damaged and one that holds two different records. Both commands print an unknown line for those two,
 *     no line for the healthy space, and leave every record byte for byte where it was.
 *  2. The folder records another instance than the one that runs. A request to the space is answered by the
 *     running one, and the list says unknown, because the recorded Manager did not answer.
 *  3. The record lies where an older release kept it. The Manager is found, the record stays there and
 *     no copy is made at its current place.
 *
 * Sandboxes COTAL_HOME under a scratch base and stops only its own stack. Needs `nats-server` on PATH.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { authDir, recordMesh, resolveControlTarget, spaceKey, spaceSegment } from "@cotal-ai/workspace";
import { askManager, readLocalManagerStatuses, seatsOutsideCustodyLines } from "@cotal-ai/workspace/control";
import { assertSmokeSandboxDown, createSuite, freePort, makeSeatRoot, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { assertScratchHeld, makeScratch } from "../../../bin/smoke/_scratch.js";
import { cliControl } from "../src/lib/control.js";

const scratch = makeScratch("cotal-seats-outside-live-");
const home = mkdtempSync(join(scratch, "home-")), root = mkdtempSync(join(scratch, "root-"));
const configDir = join(home, "xdg"), seatRoot = makeSeatRoot("cotal-seats-live-");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
process.env.COTAL_HOME = home;
const repo = resolvePath(import.meta.dirname, "..", "..", "..");

/** The ambient environment without a `COTAL_` key, then this smoke's own sandbox. */
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_SEAT_ROOT: seatRoot,
};
const run = (...args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 240_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(join(repo, "node_modules", ".bin", "tsx"), [join(repo, "bin", "cotal.ts"), ...args], options);
};
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
const suite = createSuite();
const SPACE = "seats_alpha";
const current = (folder: string, space: string) => join(folder, ".cotal", spaceSegment(space), "manager-instance.json");
const older = (folder: string, space: string) => join(authDir(folder), `manager-instance.${spaceKey(space)}.json`);
const put = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file, text, { mode: 0o600 }); return file; };
const own = async () => (await readLocalManagerStatuses()).find((row) => row.space === SPACE);
const scopeOf = (row: Awaited<ReturnType<typeof own>>) => (row?.status?.stopImpact as { agentScope?: unknown } | undefined)?.agentScope;

try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "seats outside custody fixture");
  process.chdir(root);
  const server = `nats://127.0.0.1:${await freePort()}`;
  const boot = run("up", "--detach", "--server", server, "--space", SPACE);
  suite.check("the static stack starts", boot.status === 0, { status: boot.status });
  let first = await own();
  for (let i = 0; i < 30 && first?.status === undefined; i++) { await wait(2_000); first = await own(); }
  suite.check("its Manager answers with the whole stop impact", scopeOf(first) === "manager", { scope: scopeOf(first) });

  const liveRecord = current(root, SPACE), liveText = readFileSync(liveRecord, "utf8");
  const live = JSON.parse(liveText) as { instanceId: string };
  const another = JSON.stringify({ ...live, instanceId: `${live.instanceId.slice(0, -4)}${live.instanceId.endsWith("aaaa") ? "bbbb" : "aaaa"}` });
  const peer = (space: string) => {
    const folder = join(scratch, space);
    recordMesh({ space, server: "nats://127.0.0.1:1", root: folder, mode: "open", ts: new Date().toISOString() });
    return folder;
  };
  const damaged = peer("damaged"), two = peer("two");
  const records = [put(current(damaged, "damaged"), '{"instanceId":'), put(current(two, "two"), liveText), put(older(two, "two"), another), liveRecord];
  const texts = records.map((file) => readFileSync(file, "utf8"));
  const expected = [`damaged: Seats outside custody: unknown. The Manager record in ${damaged} could not be read.`, `two: Seats outside custody: unknown. The Manager record in ${two} could not be read.`];
  for (const args of [["doctor", "auth"], ["manager", "seats"]]) {
    const done = run(...args, "--json");
    let listed: string[] | undefined;
    try { listed = (JSON.parse(done.stdout) as { result: { outsideCustody: string[] } }).result.outsideCustody; } catch { /* reported below */ }
    suite.check(`${args.join(" ")} lists the two damaged folders as unknown and nothing for the Manager that answers`,
      JSON.stringify([...listed ?? []].sort()) === JSON.stringify(expected), { status: done.status, lines: listed?.length });
  }
  suite.check("the four records stay as they were, and none appears at another place",
    records.every((file, index) => readFileSync(file, "utf8") === texts[index]) && !existsSync(older(damaged, "damaged")) && !existsSync(older(root, SPACE)));

  writeFileSync(liveRecord, another);
  const target = await resolveControlTarget({ space: SPACE, server }, "control-caller-privileged", undefined, { onRefusal: "throw", readOnly: true });
  const anyone = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "owner", 10_000);
  suite.check("control: a request to the space is answered by the running Manager", anyone.ok === true && anyone.managerInstanceId === live.instanceId, { ok: anyone.ok });
  const other = await own();
  suite.check("the recorded Manager does not run, so the space is unknown",
    other !== undefined && seatsOutsideCustodyLines([other]).join() === `${SPACE}: Seats outside custody: unknown. The Manager did not answer.`, { answered: other?.status !== undefined });
  writeFileSync(liveRecord, liveText);

  renameSync(liveRecord, older(root, SPACE));
  const moved = await own();
  suite.check("a record at its older place finds the Manager, stays there and is not copied",
    scopeOf(moved) === "manager" && !existsSync(liveRecord) && readFileSync(older(root, SPACE), "utf8") === liveText, { scope: scopeOf(moved), copied: existsSync(liveRecord) });
  renameSync(older(root, SPACE), liveRecord);
} finally {
  try { run("down", "--yes"); } catch { /* the pids below are stopped either way */ }
  await wait(500);
  for (const name of readdirSync(join(root, ".cotal")).filter((entry) => /^(nats|manager|delivery)\.([^.]+\.)?pid$/.test(entry))) {
    const pid = Number.parseInt(readFileSync(join(root, ".cotal", name), "utf8").trim(), 10);
    if (Number.isInteger(pid) && pid > 0) try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  process.chdir(repo);
  for (const folder of [scratch, seatRoot]) rmSync(folder, { recursive: true, force: true });
}
suite.finish();
