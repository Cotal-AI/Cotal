/**
 * LIVE e2e: an agent of a team that the Manager did not start is named with the Manager's reason, on a static-auth stack with
 * the Jcode stand-in as its agents' program. The Manager refuses it because the team has more agents than the Manager has slots.
 *
 *  A. A team whose agents all start: `cotal team show` names none as not started.
 *  B. The same team under a slot limit of one: `cotal ps` lacks the second agent, `cotal team show` names it with the reason,
 *     and the boot's receipt names that command.
 *  C. A saved Manager service takes over with the same launch and more slots. It starts both agents, and `cotal team show`
 *     names none as not started any more.
 *  D. A record that can't be read is said, with exit code 4.
 *
 * COTAL_HOME is sandboxed, the child environment carries no COTAL variable of the runner, and the stack is stopped here.
 * Needs `nats-server` on PATH. Run: pnpm smoke:team-not-started:live
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { shellPath } from "@cotal-ai/workspace";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "dist", "cotal.js");
const SERVER = `nats://127.0.0.1:${await freePort()}`, SPACE = `team-missing-${process.pid}`, LATER = "later-manager";
const base = mkdtempSync(join(tmpdir(), "cotal-team-missing-"));
const home = join(base, "home"), configDir = join(base, "xdg"), runtimeDir = join(base, "runtime"), project = join(base, "project"), bin = join(base, "bin");
// The product refuses a local-record store that is not private, so every folder here is 0700.
for (const dir of [home, configDir, runtimeDir, project, bin]) mkdirSync(dir, { mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: project, cotalHome: home, xdgConfigHome: configDir });
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !key.startsWith("COTAL_") && key !== "FORCE_COLOR") env[key] = value;
Object.assign(env, { HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, XDG_RUNTIME_DIR: runtimeDir, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_PROMPT: "1", PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
writeFileSync(join(bin, "jcode"), `#!/bin/sh\nexec ${shellPath(process.execPath)} ${shellPath(join(WT, "extensions", "connector-jcode", "smoke", "fake-jcode.mjs"))} "$@"\n`, { mode: 0o755 });

const { check, finish } = createSuite();
const cotal = (...args: string[]) => {
  const options = { cwd: project, env, encoding: "utf8" as const, timeout: 180_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const run = spawnSync(process.execPath, [CLI, ...args], options);
  return { status: run.status, stdout: run.stdout, out: `${run.stdout}${run.stderr}` };
};
type Run = ReturnType<typeof cotal>;
type Envelope = { completeness?: string; error?: { code?: string; message?: string }; warnings?: { code: string; message: string }[]; result?: Record<string, unknown> };
const envelope = (run: Run): Envelope | undefined => { try { return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "") as Envelope; } catch { return undefined; } };
/** The managed agents by name with their run, or undefined when `ps` could not read them all. */
const agents = (): Map<string, string> | undefined => {
  const read = envelope(cotal("ps", "--space", SPACE, "--json")), items = read?.result?.items;
  return read?.completeness === "complete" && Array.isArray(items) ? new Map(items.map((row: { name?: unknown; lifecycleUid?: unknown }) => [String(row.name), String(row.lifecycleUid)])) : undefined;
};
const names = (seen: Map<string, string> | undefined) => seen && [...seen.keys()].sort().join();
const shown = (id: string) => cotal("team", "show", id, "--space", SPACE, "--json");
const show = (id: string) => envelope(shown(id));
type Missing = { name: string; at: string; reason: string }[] | null | undefined;
const missing = (id: string) => show(id)?.result?.notStarted as Missing;
/** Read again until `done`, as the Manager starts its agents after the boot returned. Answers the last read. */
const until = async <T>(read: () => T, done: (value: T) => boolean): Promise<T> => {
  let seen = read();
  for (const end = Date.now() + 90_000; !done(seen) && Date.now() < end; seen = read()) await sleep(2_000);
  return seen;
};
/** Stop the stack. While an agent is still being started the Manager refuses, so it is asked again for a while. */
const stop = (...flags: string[]) => until(() => cotal("down", "--yes", ...flags, "--json"), (run) => !run.out.includes("LIFECYCLE_BLOCKED"));
const boot = () => { const run = cotal("team", "boot", "team.yaml", "--json"); return { run, id: String(envelope(run)?.result?.deploymentId) }; };

writeFileSync(join(project, "watch.md"), "---\nname: watch\nrole: observer\n---\nRespond only to test prompts.\n");
writeFileSync(join(project, "team.yaml"), `apiVersion: cotal/v1\nkind: Mesh\nspace: ${SPACE}\nbroker:\n  servers: ${SERVER}\nagent: jcode\nruntime: pty\nchannels:\n  lab:\n    description: The lab channel.\nagents:\n` +
  ["first", "second"].map((name) => `  ${name}:\n    persona: ./watch.md\n    model: gpt-6.2-sol\n`).join(""));

let up = false, later = false;
try {
  const connector = cotal("ext", "add", join(WT, "extensions", "connector-jcode")), created = cotal("space", "create", SPACE);
  if (connector.status !== 0 || created.status !== 0) throw new Error(`the sandbox was not prepared:\n${connector.out}\n${created.out}`);
  up = true;

  console.log("\nA. every agent starts");
  const whole = boot(), both = await until(agents, (seen) => names(seen) === "first,second");
  check("control: both agents of the team run", names(both) === "first,second", { boot: whole.run.out.slice(-900), both: names(both) });
  check("team show names none as not started", JSON.stringify(missing(whole.id)) === "[]", missing(whole.id));
  const limit = cotal("manager", "set", "--max-agents", "1", "--space", SPACE, "--json"), down = await stop("--with-agents");
  check("control: the Manager keeps one slot, and the stack is stopped", limit.status === 0 && down.status === 0, { limit: limit.out.slice(-600), down: down.out.slice(-600) });

  console.log("\nB. an agent the Manager refuses");
  const short = boot(), refused = await until(() => missing(short.id), (seen) => Array.isArray(seen) && seen.length > 0), one = agents();
  check("team show names the agent that was not started, when, and the Manager's reason",
    refused?.length === 1 && refused[0]!.name === "second" && !Number.isNaN(Date.parse(refused[0]!.at)) && /at capacity \(1 of 1 slots/.test(refused[0]!.reason) && names(one) === "first", { refused, running: names(one) });
  const text = cotal("team", "show", short.id, "--space", SPACE, "--plain").out;
  check("its text says so too, and names the command that lists what runs", /Not started/.test(text) && /second at \S+: at capacity/.test(text) && text.includes("requested agent second (not started)") && text.includes("requested agent first (allocation not checked)") && text.includes(`cotal ps --space ${SPACE}`), text.slice(-1800));
  const partial = `${envelope(short.run)?.error?.message ?? ""}`;
  check("the boot's receipt names the command that shows it", partial.includes(`\`cotal team show ${short.id} --space ${SPACE}\` names each agent that the manager did not start`), short.run.out.slice(-900));

  console.log("\nC. a later Manager with the same launch and more slots");
  const launch = join(project, ".cotal", "run", `${short.id}.json`), sha256 = createHash("sha256").update(readFileSync(launch)).digest("hex");
  const taken = [
    cotal("manager", "set", "--max-agents", "2", "--space", SPACE, "--json"),
    cotal("service", "stop", "stack-manager", "--space", SPACE, "--yes", "--json"),
    cotal("service", "add", LATER, "--preset", "manager", "--space", SPACE, "--root", project, "--server", SERVER, "--runtime", "pty", "--launch", launch, "--launch-sha256", sha256, "--json"),
    cotal("service", "start", LATER, "--space", SPACE, "--json"),
  ];
  later = true;
  const again = await until(agents, (seen) => names(seen) === "first,second"), after = await until(() => missing(short.id), (seen) => seen?.length === 0);
  check("both agents start, and team show names none as not started any more", taken.every((run) => run.status === 0) && names(again) === "first,second" && JSON.stringify(after) === "[]",
    { taken: taken.map((run) => run.out.slice(-500)), again: names(again), after });

  console.log("\nD. a record that can't be read");
  writeFileSync(join(project, ".cotal", "run", short.id, "starts.json"), "{", { mode: 0o600 });
  const run = shown(short.id), damaged = envelope(run);
  check("team show keeps the rest, says that the record can't be read and exits 4", run.status === 4 && damaged?.result?.deploymentId === short.id && damaged.result.notStarted === null && damaged.warnings?.some((row) => row.code === "DEPLOYMENT_RECORD_UNREADABLE") === true, damaged);
} finally {
  if (up) {
    // The later Manager runs the agents, so it stops them. Section C stopped the stack's own one,
    // and without it the stack's stop refuses `--with-agents`.
    if (later) cotal("service", "stop", LATER, "--space", SPACE, "--with-agents", "--yes", "--json");
    const down = await stop(...(later ? [] : ["--with-agents"]));
    check("the stack is stopped at the end", down.status === 0, down.out.slice(-900));
  }
  rmSync(base, { recursive: true, force: true });
}
finish();
