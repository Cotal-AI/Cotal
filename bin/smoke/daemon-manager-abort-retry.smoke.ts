/**
 * A lost rollback is retried on its own schedule, and only an update's transition keeps other spaces
 * from starting.
 *
 * The real `createHostedManagers` starts a real Manager child for a loopback participant space with
 * the stock auth service (the installed-service fixture). The Manager's own generation handler runs,
 * so an accepted prepare really fences it. Per-space switches in the child can drop the next
 * rollback it receives (no answer, as a lost reply), withhold the answer to the next prepare it carries
 * out, fail the parent `inspect` read, and send a stray rollback answer for an attempt that is not
 * current. No product code is replaced.
 *
 * (a) An update owner that is alive prepares, and the Manager accepts. The first rollback is lost.
 *     A start of another space is refused as a pending transition while that stands; the retried
 *     rollback reaches the Manager; once the owner's transition ends, the same start is no longer
 *     refused as pending.
 * (b) The paired local case: three failed health probes make the health check prepare. The Manager
 *     carries the prepare out, so it is fenced, but its answer is withheld, so the health check rolls
 *     back, and that rollback is lost. (A confirmed prepare makes the health check stop the Manager
 *     instead of rolling back.) While that rollback is kept, a background service hold is asked for
 *     and refused, because another operation is in progress. Afterwards a start of another space is
 *     not refused as pending, and the retried rollback reaches the Manager. Two cells before the hold
 *     are pins of behaviour the service already has: the health check's own attempt alone does not
 *     refuse other spaces, and the next health check retries its rollback.
 * (c) A guard for the retry: a rollback answer for an attempt that is not current leaves the current
 *     attempt in place, so the start of another space is still refused as pending. The answer is
 *     already matched by attempt id; the cell needs a kept update rollback, which only the retry
 *     clears afterwards, so it depends on (a).
 *
 * (d) The same hold while a start refreshes the space's applications. With no agent program installed, a
 *     start of a running Manager restarts it, through a prepare of its own; the answer to that prepare is
 *     withheld, so the refresh gives up after its ten second limit. The hold asked for meanwhile is
 *     refused, and once the refresh has ended a start of another space is not refused as pending.
 *
 * "Another space" is a second loopback participant space on the same broker. A cell that expects its
 * start to work asserts that its Manager starts and answers a status read; a cell that expects a
 * refusal asserts the pending-transition refusal.
 *
 * Run: pnpm smoke:daemon-manager-abort-retry   (build first)
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { globalConfigDir } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createHostedManagers } from "../daemon/manager.js";
import { processBirth } from "../daemon/lifetime.js";
import { withInstalledServiceSpaces } from "./fixtures/installed-service-manager.js";
import { refusedAsPending, startsAndAnswers, startsAndAnswersWithin } from "./fixtures/manager-start-check.js";
import { managerSwitches } from "./fixtures/manager-switches.js";

if (process.platform === "win32") skipSuite("daemon-manager-abort-retry: the loopback participant fixture runs on Linux and macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "manager-abort-retry-")));
const home = join(root, "home"), project = join(root, "project"), switchDir = join(root, "switches");
for (const dir of [home, project, switchDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const switches = managerSwitches(switchDir);
switches.install();
const owner = (tag: string) => JSON.stringify(["peer", process.getuid?.() ?? 0, process.pid, `${processBirth(process.pid)}`, tag]);
const waitFor = async (ok: () => boolean, ms: number) => { const end = performance.now() + ms; while (!ok() && performance.now() < end) await pause(200); return ok(); };

try {
  await withInstalledServiceSpaces("abort-retry", home, project, ["supervise", "spawn"], 2, async ([space, other]) => {
    // Only the system's own programs, so no agent program of this computer is found.
    process.env.PATH = ["/usr/bin", "/bin"].join(delimiter);
    const managers = createHostedManagers(home);
    const aborts = () => switches.aborts(space!);
    try {
      const started = await managers.start(space!);
      if (started.state !== "answering") throw new Error(`the fixture Manager did not answer: ${started.state} ${started.reason ?? ""}`);

      // (a) An update owner's transition.
      const update = owner("update");
      switches.set("drop-abort", space!);
      const prepared = await managers.prepareGenerationRestart(update).then(() => true, () => false);
      const before = aborts();
      const lost = await managers.abortGenerationRestart(update).then(() => false, () => true);
      check("(a) the update owner's prepare was accepted and its first rollback was lost", prepared && lost && aborts() === before + 1, { prepared, lost, aborts: aborts() });
      check("(a) while that transition stands, another space is refused as a pending transition", await refusedAsPending(managers, other!));
      check("(a) the retried rollback reaches the Manager while the owner is alive", await waitFor(() => aborts() > before + 1, 30_000), { aborts: aborts() });
      const reopened = await startsAndAnswersWithin(managers, other!, 60_000);
      check("(a) once the transition ends, another space's Manager starts and answers", reopened.ok, reopened.detail);

      // (c) A stray rollback answer for an attempt that is not current.
      switches.set("drop-abort", space!);
      await managers.prepareGenerationRestart(owner("update-2")).catch(() => {});
      await managers.abortGenerationRestart(owner("update-2")).catch(() => {});
      switches.set("stray", space!);
      await waitFor(() => !switches.pending("stray", space!), 5_000);
      check("(c) guard: a rollback answer for another attempt leaves the current one: another space is still refused as pending", await refusedAsPending(managers, other!));
      // Let the retry end the second transition before the local case.
      for (let i = 0; i < 150 && await refusedAsPending(managers, other!); i++) await pause(200);

      // (b) The health check's own transition.
      switches.set("drop-abort", space!);
      switches.set("quiet-prepare", space!);
      switches.set("fail-inspect", space!);
      const local = aborts();
      const misses: unknown[] = [];
      // Three probes about six seconds apart, then the ten second limit on the unanswered prepare. Each
      // sample dials the other space, so samples are two seconds apart to stay under the connect limit.
      for (let end = performance.now() + 60_000; aborts() === local && performance.now() < end;) {
        await pause(2000);
        const read = await startsAndAnswers(managers, other!);
        if (!read.ok) misses.push(read.detail);
      }
      switches.clear("fail-inspect", space!);
      check("(b) three failed health probes led to a prepare the Manager carried out without answering, and a rollback that was lost", aborts() > local && !switches.pending("quiet-prepare", space!), { aborts: aborts() });
      check("(b) pin: another space's Manager starts and answers throughout the health check's own attempt", misses.length === 0, misses.slice(0, 3));
      // Another operation while the health check's rollback is kept: the hold is refused and gives up.
      const held = await managers.holdServiceAdmission(owner("service-hold")).then(() => "held", (error: Error) => error.message);
      check("(b) a background service hold asked for while that rollback is kept is refused", held !== "held", { held });
      if (held === "held") await managers.abortGenerationRestart(owner("service-hold")).catch(() => {});
      const after = await startsAndAnswers(managers, other!);
      check("(b) after that refused hold, another space's Manager starts and answers", after.ok, after.detail);
      // The lost rollback fails after its ten second limit; the retry follows.
      for (let end = performance.now() + 60_000; aborts() < local + 2 && performance.now() < end;) await pause(200);
      check("(b) the health check's retried rollback reaches the Manager", aborts() >= local + 2, { aborts: aborts() });

      // (d) A refresh of the space's applications.
      const idle = await startsAndAnswersWithin(managers, space!, 60_000);
      switches.set("quiet-prepare", space!);
      const refresh = managers.start(space!).then(view => view.reason, (error: Error) => error.message);
      const asked = await waitFor(() => !switches.pending("quiet-prepare", space!), 9_000);
      const meanwhile = await managers.holdServiceAdmission(owner("service-hold-2")).then(() => "held", (error: Error) => error.message);
      if (meanwhile === "held") await managers.abortGenerationRestart(owner("service-hold-2")).catch(() => {});
      check("(d) a start refreshed the space's applications, and a background service hold asked for meanwhile is refused", idle.ok && asked && meanwhile !== "held", { idle, asked, meanwhile });
      const refreshed = await refresh;
      const freed = await startsAndAnswers(managers, other!);
      check("(d) once that refresh has ended, another space's Manager starts and answers", freed.ok, { refreshed, freed: freed.detail });
    } finally { await managers.close(); }
  }, home);
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
