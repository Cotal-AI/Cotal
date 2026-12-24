/**
 * Smoke helper: the console TUI under a real pseudo-terminal.
 *
 * node-pty is what makes a raw 0x1d detach byte and Ink's raw-mode keys deliverable; a pipe cannot
 * send them. It is the manager's dependency (its `pty` runtime), not this package's: the CLI ships
 * no pty code, so the smokes borrow the manager's installed copy through that package's own
 * resolution rather than adding a test-only dependency to a published package.
 *
 * Every session starts node itself with tsx's loader, so the same argv runs the binary under a
 * Linux or macOS pty and under Windows ConPTY. The `.bin/tsx` shim is a shell script on POSIX and a
 * `.cmd` file on Windows. Only the POSIX stdin-redirection case needs a shell before execing Node.
 */
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
export const COTAL = join(repoRoot, "bin", "cotal.ts");
// tsx's own loader, by file URL, so the pty child resolves it from any working directory.
const TSX_LOADER = import.meta.resolve("tsx");

export interface Pty {
  onData(cb: (data: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(data: string): void;
  kill(): void;
}
type PtySpawn = (
  file: string,
  args: string[],
  opts: { name: string; cols: number; rows: number; cwd: string; env: Record<string, string> },
) => Pty;
const managerRequire = createRequire(join(repoRoot, "implementations", "manager", "package.json"));
export const ptySpawn = (managerRequire("@lydell/node-pty") as { spawn: PtySpawn }).spawn;

export interface PtyOptions {
  cwd: string;
  env: Record<string, string>;
  cols?: number;
  rows?: number;
  /** POSIX only: detach stdin from the pty while leaving stdout and stderr on it. */
  redirectStdin?: boolean;
  /** The terminal name, which the child sees as `TERM`. */
  name?: string;
}

/** Run node under a real pty with tsx's loader registered, so `args` may name a `.ts` entry. */
export function nodePty(args: string[], opts: PtyOptions): Pty {
  const nodeArgs = ["--import", TSX_LOADER, ...args];
  const [file, ...argv]: [string, ...string[]] = opts.redirectStdin
    ? ["/bin/sh", "-c", 'exec "$0" "$@" </dev/null', process.execPath, ...nodeArgs]
    : [process.execPath, ...nodeArgs];
  return ptySpawn(file, argv, {
    name: opts.name ?? "xterm-256color",
    cols: opts.cols ?? 120,
    rows: opts.rows ?? 32,
    cwd: opts.cwd,
    env: opts.env,
  });
}

/** Run the repo's `cotal` binary under a real pty. */
export const cotalPty = (args: string[], opts: PtyOptions): Pty => nodePty([COTAL, ...args], opts);

export const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Strip CSI sequences so a marker can be matched through Ink's repaints. */
export const clean = (s: string): string => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");

const { Terminal } = managerRequire("@xterm/headless") as {
  Terminal: new (options: { cols: number; rows: number; scrollback: number; allowProposedApi: boolean }) => {
    write(data: string, done: () => void): void;
    buffer: { active: { length: number; getLine(index: number): { isWrapped: boolean; translateToString(trim: boolean): string } | undefined } };
    dispose(): void;
  };
};

/** The display `raw` leaves on a `cols` by `rows` terminal, a line the terminal wrapped joined back
 *  into one, so a line wider than the terminal reads as wider. ConPTY can encode padding as cursor
 *  moves, so read the display, not a CSI-stripped byte stream. */
export async function screen(raw: string, cols: number, rows: number): Promise<string> {
  const terminal = new Terminal({ cols, rows, scrollback: 10_000, allowProposedApi: true });
  try {
    await new Promise<void>((done) => terminal.write(raw, done));
    const lines: string[] = [];
    for (let i = 0; i < terminal.buffer.active.length; i++) {
      const line = terminal.buffer.active.getLine(i);
      const text = line?.translateToString(!terminal.buffer.active.getLine(i + 1)?.isWrapped) ?? "";
      if (line?.isWrapped && lines.length) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    return lines.join("\n").trimEnd();
  } finally { terminal.dispose(); }
}

/** One `cotal console` session under a real pty: cumulative output plus a marker poll. */
export class ConsoleSession {
  out = "";
  exited: { code: number } | undefined;
  private readonly p: Pty;
  constructor(args: string[], home: string, extraEnv: Record<string, string> = {}, options: { cols: number; rows: number; cwd?: string } = { cols: 120, rows: 32 }) {
    this.p = cotalPty(["console", ...args], {
      cols: options.cols,
      rows: options.rows,
      cwd: options.cwd ?? repoRoot,
      // XDG_CONFIG_HOME isolates the seed engine's config-rooted store into the suite's own temp
      // home (COTAL_HOME does not relocate it). These are console feature smokes, not seed smokes,
      // so skip reconciliation entirely: cold extension seeding is covered by its own suite and can
      // consume the whole console-paint budget under shard load before the feature under test starts.
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TERM: "xterm-256color", COTAL_HOME: home, XDG_CONFIG_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", ...extraEnv },
    });
    this.p.onData((d) => (this.out += d));
    this.p.onExit((e) => (this.exited = { code: e.exitCode }));
  }
  /** True once `marker` appears in the output past offset `from` (raw or CSI-stripped). */
  async waitFor(marker: string | RegExp, timeoutMs: number, from = 0): Promise<boolean> {
    const hit = (s: string) => (typeof marker === "string" ? s.includes(marker) : marker.test(s));
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const seen = this.out.slice(from);
      if (hit(seen) || hit(clean(seen))) return true;
      if (this.exited) return hit(clean(seen));
      await wait(100);
    }
    return false;
  }
  /** The current output offset, to scope a later `waitFor` to what comes after. */
  mark(): number {
    return this.out.length;
  }
  write(s: string): void {
    this.p.write(s);
  }
  /** Type `s` and let the TUI settle. */
  async keys(s: string, settleMs = 400): Promise<void> {
    this.p.write(s);
    await wait(settleMs);
  }
  /** Open Ctrl+P, type one palette line and submit it. The palette is CONFIRMED open before the line is
   *  typed: an overlay (a detail card, help) eats the first key to close itself, and a line typed
   *  into the global keys instead of the palette would toggle lenses or, worse, reach `D`. */
  async command(line: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let from = this.out.length;
      this.write("\x10");
      if (!(await this.waitFor("Commands", 3_000, from))) {
        if (attempt === 2) throw new Error(`the Ctrl+P palette did not open for ${JSON.stringify(line)}`);
        await wait(300);
        continue;
      }
      // The input mounts a frame after the hint paints, and the typed value reaches its state a
      // frame after that. Both used to be fixed waits, and when either frame was late the Enter
      // was spent on an input that had not taken the line: the palette stayed open with the line
      // sitting in it and the command never ran. Wait for the line to actually PAINT instead.
      from = this.out.length;
      this.write(line);
      if (!(await this.waitFor(line, 3_000, from))) {
        this.write("\x1b");
        await wait(300);
        continue;
      }
      this.write("\r");
      await wait(300);
      if (!(await this.paletteRepaintedOpen())) return;
      this.write("\x1b"); // drop the line that did not run, so the retry starts from a known state
      await wait(300);
    }
    throw new Error(`the Ctrl+P palette did not run ${JSON.stringify(line)}`);
  }

  /** Open the compose prompt, wait for its input to paint, then submit once. Like `command`, every
   *  key is gated by the frame that receives it: a busy Ink render can otherwise spend `c` or Enter
   *  before the corresponding input prompt exists. */
  async compose(text: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      let from = this.out.length;
      this.write("c");
      if (!(await this.waitFor("Enter sends", 3_000, from))) {
        if (attempt === 2) throw new Error("the compose prompt did not open");
        await wait(300);
        continue;
      }
      from = this.out.length;
      this.write(text);
      if (!(await this.waitFor(text, 3_000, from))) {
        this.write("\x1b");
        await wait(300);
        continue;
      }
      this.write("\r");
      await wait(300);
      if (!(await this.composeRepaintedOpen())) return;
      this.write("\x1b");
      await wait(300);
    }
    throw new Error(`the compose prompt did not send ${JSON.stringify(text)}`);
  }

  /** True only when a FRESH paint still shows the palette's hint, which is the one signal that
   *  Enter was not taken. The cumulative buffer keeps every past paint, so an open palette cannot
   *  be read out of it, and silence cannot either: a console that simply stopped repainting would
   *  look identical to one whose palette closed. Absence of evidence is deliberately treated as
   *  closed, because the cost of guessing wrong the other way is running a command twice. */
  private async paletteRepaintedOpen(): Promise<boolean> {
    const from = this.out.length;
    await wait(600);
    return clean(this.out.slice(from)).includes("Commands");
  }
  private async composeRepaintedOpen(): Promise<boolean> {
    const from = this.out.length;
    await wait(600);
    return clean(this.out.slice(from)).includes("Enter sends");
  }
  /** `q`, then wait for the exit; true iff the console exited 0. */
  async quit(timeoutMs = 5_000): Promise<boolean> {
    this.write("q");
    const deadline = Date.now() + timeoutMs;
    while (!this.exited && Date.now() < deadline) await wait(100);
    return this.exited?.code === 0;
  }
  async close(): Promise<void> {
    if (this.exited) return;
    this.p.kill();
    for (let i = 0; i < 30 && !this.exited; i++) await wait(100);
  }
}
