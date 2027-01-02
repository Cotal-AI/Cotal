import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

interface Context {
  cotal: (args: string[]) => Promise<{ status: number | null; out: string }>;
  check: (name: string, cond: boolean, extra?: unknown) => void;
  home: string;
  root: string;
  space: string;
  /** The folder that is first on the PATH of every command here. */
  bin: string;
  /** Where the Manager's process ID is. */
  managerPid: string;
}

// An ended program stays listed until its parent collects it, which tmux 3.4 sometimes does late, and signal 0 still reaches
// it then. So its state is read.
const alive = (pid: number): boolean => /^[^ZX]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
const until = async (cond: () => boolean, ms: number, step = 200): Promise<boolean> => {
  for (const end = Date.now() + ms; !cond() && Date.now() < end;) await sleep(step);
  return cond();
};

/** A Manager is killed after it wrote down that an agent stops and before it could prove that the agent's program ended.
 *  The Manager that starts after it proves that by itself, and ends the program where an agent outlives its Manager.
 *  Returns how many checks that are. The three with Herdr run only where it is on PATH. */
export async function checkManagerEndedEarly({ cotal, check, home, root, space, bin, managerPid }: Context): Promise<number> {
  const realTmux = spawnSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).stdout.trim();
  if (!realTmux) throw new Error("this scenario needs tmux on PATH");
  // A tmux server of its own. The folder is short, because a socket path has a limit.
  const tmuxDir = mkdtempSync("/tmp/ctmx-"), records = join(root, ".cotal", "seat-records", space);
  writeFileSync(join(bin, "tmux"), `#!/bin/sh\nunset TMUX TMUX_PANE\nTMUX_TMPDIR='${tmuxDir}' exec '${realTmux}' "$@"\n`, { mode: 0o700 });
  // Herdr keeps the sockets of a session in its config folder, so it gets a short one too.
  const realHerdr = spawnSync("sh", ["-c", "command -v herdr"], { encoding: "utf8" }).stdout.trim(), herdrDir = mkdtempSync("/tmp/ch-"), session = `cotal-${space}`;
  if (realHerdr) writeFileSync(join(bin, "herdr"), `#!/bin/sh\nXDG_CONFIG_HOME='${herdrDir}' exec '${realHerdr}' "$@"\n`, { mode: 0o700 });
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.1.0; exit 0; fi\nexec node '${join(import.meta.dirname, "fixtures", "slow-to-stop-seat.mjs")}' '${home}'\n`, { mode: 0o700 });
  const started: number[] = [];
  /** Start an agent and return its program once it is on the mesh. */
  const start = async (name: string, ...more: string[]): Promise<{ out: string; status: number | null; pid?: number }> => {
    for (const file of [`${name}.pid`, `${name}.channels.json`]) rmSync(join(home, file), { force: true });
    const run = await cotal(["spawn", "-d", "--name", name, "--space", space, ...more]);
    if (run.status !== 0 || !await until(() => existsSync(join(home, `${name}.channels.json`)), 60_000)) return run;
    const pid = Number(readFileSync(join(home, `${name}.pid`), "utf8"));
    started.push(pid);
    return { ...run, pid };
  };
  const tmux = (...args: string[]): string => spawnSync(join(bin, "tmux"), args, { encoding: "utf8" }).stdout.trim();
  const panes = (name: string): string[] => tmux("list-panes", "-a", "-F", "#{window_name} #{pane_id}").split("\n").filter((line) => line.startsWith(`${name} `)).map((line) => line.split(" ")[1]);
  /** A person opens a pane of their own in the agent's window. Returns the process in it, or NaN when there is none. */
  const personIn = (name: string): number => Number(tmux("split-window", "-d", "-t", panes(name)[0] ?? "%none", "-P", "-F", "#{pane_pid}", "exec sleep 3600")) || NaN;
  const herdr = (...args: string[]): string => spawnSync(join(bin, "herdr"), args, { encoding: "utf8" }).stdout;
  /** The panes that are open in the space's own Herdr session. */
  const herdrPanes = (): string => {
    try { return (JSON.parse(herdr("--session", session, "pane", "list")).result.panes as { terminal_id: string }[]).map((pane) => pane.terminal_id).sort().join(); } catch { return ""; }
  };
  const files = (): string[] => existsSync(records) ? readdirSync(records).sort() : [];
  /** Whether a retirement of this agent is on disk that says that nobody proved the end of its program. */
  const unproved = (name: string): boolean => files().filter((file) => file.endsWith(".retirement")).some((file) => {
    try { const record = JSON.parse(readFileSync(join(records, file), "utf8")) as { name?: string; exited?: boolean }; return record.name === name && record.exited === false; } catch { return false; }
  });
  /** Begin a stop of the agent, and kill the Manager as soon as that stop is written down. */
  const cutShort = async (name: string, begin: (manager: number) => Promise<{ out: string }> | undefined) => {
    const manager = Number(readFileSync(managerPid, "utf8").trim()), run = begin(manager), written = await until(() => unproved(name), 30_000, 10);
    if (written) process.kill(manager, "SIGKILL");
    const ended = await run;
    return { written: written && await until(() => !alive(manager), 5_000), stillUnproved: unproved(name), files: files(), out: ended?.out.slice(-1_200) };
  };
  const nextManager = async (): Promise<string> => {
    let run = await cotal(["manager", "start", "--space", space]);
    for (const end = Date.now() + 180_000; run.status !== 0 && Date.now() < end; run = await cotal(["manager", "start", "--space", space])) await sleep(5_000);
    if (run.status !== 0) throw new Error(`no Manager started after the killed one:\n${run.out}`);
    return run.out.slice(-600);
  };
  /** Start the same name again. It is refused while the earlier agent holds it. */
  const again = async (name: string, ...more: string[]) => {
    let run = await start(name, ...more);
    for (const end = Date.now() + 90_000; run.status !== 0 && Date.now() < end; run = await start(name, ...more)) await sleep(5_000);
    return { ...run, out: run.out.slice(-1_200), files: files() };
  };

  try {
    const neighbour = await start("early_neighbour", "--runtime", "tmux"), inTmux = await start("early_tmux", "--runtime", "tmux"), person = personIn("early_tmux");
    const cut = await cutShort("early_tmux", () => cotal(["stop", "--name", "early_tmux", "--space", space]));
    await sleep(5_000);
    const goesOn = inTmux.pid !== undefined && alive(inTmux.pid);
    check("control: a Manager is killed while it stops an agent in tmux; the program goes on, and nobody proved its end", cut.written && cut.stillUnproved && goesOn, { inTmux, cut, goesOn });
    const second = await nextManager(), over = inTmux.pid !== undefined && await until(() => !alive(inTmux.pid!), 60_000);
    check("the next Manager finishes that stop: the program ends", goesOn && over, { second, files: files(), over });
    const freed = await again("early_tmux", "--runtime", "tmux");
    check("and the name is free, and nobody deletes a file", freed.status === 0 && freed.pid !== undefined && freed.pid !== inTmux.pid, freed);
    check("a pane that a person opened in the agent's window goes on", alive(person), { person, panes: panes("early_tmux") });
    check("another agent in the same tmux session goes on", neighbour.pid !== undefined && alive(neighbour.pid), { neighbour });

    // The same once more, and the program ends before the next Manager starts.
    if (alive(person)) process.kill(person, "SIGKILL");
    await until(() => panes("early_tmux").length === 1, 5_000);
    const beside = personIn("early_tmux"), cutAgain = await cutShort("early_tmux", () => cotal(["stop", "--name", "early_tmux", "--space", space]));
    const ran = freed.pid !== undefined && alive(freed.pid);
    if (ran) process.kill(freed.pid!, "SIGKILL");
    const gone = ran && await until(() => !alive(freed.pid!), 5_000);
    check("control: a Manager is killed while it stops an agent in tmux, and then the program ends too", cutAgain.written && cutAgain.stillUnproved && gone, { cutAgain, ran, gone });
    const third = await nextManager(), free = await again("early_tmux", "--runtime", "tmux");
    check("the next Manager sees that this program ended and frees the name, and a person's pane in that window goes on", free.status === 0 && free.pid !== undefined && alive(beside), { third, free, beside });
    await cotal(["stop", "--name", "early_neighbour", "--space", space]);
    await cotal(["stop", "--name", "early_tmux", "--space", space]);

    // SIGTERM is what a service manager or a system shutdown sends. This agent's program saves no conversation, so nothing can start the agent again.
    let inside = await start("early_pty");
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const manager = Number(readFileSync(managerPid, "utf8").trim()), ended = inside.pid;
      process.kill(manager, signal);
      const wentToo = ended !== undefined && await until(() => !alive(manager) && !alive(ended), 30_000);
      check(`control: a Manager gets ${signal}, with an agent in its own terminal; the program ends with it, and only its record stays`, wentToo && files().includes("early_pty.json") && !unproved("early_pty"), { ended, files: files() });
      const next = await nextManager();
      inside = await again("early_pty");
      check("the next Manager can't keep this agent and frees the name, and nobody deletes a file", inside.status === 0 && inside.pid !== undefined && inside.pid !== ended, { next, inside });
    }

    if (!realHerdr) {
      console.log("  • Herdr is not on PATH, so its three checks did not run");
      return 11;
    }
    const inHerdr = await start("early_herdr", "--runtime", "herdr"), opened = herdrPanes();
    const cutThere = await cutShort("early_herdr", () => cotal(["stop", "--name", "early_herdr", "--space", space]));
    await sleep(5_000);
    const goesOnThere = inHerdr.pid !== undefined && alive(inHerdr.pid);
    check("control: the same with an agent in Herdr; its tab stays open, the program goes on, and nobody proved its end", cutThere.written && cutThere.stillUnproved && goesOnThere && opened !== "" && herdrPanes() === opened, { inHerdr, cutThere, goesOnThere, opened, panes: herdrPanes() });
    const fifth = await nextManager(), overThere = inHerdr.pid !== undefined && await until(() => !alive(inHerdr.pid!), 60_000);
    check("the next Manager finishes that stop too: the program ends and its tab closes", goesOnThere && overThere && await until(() => herdrPanes() !== opened, 10_000), { fifth, overThere, opened, panes: herdrPanes() });
    const freedThere = await again("early_herdr", "--runtime", "herdr");
    check("and that name is free too, and nobody deletes a file", freedThere.status === 0 && freedThere.pid !== undefined && freedThere.pid !== inHerdr.pid, freedThere);
    await cotal(["stop", "--name", "early_herdr", "--space", space]);
    return 14;
  } finally {
    spawnSync(join(bin, "tmux"), ["kill-server"]);
    if (realHerdr) for (const act of ["stop", "delete"]) herdr("session", act, session);
    // Only programs that this scenario started, and only while they are still the stand-in.
    for (const pid of started) {
      let command = "";
      try { command = readFileSync(`/proc/${pid}/cmdline`, "utf8"); } catch { /* it ended */ }
      if (command.includes("slow-to-stop-seat.mjs")) try { process.kill(pid, "SIGKILL"); } catch { /* it ended meanwhile */ }
    }
    for (const dir of [tmuxDir, herdrDir]) rmSync(dir, { recursive: true, force: true });
  }
}
