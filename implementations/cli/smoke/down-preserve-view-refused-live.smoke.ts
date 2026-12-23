/**
 * LIVE: `down --preserve-state` on a user-auth space whose sign-in exchange is refused during the cut (#12587).
 *
 * The cut reads the roster and the manager lease with the `deployer` view, and asks the auth service
 * for that view at each read. The first read comes before any effect. The second comes after the
 * manager is fenced and the delivery daemon is stopped, and the third after the manager is stopped.
 * Each refusal here is one exchange that the auth service does not answer, made by a preload in the
 * `down` child only (`fixtures/refuse-deployer-view.mjs`). Everything else is the real command
 * against a real `up --user-auth` stack and a real identity provider on loopback.
 *
 * Sandboxes COTAL_HOME and kills only its own children. Needs `nats-server` on PATH and a build.
 * Run: pnpm smoke:down-preserve-view-refused:live
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import "@cotal-ai/auth";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { readMaintenanceJournal, readPreservationPrepareIntent, resolveControlTarget } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { assertScratchHeld, makeScratch } from "../../../bin/smoke/_scratch.js";
import { cliControl } from "../src/lib/control.js";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const BIN = join(WT, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish } = createSuite();
const scratch = makeScratch("cotal-down-preserve-view-");
const home = mkdtempSync(join(scratch, "home-"));
const root = mkdtempSync(join(scratch, "root-"));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = configDir;
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
  ...smokeTelemetryOff, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1",
};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function cotal(args: string[], preload: string[] = [], extra: NodeJS.ProcessEnv = {}) {
  const options = { cwd: root, env: { ...env, ...extra }, encoding: "utf8" as const, timeout: 240_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const run = spawnSync(process.execPath, [...preload, BIN, ...args], options);
  return { status: run.status, out: `${run.stdout ?? ""}${run.stderr ?? ""}` };
}
/** The cut, with the deployer view answered `views` times and refused after that. */
function cut(views: number) {
  const trace = join(scratch, `deployer-views-${views}.txt`);
  const fixture = new URL("./fixtures/refuse-deployer-view.mjs", import.meta.url).href;
  const run = cotal(["down", "--preserve-state"], ["--import", fixture], { SMOKE_DEPLOYER_VIEWS: String(views), SMOKE_DEPLOYER_TRACE: trace });
  return { ...run, exchanges: existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").join() : "none" };
}

// The identity provider runs in its own process, so a blocking child of this one never waits on it.
const idp = spawn(join(WT, "node_modules", ".bin", "tsx"), [join(WT, "implementations", "auth", "smoke", "_live-user-auth-fixture.ts")], { cwd: root, env, stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: idp.stdout })[Symbol.asyncIterator]();
const answer = async (tag: string): Promise<Record<string, string>> => {
  for (;;) {
    const { value, done } = await answers.next();
    if (done) throw new Error(`the identity provider ended before ${tag}`);
    if (value.startsWith(`COTAL_LIVE_USER_AUTH_${tag} `)) return JSON.parse(value.slice(value.indexOf("{")));
    if (value.startsWith("COTAL_LIVE_USER_AUTH_ERROR ")) throw new Error(value);
  }
};

try {
  mkdirSync(join(root, ".cotal"), { recursive: true });
  assertScratchHeld(root, "down preserve view refusal fixture");
  process.chdir(root);
  const { deliveryUp } = await import("../src/lib/delivery-proc.js");
  const server = `nats://127.0.0.1:${await freePort()}`;
  const space = "preserve_view";

  const { idp: idpUrl } = await answer("READY");
  const up = cotal(["up", "--user-auth", "--idp", idpUrl!, "--detach", "--server", server, "--space", space]);
  check("control: the user-auth stack starts", up.status === 0, up.out);
  idp.stdin.write("login\n");
  const { sub } = await answer("LOGIN");
  const grant = cotal(["actor", "grant", "cli", "--sub", sub!, "--full", "--scope", "spawn,role:default,admin,supervise"]);
  check("control: the signed-in person is granted", grant.status === 0, grant.out);

  /** Whether the manager serves its own status. A fenced manager refuses it. */
  const manager = async (): Promise<string> => {
    try {
      const target = await resolveControlTarget({ space, server }, "control-caller-admin");
      const reply = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "any", 15_000);
      return reply.ok ? "answering" : reply.code ?? "no code";
    } catch (error) { return (error as Error).message; }
  };
  const state = async () => ({ manager: await manager(), delivery: deliveryUp(space, root) ? "running" : "stopped", prepareIntent: readPreservationPrepareIntent(root) === undefined ? "none" : "left", journal: readMaintenanceJournal(root)?.state ?? "none" });
  const whole = { manager: "answering", delivery: "running", prepareIntent: "none", journal: "none" };
  let before = await state();
  for (let i = 0; i < 60 && JSON.stringify(before) !== JSON.stringify(whole); i++) { await sleep(1_000); before = await state(); }
  check("control: the manager answers and delivery runs before the cut", JSON.stringify(before) === JSON.stringify(whole), before);

  const refusal = (out: string, code: string) => new RegExp(`Code:\\s+${code}\\n`).test(out) && out.includes("did not answer the exchange");
  const first = cut(0);
  check("a view refused at the first read is a DEPENDENCY_UNAVAILABLE refusal, exit 2", first.status === 2 && first.exchanges === "refused" && refusal(first.out, "DEPENDENCY_UNAVAILABLE"), first);
  const afterFirst = await state();
  check("…and the stack runs on as before", JSON.stringify(afterFirst) === JSON.stringify(whole), afterFirst);

  const second = cut(1);
  check("a view refused after the fence is the same refusal, exit 2", second.status === 2 && second.exchanges === "ok,refused" && refusal(second.out, "DEPENDENCY_UNAVAILABLE"), second);
  let afterSecond = await state();
  for (let i = 0; i < 20 && JSON.stringify(afterSecond) !== JSON.stringify(whole); i++) { await sleep(1_000); afterSecond = await state(); }
  check("…and the cut is undone: the manager answers, delivery runs and no prepare intent is left", JSON.stringify(afterSecond) === JSON.stringify(whole), afterSecond);

  const third = cut(2);
  check("a view refused after the manager stopped is a partial outcome, exit 4, that names the next step",
    third.status === 4 && third.exchanges === "ok,ok,refused" && refusal(third.out, "OPERATION_PARTIAL") && third.out.includes("run `cotal down --preserve-state` again"), third);
  check("…and the cut is kept as committed", readMaintenanceJournal(root)?.state === "cut-committed", readMaintenanceJournal(root)?.state);
  const retry = cotal(["down", "--preserve-state"]);
  check("the same command finishes the cut once the exchange answers", retry.status === 0 && readMaintenanceJournal(root)?.state === "ready", retry);
} finally {
  cotal(["down", "--yes"]);
  idp.stdin.end();
  idp.kill();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
finish();
