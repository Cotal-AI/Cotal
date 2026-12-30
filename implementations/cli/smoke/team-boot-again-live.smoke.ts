/**
 * LIVE e2e: a team that `cotal team boot` started is stopped and started again from its file, on a static-auth stack with
 * the Jcode stand-in as its agents' program.
 *
 *  A. A second boot while the stack runs starts nothing.
 *  B. After a stop that left no record that the agents ended, a boot refuses and names the two commands that help.
 *  C. After a stop that ended the agents, `cotal down` with or without `--with-agents`, a boot of the same file starts the
 *     stopped stack and a new run of the agent. Of two such boots at the same moment, one starts it.
 *  D. After a stop that left an agent asleep a boot refuses. Once that agent is ended, the team starts with one of it.
 *  E. A changed team file or persona, a boot that left no record of its files, and a file at another path do not start by
 *     themselves. With `--yes` the changed files start the team they describe now.
 *  F. An agent in tmux goes on running after a plain `cotal down`, and a boot refuses. The two commands it names take that
 *     agent back and end it. A runtime that gives its agents no reference leaves no record of such an agent. A boot refuses
 *     then too, names the agent, and after each later stop still asks.
 *  G. An agent in a tab of cmux, Orca or Herdr is taken back and ended like one in tmux, also after the app was started
 *     again and by a Manager of the built-in runtime. cmux and Orca are stand-ins here. Herdr is the real program, and
 *     where it is not on PATH its checks do not run.
 *
 * With `--open` it runs these checks instead, on a stack without authentication:
 *  H. No Manager takes an agent back there. So after a stop a boot names the tabs of the last team's agents and asks each
 *     time, tmux included, and starts the team once the operator says yes. Agents of the built-in runtime end with the stop.
 *
 * With `--open-first`:
 *  I. The folder ran an open space and got credentials later. An agent of the open time left its reference there. A boot
 *     names that agent and asks, the first one too, and removes the reference once the operator says yes. Beside a seat
 *     record it still refuses.
 *
 * With `--file-first`:
 *  J. The folder's team ran with `cotal up -f` before, which leaves a summary of the boot and no attempt. That holds up no
 *     later `cotal team boot`, neither the first one nor the next. A summary that can't be read does, and so does an attempt
 *     without its summary. An agent of that time that goes on in its tab is named, and the first boot asks.
 *
 * COTAL_HOME is sandboxed, the child environment carries no variable of the runner for Cotal, cmux, Orca or Herdr, and the stack is stopped here.
 * Needs `nats-server` and `tmux` on PATH; its tmux server is a private one, and so is its Herdr session. Run: pnpm smoke:team-boot-again:live
 * or pnpm smoke:team-boot-again-open:live, smoke:team-boot-open-first:live or smoke:team-boot-file-first:live.
 */
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { shellPath } from "@cotal-ai/workspace";

const OPEN = process.argv.includes("--open");
const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "dist", "cotal.js");
const SERVER = `nats://127.0.0.1:${await freePort()}`, SPACE = `team-again-${process.pid}`;
const base = mkdtempSync(join(tmpdir(), "cotal-team-again-"));
const home = join(base, "home"), configDir = join(base, "xdg"), runtimeDir = join(base, "runtime"), project = join(base, "project"), bin = join(base, "bin");
// The product refuses a local-record store that is not private, so every folder here is 0700.
for (const dir of [home, configDir, runtimeDir, project, bin]) mkdirSync(dir, { mode: 0o700 });
const sandbox = recordSmokeSandbox({ root: project, cotalHome: home, xdgConfigHome: configDir });
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(COTAL|CMUX|ORCA|HERDR)_/.test(key) && key !== "FORCE_COLOR") env[key] = value;
Object.assign(env, { HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, XDG_RUNTIME_DIR: runtimeDir, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_PROMPT: "1", PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
writeFileSync(join(bin, "jcode"), `#!/bin/sh\nexec ${shellPath(process.execPath)} ${shellPath(join(WT, "extensions", "connector-jcode", "smoke", "fake-jcode.mjs"))} "$@"\n`, { mode: 0o755 });

// The Manager's environment has no TMUX_TMPDIR, so the tmux it finds first on PATH sets the private server itself.
const realTmux = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim(), tmuxDir = join(base, "tmux");
if (!realTmux) throw new Error("this suite needs tmux on PATH");
mkdirSync(tmuxDir, { mode: 0o700 });
writeFileSync(join(bin, "tmux"), `#!/bin/sh\nunset TMUX TMUX_PANE\nTMUX_TMPDIR=${shellPath(tmuxDir)} exec ${shellPath(realTmux)} "$@"\n`, { mode: 0o755 });
const tmux = (...args: string[]) => spawnSync(join(bin, "tmux"), args, { env, encoding: "utf8" });
/** The process of each agent program that is open on that server. A pane is gone as soon as its program ends. */
const programs = (): string => tmux("list-panes", "-a", "-F", "#{pane_pid}").stdout.trim().split("\n").sort().join();
const keptRuntime = join(base, "kept-runtime");
mkdirSync(keptRuntime, { mode: 0o700 });
writeFileSync(join(keptRuntime, "package.json"), JSON.stringify({ name: "kept-runtime", version: "1.0.0", type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
copyFileSync(join(WT, "implementations", "cli", "smoke", "fixtures", "kept-runtime.mjs"), join(keptRuntime, "index.js"));

/** The folder that tells the stand-ins of cmux and Orca that their app was started again. */
const appDir = join(base, "tab-app");
mkdirSync(appDir, { mode: 0o700 });
for (const [name, app] of [["cmux", "cmux"], ["orca", "orca"], ["orca-ide", "orca"]])
  writeFileSync(join(bin, name!), `#!/bin/sh\nexec ${shellPath(process.execPath)} ${shellPath(join(WT, "implementations", "cli", "smoke", "fixtures", "tab-app.mjs"))} ${app} ${shellPath(appDir)} "$@"\n`, { mode: 0o755 });
// Herdr keeps a session's sockets in its config folder, and a socket path has at most 107 bytes. So it gets a short folder, in the same way as tmux.
const realHerdr = spawnSync("sh", ["-c", "command -v herdr"], { encoding: "utf8" }).stdout.trim(), herdrDir = mkdtempSync(join(tmpdir().length > 36 ? "/tmp" : tmpdir(), "ch-"));
if (realHerdr) writeFileSync(join(bin, "herdr"), `#!/bin/sh\nXDG_CONFIG_HOME=${shellPath(herdrDir)} exec ${shellPath(realHerdr)} "$@"\n`, { mode: 0o755 });
const herdr = (...args: string[]) => spawnSync("herdr", args, { env, encoding: "utf8" }), herdrSession = `cotal-${SPACE}`;
/** The panes that are open in the space's own Herdr session. */
const herdrPanes = (): string => {
  try { return (JSON.parse(herdr("--session", herdrSession, "pane", "list").stdout).result.panes as { terminal_id: string }[]).map((pane) => pane.terminal_id).sort().join(); } catch { return ""; }
};

const { check, finish } = createSuite();
const cotal = (...args: string[]) => {
  const options = { cwd: project, env, encoding: "utf8" as const, timeout: 180_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const run = spawnSync(process.execPath, [CLI, ...args], options);
  return { status: run.status, stdout: run.stdout, out: `${run.stdout}${run.stderr}` };
};
type Run = ReturnType<typeof cotal>;
/** The same call without waiting for it, so two can run at the same moment. */
const cotalNow = (...args: string[]): Promise<Run> => new Promise((done, failed) => {
  const child = spawn(process.execPath, [CLI, ...args], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => { stdout += text; });
  child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
  child.on("error", failed).on("close", (status) => done({ status, stdout, out: `${stdout}${stderr}` }));
});
type Envelope = { completeness?: string; error?: { code?: string; message?: string; remedy?: string }; warnings?: { code: string; message: string }[]; result?: Record<string, unknown> };
const envelope = (run: Run): Envelope | undefined => { try { return JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "") as Envelope; } catch { return undefined; } };
/** The managed agents by name with their run, or undefined when `ps` could not read them all. */
const agents = (): Map<string, string> | undefined => {
  const read = envelope(cotal("ps", "--space", SPACE, "--json")), items = read?.result?.items;
  return read?.completeness === "complete" && Array.isArray(items)
    ? new Map(items.map((row: { name?: unknown; lifecycleUid?: unknown }) => [String(row.name), String(row.lifecycleUid)])) : undefined;
};
const running = async (...wanted: string[]): Promise<Map<string, string> | undefined> => {
  let seen = agents();
  for (const until = Date.now() + 60_000; !wanted.every((name) => seen?.has(name)) && Date.now() < until; seen = agents()) await sleep(2_000);
  return seen;
};
const onMesh = (state: string | undefined) => ["idle", "waiting", "working"].includes(state ?? "");
/** Wait until this run of the agent is on the mesh itself: it is listed as soon as it is started, and the list matches an
 *  earlier run by name too. Returns its last state there. */
const ready = async (name: string, run = cotal, space = SPACE): Promise<string | undefined> => {
  const state = () => {
    const rows = envelope(run("ps", "--space", space, "--json"))?.result?.items as { name?: string; mesh?: string; presenceIdentityVerified?: boolean }[] | undefined;
    const row = rows?.find((one) => one.name === name);
    return row?.presenceIdentityVerified === true ? row.mesh : undefined;
  };
  let seen = state();
  for (const until = Date.now() + 180_000; !onMesh(seen) && Date.now() < until; seen = state()) await sleep(2_000);
  return seen;
};
/** The names of what is left in the space's seat records. After a plain stop of awake agents that is nothing. */
const seatRecords = (): string[] => { try { return readdirSync(join(project, ".cotal", "seat-records", SPACE)); } catch { return []; } };
/** Stop the stack. While an agent is still being started or ended the Manager refuses, so it is asked again for a while. */
const stop = async (...more: string[]): Promise<Run> => {
  let run = cotal("down", "--yes", ...more, "--json");
  for (const until = Date.now() + 90_000; run.status !== 0 && run.out.includes("LIFECYCLE_BLOCKED") && Date.now() < until; run = cotal("down", "--yes", ...more, "--json")) await sleep(3_000);
  return run;
};
const manifest = (names: string[], runtime = "pty") => writeFileSync(join(project, "team.yaml"),
  `apiVersion: cotal/v1\nkind: Mesh\nspace: ${SPACE}\nbroker:\n  servers: ${SERVER}\n${OPEN ? "  auth: false\n" : ""}agent: jcode\nruntime: ${runtime}\nchannels:\n  lab:\n    description: The lab channel.\nagents:\n` +
  names.map((name) => `  ${name}:\n    persona: ./watch.md\n    model: gpt-6.2-sol\n`).join(""));
const persona = (text: string) => writeFileSync(join(project, "watch.md"), `---\nname: watch\nrole: observer\n---\n${text}\n`);
const BOOT = ["team", "boot", "team.yaml"];
const boot = (...more: string[]) => cotal(...BOOT, ...more, "--json");
/** A boot that asked for a yes because of `why`, and started nothing. */
const askedFor = (run: Run, why: RegExp) => run.status !== 0 && envelope(run)?.error?.code === "USAGE_INVALID" && why.test(envelope(run)?.error?.message ?? "") && envelope(run)?.error?.remedy?.includes("--yes") === true && agents() === undefined;
/** A boot that started its stack. Its receipt is partial: it doesn't check that the agents joined. */
const booted = (run: Run) => envelope(run)?.result?.kind === "fresh-team-boot" && [undefined, "OPERATION_PARTIAL"].includes(envelope(run)?.error?.code);
const resumed = (run: Run) => (envelope(run)?.result?.resumedStopped as { members?: { role: string }[] } | null | undefined)?.members?.map((row) => row.role).sort().join();
/** The managed agents once `name` is no longer one of them. */
const without = async (name: string): Promise<Map<string, string> | undefined> => {
  let seen = agents();
  for (const until = Date.now() + 60_000; (!seen || seen.has(name)) && Date.now() < until; seen = agents()) await sleep(2_000);
  return seen;
};
const list = (seen: Map<string, string> | undefined) => seen && [...seen.keys()].sort().join();
/** A boot refused because an agent of the last one can still run. Its remedy names these steps, in this order. */
const refusedFor = (run: Run, ...steps: string[]) => {
  const remedy = envelope(run)?.error?.remedy ?? "", at = steps.map((step) => remedy.indexOf(step));
  return run.status === 2 && envelope(run)?.error?.code === "LIFECYCLE_BLOCKED" && at.every((place, i) => place >= 0 && (i === 0 || place > at[i - 1]!));
};
const onlyOne = (pids: string) => /^\d+$/.test(pids);
/** What is left of a program and what it started, by process ID, age in seconds and name. It shows no command line. */
const groupOf = (pid: string): string[] => spawnSync("ps", ["-eo", "pgid=,pid=,etimes=,comm="], { encoding: "utf8" }).stdout.split("\n")
  .map((line) => line.trim().split(/\s+/)).filter(([group]) => group === pid).map(([, ...rest]) => rest.join(" "));
/** What the logs of this suite's folder say about an agent since `began`, for the print of a failed check: the Manager's lines
 *  that name it, and the end of the agent's own log. A line that could show an option or a credential is only counted. */
const logsAbout = (name: string, began: number): Record<string, string[]> => {
  const said: Record<string, string[]> = {};
  try {
    for (const file of readdirSync(base, { recursive: true, encoding: "utf8" }).filter((path) => path.endsWith(".log"))) {
      const path = join(base, file), own = /(^|\/)connector-[^/]*$/.test(file);
      if (statSync(path).mtimeMs < began) continue;
      const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.trim() && (own || line.includes(name)));
      const shown = lines.filter((line) => !/\s--?\w|token|seed|creds|bearer|password|secret|eyJ/i.test(line)).slice(-20).map((line) => line.slice(0, 300));
      if (lines.length) said[file] = [...shown, `(${lines.length} lines, ${shown.length} shown)`];
    }
  } catch (e) {
    said.unread = [String((e as Error).message)];
  }
  return said;
};

/** H. On an open space. An agent of this team can go on in its tab after every stop, and no record there shows that it ended. */
async function onAnOpenSpace(): Promise<void> {
  const installed = [join(WT, "extensions", "connector-jcode"), join(WT, "extensions", "tmux"), join(WT, "extensions", "orca")].map((from) => cotal("ext", "add", from));
  persona("Respond only to test prompts.");
  up = true;
  const prepared = [...installed, cotal("space", "create", SPACE)];
  if (prepared.some((run) => run.status !== 0)) throw new Error(`the open space was not prepared:\n${prepared.map((run) => run.out).join("\n")}`);
  const kept = join(project, ".cotal", "seat-records", SPACE);
  const inputs = (start: Run) => join(project, ".cotal", `team-boot-inputs-${String(envelope(start)?.result?.deploymentId)}.json`);

  console.log("\nH. on an open space");
  manifest(["observer"]);
  const first = boot(), one = await running("observer"), joined = await ready("observer"), plain = await stop(), same = boot(), two = await running("observer");
  check("after a plain cotal down, which ends the agents of the built-in runtime, the same file starts the team again without a question, with a new run of the agent",
    booted(first) && onMesh(joined) && plain.status === 0 && booted(same) && resumed(same) === "broker,manager" && list(two) === "observer" && two?.get("observer") !== one?.get("observer"),
    { first: first.out.slice(-900), one: [...one ?? []], joined, plain: plain.out.slice(-600), same: same.out.slice(-900), two: [...two ?? []] });
  await stop("--with-agents");

  for (const runtime of ["tmux", "orca"]) {
    const tabs = new RegExp(`run in ${runtime} .*close those tabs first: observer`);
    manifest(["observer"], runtime);
    const start = boot("--yes"), present = await ready("observer"), tab = programs();
    check(`control: in ${runtime} the agent is on the mesh, in one tab`, booted(start) && onMesh(present) && onlyOne(tab), { start: start.out.slice(-900), present, tab });
    const halted = await stop(), records = seatRecords(), refused = boot(), still = programs();
    check(`in ${runtime} the agent goes on after a plain cotal down; a boot refuses, names the agent's tab before the two commands, and starts nothing beside it`,
      halted.status === 0 && refusedFor(refused, `run in ${runtime}`, "close those tabs first: observer", "`cotal up`", "`cotal down --with-agents`") && still === tab,
      { halted: halted.out.slice(-600), records, refused: refused.out.slice(-900), tab, still });
    const back = cotal("up", "--detach", "--json"), known = await without("observer"), ended = await stop("--with-agents"), left = seatRecords(), asked = boot(), open = programs();
    check(`after those two steps its program in ${runtime} is still open, so a boot names it and asks, and starts nothing beside it`,
      back.status === 0 && known !== undefined && !known.has("observer") && ended.status === 0 && askedFor(asked, tabs) && open === tab,
      { back: back.out.slice(-600), known: [...known ?? []], ended: ended.out.slice(-600), left, asked: asked.out.slice(-900), tab, open });
    // What a boot recorded about the runtime before it knew the open space: that a Manager takes the agent back, or nothing.
    const record = JSON.parse(readFileSync(inputs(start), "utf8")) as Record<string, unknown>, claims: Run[] = [];
    for (const takenBack of [true, undefined]) {
      writeFileSync(inputs(start), JSON.stringify({ ...record, takenBack }), { mode: 0o600 });
      claims.push(boot());
    }
    check(`so does a boot after a record that says its agent in ${runtime} is taken back, or says nothing about it`, claims.every((run) => askedFor(run, tabs)) && programs() === tab, claims.map((run) => run.out.slice(-900)));
    tmux("kill-server");
    const began = Date.now(), oldBefore = groupOf(tab), next = boot("--yes"), oldAfter = groupOf(tab), fresh = booted(next) ? await ready("observer") : undefined;
    const sessions = tmux("list-sessions", "-F", "#{session_name} of server #{pid}"), seen = { oldBefore, oldAfter, sessions: `${sessions.stdout}${sessions.stderr}`.trim(), logs: logsAbout("observer", began) };
    const after = programs(), closed = await stop("--with-agents"), empty = programs(), again = boot();
    check(`once that tab is closed and the operator says yes, the team starts with one agent in ${runtime}; the next boot asks again`,
      booted(next) && onMesh(fresh) && onlyOne(after) && after !== tab && closed.status === 0 && empty === "" && askedFor(again, tabs),
      { next: next.out.slice(-900), fresh, after, closed: closed.out.slice(-600), empty, again: again.out.slice(-900), seen: JSON.stringify(seen, null, 1) });
    // Nothing of this runtime decides the checks of the next one.
    rmSync(kept, { recursive: true, force: true });
    cotal("up", "--detach", "--json");
    await stop("--with-agents");
  }

  // The operator says yes while the old tab is still open, and closes it only after the boot returned.
  manifest(["observer"], "tmux");
  const sits = boot("--yes"), seated = await ready("observer"), old = programs(), halts = [await stop(), cotal("up", "--detach", "--json"), await stop("--with-agents")];
  const agreed = Date.now(), hasty = boot("--yes"), beside = programs(), who = cotal("who", "--space", SPACE, "--json");
  check("control: after a yes with the old tab still open the boot returns, and only the old agent's program is open", booted(sits) && onMesh(seated) && onlyOne(old) && halts.every((run) => run.status === 0) && booted(hasty) && beside === old,
    { sits: sits.out.slice(-900), seated, old, halts: halts.map((run) => run.out.slice(-600)), hasty: hasty.out.slice(-900), beside });
  const window = tmux("list-panes", "-a", "-F", "#{pane_pid} #{window_id}").stdout.split("\n").find((line) => line.startsWith(`${old} `))?.split(" ")[1];
  if (window) tmux("kill-window", "-t", window);
  const late = await ready("observer"), only = programs();
  check("once that tab is closed too the team's agent starts in tmux", window !== undefined && onMesh(late) && onlyOne(only) && only !== old,
    { window, late, only, who: who.out.slice(-1_200), logs: JSON.stringify(logsAbout("observer", agreed), null, 1) });
  await stop("--with-agents");
  rmSync(kept, { recursive: true, force: true });

  // The same start still waits for the old tab, and the operator stops the agent by its name.
  const sat = boot("--yes"), present = await ready("observer"), leaving = programs(), ends = [await stop(), cotal("up", "--detach", "--json"), await stop("--with-agents")];
  const since = Date.now(), waits = boot("--yes"), early = cotal("stop", "observer", "--space", SPACE, "--json"), still = programs();
  const place = tmux("list-panes", "-a", "-F", "#{pane_pid} #{window_id}").stdout.split("\n").find((line) => line.startsWith(`${leaving} `))?.split(" ")[1];
  if (place) tmux("kill-window", "-t", place);
  const later = await ready("observer"), then = cotal("stop", "observer", "--space", SPACE, "--json");
  // On an open space a stop answers at once, and the program in the tab then has some seconds for a clean end.
  let rest = programs();
  for (const until = Date.now() + 30_000; rest && Date.now() < until; rest = programs()) await sleep(200);
  check("while its start waits, a stop by name says that the agent still comes and how to end the wait; once it has started, the same stop ends it",
    booted(sat) && onMesh(present) && onlyOne(leaving) && ends.every((run) => run.status === 0) && booted(waits) && place !== undefined && still === leaving
      && early.status === 2 && early.out.includes('no agent \\"observer\\" yet: it starts by itself once its name is free, and `cotal down` ends that wait')
      && onMesh(later) && then.status === 0 && rest === "",
    { leaving, still, early, later, then, rest, logs: JSON.stringify(logsAbout("observer", since), null, 1) });
  await stop("--with-agents");
  rmSync(kept, { recursive: true, force: true });

  // A sleeping agent leaves such a record. An open space has none today, so the file is written here.
  const back = cotal("up", "--detach", "--json");
  mkdirSync(kept, { recursive: true, mode: 0o700 });
  writeFileSync(join(kept, "observer.json"), "{}", { mode: 0o600 });
  const ended = await stop("--with-agents"), blocked = boot("--yes");
  check("a seat record that is left there still blocks a boot, also with --yes", back.status === 0 && ended.status === 0 && refusedFor(blocked, "`cotal up`", "`cotal down --with-agents`") && programs() === "",
    { back: back.out.slice(-600), ended: ended.out.slice(-600), left: seatRecords(), blocked: blocked.out.slice(-900) });
}

/** The boots this folder has on record: which ones left an attempt, and which ones a summary. */
const bootRecords = () => {
  const ids = (folder: string, start: string) => { try { return readdirSync(join(project, ".cotal", folder)).filter((name) => name.startsWith(start) && name.endsWith(".json")).map((name) => name.slice(start.length, -5)).sort(); } catch { return []; } };
  return { attempts: ids("", "team-boot-attempt-"), summaries: ids("team-summaries", "") };
};
const installPrograms = () => {
  const installed = [join(WT, "extensions", "connector-jcode"), join(WT, "extensions", "tmux")].map((from) => cotal("ext", "add", from));
  if (installed.some((run) => run.status !== 0)) throw new Error(installed.map((run) => run.out).join("\n"));
  up = true;
};
/** Give the open folder credentials and its team a file. */
const addCredentials = () => {
  const created = cotal("space", "create", SPACE);
  manifest(["observer"]);
  return created;
};
/** The boot names, in a warning, the agent that the reference `file` stands for. */
const warnedOf = (run: Run, file: string) => envelope(run)?.warnings?.some((row) => row.code === "AGENT_MAY_STILL_RUN" && row.message.includes(`the agent ${file.slice(0, -".runtime-ref".length)} go on in tmux`) && row.message.includes(file)) === true;
/** Start the team once and stop it. */
const firstBoot = async (created: Run, ...more: string[]) => {
  const first = boot(...more), one = await running("observer"), halted = await stop();
  return { first, good: created.status === 0 && booted(first) && list(one) === "observer" && halted.status === 0,
    said: { created: created.out.slice(-900), first: first.out.slice(-1_500), one: [...one ?? []], halted: halted.out.slice(-900) } };
};

/** I. A folder that ran an open space and got credentials later. No Manager reads the reference that an agent of the open time
 *  left there, and it can stand for a program that still runs, so a boot names it and asks. */
async function onAFolderThatWasOpenFirst(): Promise<void> {
  const file = "left.runtime-ref";
  persona("Respond only to test prompts.");
  installPrograms();
  const opened = cotal("up", "--open", "--detach", "--space", SPACE, "--server", SERVER);
  const started = cotal("spawn", "--detach", "--agent", "jcode", "--model", "gpt-6.2-sol", "--name", "left", "--runtime", "tmux", "--space", SPACE);
  const joined = await ready("left"), program = programs(), closed = cotal("down", "--yes"), left = seatRecords(), goesOn = programs();
  check("control: an agent of the open space goes on in tmux after a plain cotal down, and leaves its reference and no seat record",
    opened.status === 0 && started.status === 0 && onMesh(joined) && onlyOne(program) && closed.status === 0 && left.join() === file && goesOn === program,
    { opened: opened.out.slice(-900), started: started.out.slice(-1_500), joined, program, closed: closed.out.slice(-900), left, goesOn });
  const reference = left.includes(file) ? readFileSync(join(project, ".cotal", "seat-records", SPACE, file)) : undefined;
  const created = addCredentials(), shown = boot("--dry-run"), early = boot(), why = envelope(early)?.error?.message ?? "", held = seatRecords();
  check("with credentials the first boot there and its preview name that agent, its runtime and the file; the boot asks, and starts and removes nothing",
    warnedOf(shown, file) && askedFor(early, /go on in tmux/) && why.includes("the agent left ") && why.includes(file) && held.join() === file && bootRecords().attempts.length === 0 && programs() === program,
    { created: created.out.slice(-900), shown: shown.out.slice(-1_500), early: early.out.slice(-1_500), held });
  const { first, good, said } = await firstBoot(created, "--yes"), gone = !seatRecords().includes(file);
  check("with --yes that boot names it in a warning, removes the file and starts the team, and a plain cotal down ends it", good && warnedOf(first, file) && gone, { ...said, gone });

  // The same file again, for the boots after the first one.
  const folder = join(project, ".cotal", "seat-records", SPACE);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, file), reference ?? "{}", { mode: 0o600 });
  const records = bootRecords(), kept = seatRecords();
  check("control: that boot is the only one on record and is settled, and the reference is the only file left", records.attempts.length === 1 && records.summaries.join() === records.attempts.join() && kept.join() === file, { records, kept });

  const asked = boot(), message = envelope(asked)?.error?.message ?? "", after = seatRecords();
  check("the next boot names that agent, its runtime and the file, asks, and starts and removes nothing", askedFor(asked, /tmux/) && message.includes("left") && message.includes(file) && after.join() === file,
    { asked: asked.out.slice(-1_500), after });
  const agreed = boot("--yes"), two = await running("observer");
  check("once the operator says yes the team starts, and that file is gone", booted(agreed) && list(two) === "observer" && !seatRecords().includes(file), { agreed: agreed.out.slice(-1_500), two: [...two ?? []], files: seatRecords() });
  check("with --yes the boot still names that agent and its file", warnedOf(agreed, file), { warnings: envelope(agreed)?.warnings, out: agreed.out.slice(-600) });
  const halted = await stop(), third = boot(), fresh = await running("observer");
  check("without that file the same boot starts the team without a question, with a new run of its agent",
    halted.status === 0 && booted(third) && list(fresh) === "observer" && fresh?.get("observer") !== two?.get("observer") && !envelope(third)?.warnings?.some((row) => row.code === "AGENT_MAY_STILL_RUN"),
    { halted: halted.out.slice(-600), third: third.out.slice(-1_500), two: [...two ?? []], fresh: [...fresh ?? []] });

  // A reference beside its seat record is an agent that a Manager can still take back.
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(join(folder, file), reference ?? "{}", { mode: 0o600 });
  writeFileSync(join(folder, "left.json"), "{}", { mode: 0o600 });
  const ended = await stop(), blocked = boot("--yes"), both = seatRecords();
  check("a reference that has its seat record still blocks a boot, also with --yes, and both files stay", refusedFor(blocked, "`cotal up`", "`cotal down --with-agents`") && both.includes(file) && both.includes("left.json") && agents() === undefined,
    { ended: ended.out.slice(-600), blocked: blocked.out.slice(-1_500), both });
}

/** Another folder with a space and a broker address of its own, and the CLI as it runs there. */
async function elsewhere(name: string) {
  const folder = join(base, name), space = `${SPACE}-${name}`, server = `nats://127.0.0.1:${await freePort()}`;
  mkdirSync(folder, { mode: 0o700 });
  const own = recordSmokeSandbox({ root: folder, cotalHome: home, xdgConfigHome: configDir });
  const there = (...args: string[]): Run => {
    const options = { cwd: folder, env, encoding: "utf8" as const, timeout: 180_000 };
    assertSmokeSandboxDown(own, args, options);
    const run = spawnSync(process.execPath, [CLI, ...args], options);
    return { status: run.status, stdout: run.stdout, out: `${run.stdout}${run.stderr}` };
  };
  const file = (path: string, auth: string, agents = "") => writeFileSync(join(folder, path), `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker:\n  servers: ${server}\n${auth}channels:\n  lab:\n    description: The lab channel.\n${agents}`);
  return { folder, space, server, there, file };
}

/** J. A folder whose team first ran with `cotal up -f` on an open space. That command leaves a summary of the boot and no
 *  attempt. An agent of the built-in runtime ended with it, so the folder's later boots have nothing to ask. */
async function onAFolderThatRanAFileFirst(): Promise<void> {
  persona("Respond only to test prompts.");
  installPrograms();
  manifest(["early"]);
  writeFileSync(join(project, "open.yaml"), readFileSync(join(project, "team.yaml"), "utf8").replace(`servers: ${SERVER}\n`, `servers: ${SERVER}\n  auth: false\n`));
  const opened = cotal("up", "-f", "open.yaml"), joined = await ready("early"), closed = cotal("down", "--yes"), before = bootRecords(), left = seatRecords();
  check("control: cotal up -f starts the team, cotal down ends its agent, and a summary without an attempt stays",
    opened.status === 0 && onMesh(joined) && closed.status === 0 && before.attempts.length === 0 && before.summaries.length === 1 && left.length === 0,
    { opened: opened.out.slice(-1_500), joined, closed: closed.out.slice(-900), before, left });
  const { good, said } = await firstBoot(addCredentials()), kept = seatRecords();
  check("control: with credentials cotal team boot starts the team there, and a plain cotal down ends it", good && kept.length === 0, { ...said, kept });

  const again = boot(), two = await running("observer");
  check("the same boot starts the stopped team again, without a question", booted(again) && list(two) === "observer" && resumed(again) !== undefined, { again: again.out.slice(-1_500), two: [...two ?? []], records: bootRecords() });

  // Each of these blocks a boot beside that old summary, as it does without it.
  await stop();
  const summaries = join(project, ".cotal", "team-summaries"), held = (run: Run) => run.status === 2 && envelope(run)?.error?.code === "LIFECYCLE_BLOCKED" && /not settled or not readable/.test(envelope(run)?.error?.message ?? "") && agents() === undefined;
  const old = join(summaries, `${before.summaries[0]}.json`), strange = join(summaries, "0000000000000001.json");
  for (const [what, text] of [["can't be read", "{"], ["has a field this version does not know", JSON.stringify({ ...JSON.parse(readFileSync(old, "utf8")) as object, deploymentId: "0000000000000001", later: true })]] as const) {
    writeFileSync(strange, text, { mode: 0o600 });
    const refused = boot("--yes");
    rmSync(strange, { force: true });
    check(`a summary that ${what} still blocks a boot, also with --yes`, held(refused), refused.out.slice(-1_500));
  }
  const attempt = bootRecords().attempts[0], summary = join(summaries, `${attempt}.json`), aside = join(base, "aside.json");
  renameSync(summary, aside);
  const unsettled = boot("--yes");
  renameSync(aside, summary);
  check("so does an attempt without its summary, and the refusal names that boot only", held(unsettled) && unsettled.out.includes(`cotal team show ${attempt}`) && !unsettled.out.includes(String(before.summaries[0])), { attempt, before, unsettled: unsettled.out.slice(-1_500) });

  // The stack that another folder's space gets before its first team boot: started without a Manager, then stopped.
  const { folder, space, server, there, file } = await elsewhere("prepared");
  file("open.yaml", "  auth: false\n");
  file("team.yaml", "");
  const steps = [there("up", "-f", "open.yaml"), there("down", "--yes"), there("space", "create", space), there("up", "--no-manager", "--detach", "--space", space, "--server", server), there("down", "--yes")];
  const recorded = readdirSync(join(folder, ".cotal", "team-summaries")).length, attempts = readdirSync(join(folder, ".cotal")).filter((name) => name.startsWith("team-boot-attempt-")).length;
  check("control: another folder has such a summary, no attempt, and a stopped stack whose Manager never ran", steps.every((run) => run.status === 0) && recorded === 1 && attempts === 0, { steps: steps.map((run) => run.out.slice(-900)), recorded, attempts });
  const preview = there("team", "boot", "team.yaml", "--dry-run", "--json"), first = there("team", "boot", "team.yaml", "--json"), halted = there("down", "--yes");
  check("the preview there names no earlier boot in the way", preview.status === 0 && envelope(preview)?.warnings?.some((row) => row.code === "LIFECYCLE_BLOCKED") !== true, preview.out.slice(-1_500));
  check("the first team boot there starts that stack", booted(first) && resumed(first) !== undefined && halted.status === 0, { first: first.out.slice(-1_500), halted: halted.out.slice(-600) });

  // The same with an agent that ran in tmux and goes on there.
  const tabs = await elsewhere("tabs"), reference = "early.runtime-ref", seats = () => { try { return readdirSync(join(tabs.folder, ".cotal", "seat-records", tabs.space)); } catch { return []; } };
  copyFileSync(join(project, "watch.md"), join(tabs.folder, "watch.md"));
  tabs.file("open.yaml", "  auth: false\n", "agent: jcode\nruntime: tmux\nagents:\n  early:\n    persona: ./watch.md\n    model: gpt-6.2-sol\n");
  tabs.file("team.yaml", "");
  const ran = tabs.there("up", "-f", "open.yaml"), present = await ready("early", tabs.there, tabs.space), program = programs();
  const after = [tabs.there("down", "--yes"), tabs.there("space", "create", tabs.space), tabs.there("up", "--no-manager", "--detach", "--space", tabs.space, "--server", tabs.server), tabs.there("down", "--yes")], beside = seats();
  check("control: in a third folder the agent of cotal up -f goes on in tmux, and its reference is left beside a stopped stack whose Manager never ran",
    ran.status === 0 && onMesh(present) && onlyOne(program) && after.every((run) => run.status === 0) && beside.join() === reference && programs() === program, { ran: ran.out.slice(-1_500), present, program, after: after.map((run) => run.out.slice(-900)), beside });
  const seen = tabs.there("team", "boot", "team.yaml", "--dry-run", "--json"), asks = tabs.there("team", "boot", "team.yaml", "--json"), stays = seats();
  check("the first team boot there and its preview name that agent; the boot asks, and starts and removes nothing",
    warnedOf(seen, reference) && asks.status !== 0 && envelope(asks)?.error?.code === "USAGE_INVALID" && envelope(asks)?.error?.message?.includes("the agent early go on in tmux") === true && stays.join() === reference, { seen: seen.out.slice(-1_500), asks: asks.out.slice(-1_500), stays });
  const starts = tabs.there("team", "boot", "team.yaml", "--yes", "--json"), ends = tabs.there("down", "--yes");
  check("after a yes it starts that stack, and the file is gone", booted(starts) && resumed(starts) !== undefined && warnedOf(starts, reference) && ends.status === 0 && !seats().includes(reference), { starts: starts.out.slice(-1_500), ends: ends.out.slice(-600), files: seats() });
}

let up = false;
sections: try {
  if (OPEN) {
    await onAnOpenSpace();
    break sections;
  }
  if (process.argv.includes("--open-first") || process.argv.includes("--file-first")) {
    await (process.argv.includes("--open-first") ? onAFolderThatWasOpenFirst() : onAFolderThatRanAFileFirst());
    break sections;
  }
  manifest(["observer"]);
  persona("Respond only to test prompts.");
  const connector = cotal("ext", "add", join(WT, "extensions", "connector-jcode")), created = cotal("space", "create", SPACE);
  if (connector.status !== 0 || created.status !== 0) throw new Error(`the sandbox was not prepared:\n${connector.out}\n${created.out}`);
  up = true;
  const first = boot(), one = await running("observer");
  check("a team boot starts the stack and the team's agent", booted(first) && list(one) === "observer", { first: first.out.slice(-900), one: list(one) });

  console.log("\nA. while the stack runs");
  const twice = boot();
  check("a second boot starts nothing", twice.status === 2 && envelope(twice)?.error?.code === "LIFECYCLE_BLOCKED" && list(agents()) === "observer", twice.out.slice(-900));

  console.log("\nB. after a stop that doesn't show that the agents ended");
  // An earlier version leaves no such record, and neither does a stop that left an agent running.
  const bare = await stop(), shown = join(project, ".cotal", "team-boot-stopped.json"), wasShown = existsSync(shown), left = seatRecords();
  rmSync(shown, { force: true });
  const kept = boot();
  check("a boot refuses and names cotal up and the stop that ends the agents",
    bare.status === 0 && kept.status === 2 && envelope(kept)?.error?.code === "LIFECYCLE_BLOCKED" &&
      ["`cotal up`", "`cotal down --with-agents`"].every((step) => envelope(kept)?.error?.remedy?.includes(step)), { bare: bare.out.slice(-600), kept: kept.out.slice(-900) });

  console.log("\nC. after a stop that ended the agents");
  const back = cotal("up", "--detach", "--json"), ended = await stop("--with-agents"), preview = cotal("team", "boot", "team.yaml", "--dry-run", "--json");
  check("after those two steps the preview names no earlier boot in the way", back.status === 0 && ended.status === 0 && preview.status === 0 && !envelope(preview)?.warnings?.some((row) => row.code === "LIFECYCLE_BLOCKED"),
    { back: back.out.slice(-600), ended: ended.out.slice(-600), preview: preview.out.slice(-600) });
  const pair = await Promise.all([cotalNow(...BOOT, "--json"), cotalNow(...BOOT, "--json")]);
  const again = pair.find(booted), refused = pair.find((run) => run !== again), fresh = await running("observer");
  check("of two boots of the same file at the same moment one starts the stopped stack, its Manager included, and a new run of the agent; the other is refused",
    again !== undefined && resumed(again) === "broker,delivery,manager" && refused?.status === 2 && !booted(refused) && list(fresh) === "observer" && fresh?.get("observer") !== one?.get("observer"),
    { pair: pair.map((run) => run.out.slice(-900)), one: [...one ?? []], fresh: [...fresh ?? []] });
  const awake = await ready("observer");
  check("control: the agent is ready before the plain stop", onMesh(awake), { awake, listed: cotal("ps", "--space", SPACE, "--json").out.slice(-1200) });
  const plain = await stop(), kin = seatRecords(), same = boot(), anew = await running("observer");
  check("after a plain cotal down, which ends these agents too, the same file starts the team again without a question, with a new run of the agent",
    wasShown && plain.status === 0 && booted(same) && resumed(same) === "broker,delivery,manager" && list(anew) === "observer" && anew?.get("observer") !== fresh?.get("observer"),
    { wasShown, seatRecords: [left, kin], plain: plain.out.slice(-600), same: same.out.slice(-900), fresh: [...fresh ?? []], anew: [...anew ?? []] });

  console.log("\nD. after a stop that left the agent asleep");
  // A starting agent is refused as one that can never sleep, so the test waits until it is ready.
  const settled = await ready("observer");
  let slept = cotal("sleep", "observer", "--now", "--space", SPACE, "--json");
  for (const until = Date.now() + 60_000; slept.status !== 0 && Date.now() < until; slept = cotal("sleep", "observer", "--now", "--space", SPACE, "--json")) await sleep(3_000);
  const seat = join(project, ".cotal", "seat-records", SPACE, "observer.json");
  const record = () => existsSync(seat) && (JSON.parse(readFileSync(seat, "utf8")) as { state?: string }).state;
  const inBed = record();
  check("control: the agent is asleep before the stop", slept.status === 0 && inBed === "asleep", { settled, slept: slept.out.slice(-600), inBed });
  const halt = await stop(), stillAsleep = record();
  const early = boot();
  check("after a plain cotal down with the agent asleep a boot refuses and names the same two steps",
    halt.status === 0 && stillAsleep === "asleep" && early.status === 2 && envelope(early)?.error?.code === "LIFECYCLE_BLOCKED" &&
      ["`cotal up`", "`cotal down --with-agents`"].every((step) => envelope(early)?.error?.remedy?.includes(step)),
    { halt: halt.out.slice(-600), stillAsleep, early: early.out.slice(-900) });
  const roused = cotal("up", "--detach", "--json"), sleeper = await running("observer"), over = await stop("--with-agents"), next = boot(), single = await running("observer");
  check("after those two steps the team starts with one run of that agent, a new one",
    roused.status === 0 && sleeper?.get("observer") === anew?.get("observer") && over.status === 0 && booted(next) && list(single) === "observer" && single?.get("observer") !== anew?.get("observer"),
    { roused: roused.out.slice(-600), sleeper: [...sleeper ?? []], over: over.out.slice(-600), next: next.out.slice(-900), anew: [...anew ?? []], single: [...single ?? []] });

  console.log("\nE. what does not start by itself");
  await stop();
  persona("Respond only to test prompts, in one sentence.");
  const reworded = boot();
  check("a changed persona is named and refused without --yes, and nothing starts", askedFor(reworded, /the persona file \S+watch\.md changed since/) && !envelope(reworded)?.error?.message?.includes("the team file"), reworded.out.slice(-900));
  manifest(["observer", "helper"]);
  const changed = boot();
  check("so is a changed team file", askedFor(changed, /the team file, the persona file \S+watch\.md changed since/), changed.out.slice(-900));
  copyFileSync(join(project, "team.yaml"), join(project, "other.yaml"));
  const other = cotal("team", "boot", "other.yaml", "--yes", "--json");
  check("a file at another path is refused, also with --yes", other.status === 2 && envelope(other)?.error?.code === "CONFLICT" && agents() === undefined, other.out.slice(-900));
  const inputs = () => readdirSync(join(project, ".cotal")).filter((name) => name.startsWith("team-boot-inputs-"));
  const earlier = inputs(), said = boot("--yes"), both = await running("observer", "helper");
  check("with --yes the changed files start the team they describe now", booted(said) && list(both) === "helper,observer", { said: said.out.slice(-900), both: list(both) });
  await stop("--with-agents");
  // An earlier version writes no such record. The records of the boots before the last one stay, and say nothing about it.
  const last = String(envelope(said)?.result?.deploymentId), records = inputs();
  rmSync(join(project, ".cotal", `team-boot-inputs-${last}.json`), { force: true });
  const unknown = boot();
  check("a team whose last boot left no record of its files is refused without --yes, whatever the boots before it recorded",
    earlier.length > 0 && records.length === earlier.length + 1 && records.includes(`team-boot-inputs-${last}.json`) && askedFor(unknown, /left no record of the files it read/), { earlier, records, unknown: unknown.out.slice(-900) });

  console.log("\nF. after a stop that left the agent running");
  const added = [cotal("ext", "add", join(WT, "extensions", "tmux")), cotal("ext", "add", keptRuntime)];
  if (added.some((run) => run.status !== 0)) throw new Error(`the runtimes were not installed:\n${added.map((run) => run.out).join("\n")}`);
  manifest(["observer"], "tmux");
  const inTmux = boot("--yes"), tmuxRun = await running("observer"), joined = await ready("observer"), program = programs();
  check("control: the agent is on the mesh, in one tmux window", booted(inTmux) && onMesh(joined) && onlyOne(program), { inTmux: inTmux.out.slice(-900), joined, program });
  rmSync(shown, { force: true });
  const released = await stop(), traces = seatRecords(), blocked = boot(), outlived = programs();
  check("in tmux the agent goes on after a plain cotal down, which records no end; a boot refuses, names the two commands, and starts nothing beside it",
    released.status === 0 && !existsSync(shown) && traces.length > 0 && refusedFor(blocked, "`cotal up`", "`cotal down --with-agents`") && !envelope(blocked)?.error?.remedy?.includes("tabs") && outlived === program,
    { released: released.out.slice(-600), recorded: existsSync(shown), traces, blocked: blocked.out.slice(-900), program, outlived });
  const upTmux = cotal("up", "--detach", "--json"), taken = await running("observer"), through = programs(), closed = await stop("--with-agents"), empty = programs(), nextTmux = boot(), newRun = await running("observer"), after = programs();
  check("those two steps take the agent back and end it, through a Manager of the built-in runtime, and the team starts with one of it, a new one",
    upTmux.status === 0 && taken?.get("observer") === tmuxRun?.get("observer") && through === program && closed.status === 0 && empty === "" && booted(nextTmux) && list(newRun) === "observer" && newRun?.get("observer") !== tmuxRun?.get("observer") && onlyOne(after) && after !== program,
    { upTmux: upTmux.out.slice(-600), taken: [...taken ?? []], through, closed: closed.out.slice(-600), empty, nextTmux: nextTmux.out.slice(-900), newRun: [...newRun ?? []], after });
  await stop("--with-agents");

  manifest(["observer"], "kept");
  const inTab = boot("--yes"), present = await ready("observer"), tab = programs();
  check("control: the agent is on the mesh, in one terminal of the runtime without references", booted(inTab) && onMesh(present) && onlyOne(tab), { inTab: inTab.out.slice(-900), present, tab });
  rmSync(shown, { force: true });
  const parted = await stop(), nothing = seatRecords(), warned = boot(), stays = programs();
  check("there the agent goes on too and leaves no seat record; the stop records no end, and a boot refuses, names the agent's tab before the commands, and starts nothing beside it",
    parted.status === 0 && !existsSync(shown) && nothing.length === 0 && refusedFor(warned, "run in kept", "close those tabs first: observer", "`cotal up`", "`cotal down --with-agents`") && stays === tab,
    { parted: parted.out.slice(-600), recorded: existsSync(shown), nothing, warned: warned.out.slice(-900), tab, stays });
  // What Cotal does today: the restarted Manager can't reach that program, so it is open after both stops. A repair of that
  // ends it, and turns these two cells red.
  for (const [how, more] of [["cotal down --with-agents", ["--with-agents"]], ["a plain cotal down", []]] as const) {
    const back = cotal("up", "--runtime", "kept", "--detach", "--json"), known = await without("observer"), halted = await stop(...more), asked = boot(), open = programs();
    check(`after cotal up and ${how} its program is still open, so a boot names it and asks, and starts nothing beside it`,
      back.status === 0 && known !== undefined && !known.has("observer") && halted.status === 0 && askedFor(asked, /run in kept .*close those tabs first: observer/) && open === tab,
      { back: back.out.slice(-600), known: [...known ?? []], halted: halted.out.slice(-600), asked: asked.out.slice(-900), tab, open });
  }
  tmux("kill-server");

  console.log("\nG. an agent in another program's tab");
  if (!realHerdr) console.log("  • Herdr is not on PATH, so its three checks did not run");
  // Each program has an agent name and, for the stand-ins, a tmux server of its own. So an agent that one of them leaves behind does not
  // turn the checks of the next one red.
  for (const runtime of ["cmux", "orca", ...(realHerdr ? ["herdr"] : [])]) {
    const name = `in_${runtime}`, earlier = seatRecords();
    const added = cotal("ext", "add", join(WT, "extensions", runtime));
    if (added.status !== 0) throw new Error(`the ${runtime} runtime was not installed:\n${added.out}`);
    const open = runtime === "herdr" ? herdrPanes : programs;
    manifest([name], runtime);
    rmSync(join(appDir, "restarted"), { force: true });
    const start = boot("--yes"), run = (await running(name))?.get(name), joined = await ready(name), tab = open();
    check(`control: in ${runtime} the agent is on the mesh, in one tab`, booted(start) && onMesh(joined) && tab !== "" && !tab.includes(","), { start: start.out.slice(-900), joined, tab });
    rmSync(shown, { force: true });
    const halted = await stop(), records = seatRecords().filter((record) => !earlier.includes(record)), refused = boot(), still = open();
    check(`in ${runtime} the agent goes on after a plain cotal down and leaves its seat record; a boot refuses, names the two commands and no tab, and starts nothing beside it`,
      halted.status === 0 && !existsSync(shown) && records.length > 0 && refusedFor(refused, "`cotal up`", "`cotal down --with-agents`") && !envelope(refused)?.error?.remedy?.includes("tabs") && still === tab,
      { halted: halted.out.slice(-600), recorded: existsSync(shown), records, refused: refused.out.slice(-900), tab, still });
    writeFileSync(join(appDir, "restarted"), "");
    const back = cotal("up", "--detach", "--json"), same = (await running(name))?.get(name), through = open(), ended = await stop("--with-agents");
    let left = open();
    for (const until = Date.now() + 10_000; left && Date.now() < until; left = open()) await sleep(200);
    const next = boot(), fresh = (await running(name))?.get(name);
    check(`those two steps take the agent back from ${runtime} and end it, through a Manager of the built-in runtime and after the app was started again; the team then starts without a question, with a new run`,
      back.status === 0 && run !== undefined && same === run && through === tab && ended.status === 0 && left === "" && booted(next) && fresh !== undefined && fresh !== run,
      { back: back.out.slice(-600), run, same, tab, through, ended: ended.out.slice(-600), left, next: next.out.slice(-900), fresh });
    await stop("--with-agents");
    tmux("kill-server");
  }
} finally {
  if (up) {
    const down = await stop("--with-agents"), idle = down.status !== 0 && down.out.includes("needs the stack's running manager") ? cotal("down", "--yes") : down;
    check("the stack is stopped at the end", idle.status === 0, idle.out.slice(-900));
  }
  // Exactly this suite's own server, with the program that no stop reached. It ends its own work before it exits.
  const orphans = programs().split(",").filter(Boolean).map(Number);
  tmux("kill-server");
  if (realHerdr) for (const act of ["stop", "delete"]) herdr("session", act, herdrSession);
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (const until = Date.now() + 20_000; orphans.some(alive) && Date.now() < until;) await sleep(200);
  for (const dir of [base, herdrDir]) rmSync(dir, { recursive: true, force: true });
}
finish();
