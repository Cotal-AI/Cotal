import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EXIT_WAIT_MS = 8_000;
const EXIT_POLL_MS = 100;
const EXIT_PROBE_MS = 1_000;

// Every tmux call passes `-u`. Without a UTF-8 locale the tmux client writes tabs and non-ASCII
// bytes in its output as `_`, and this driver parses tab-separated listings and pane screens.

/** True if tmux is installed and reachable on PATH. */
export function available(): boolean {
  try {
    execFileSync("tmux", ["-u", "-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`;
}

/** Session name from the surrounding tmux environment. Throws if not inside tmux. */
export function currentSession(): string {
  if (!process.env.TMUX)
    throw new Error("tmux: not inside a tmux session ($TMUX is not set)");
  try {
    return execFileSync("tmux", ["-u", "display-message", "-p", "#S"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    throw new Error(`tmux: couldn't read current session name: ${failureText(err)}`, { cause: err });
  }
}

/** True only when tmux itself says `session` is not on its server, that no server is running, or
 *  that nothing listens at the socket path it would use. Any other failed query throws. */
function hasSession(session: string): boolean {
  try {
    execFileSync("tmux", ["-u", "has-session", "-t", session], { stdio: ["ignore", "ignore", "pipe"] });
    return true;
  } catch (err) {
    if (noServer(err) || isSessionAbsent(err) || noListener(err)) return false;
    throw new Error(`tmux: couldn't check session ${session}: ${failureText(err)}`, { cause: err });
  }
}

/** Ensure a detached tmux session exists. It is created only when tmux says the session is absent or
 *  no server is running; a failed check throws instead of creating. A detached session has no client
 *  to size it, and some tmux builds then treat its window as sizeless, so `split-window` fails with
 *  "size missing". Give it an explicit initial size; tmux resizes to the real client on attach.
 *  Returns the id (`@N`) of the shell window tmux opens a new session with, or undefined when the
 *  session was already there. */
export function ensureSession(session: string, cwd: string): string | undefined {
  if (hasSession(session)) return undefined;
  let out: string;
  try {
    out = execFileSync("tmux", ["-u", "new-session", "-d", "-P", "-F", "#{window_id}", "-s", session, "-x", "200", "-y", "50", "-c", cwd], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    throw new Error(`tmux: couldn't create session ${session}: ${failureText(err)}`, { cause: err });
  }
  if (!/^@\d+$/.test(out)) throw new Error(`tmux: couldn't read the window ID from new-session ("${out}")`);
  return out;
}

/** True if a window named `name` exists in `session`. Name-based — fragile under renames; prefer
 *  {@link windowAliveRef} when you hold a stable `@N` ID. Kept for name-based discovery/cleanup. */
export function windowAlive(session: string, name: string): boolean {
  return listWindows(session).includes(name);
}

/** True if a window with the stable ID `windowId` (`@N`) still exists. Window IDs are server-global,
 *  so we test exact membership in the full window list — surviving renames, unlike {@link windowAlive}
 *  (name match). (Don't use `display-message -t`: for a stale target it silently falls back to the
 *  current window instead of erroring, so it can't detect a closed window.) */
export function windowAliveRef(windowId: string): boolean {
  return windowLines("#{window_id}").includes(windowId);
}

/** True when a tmux call failed because no server is listening on its socket. tmux reports that
 *  as `no server running on <socket>`, and the socket path may itself hold those words, so only the
 *  start of stderr counts. A missing socket or an unsafe socket directory is a failed call. */
function noServer(err: unknown): boolean {
  return String((err as { stderr?: unknown }).stderr ?? "").startsWith("no server running on ");
}

/** True when tmux itself says the named session is not on the server it reached. tmux reports that
 *  as `can't find session: <name>`, and the socket path or the name may itself hold those words, so
 *  only the start of stderr counts. */
function isSessionAbsent(err: unknown): boolean {
  return String((err as { stderr?: unknown }).stderr ?? "").startsWith("can't find session: ");
}

/** True when tmux could not connect because nothing is bound at its socket path. tmux reports a
 *  failed connect as `error connecting to <socket> (<reason>)`, and it gives that same report for a
 *  path where no server has ever listened and for a live server whose socket file was moved aside.
 *  The two differ in the kernel: a server stays bound at the path it listened on, so the bind table
 *  still names that path after the file is gone, and creating a session there would start a second
 *  server beside the one holding the seats. A path whose file is present failed for another reason,
 *  such as a refused permission, and is not absence. */
function noListener(err: unknown): boolean {
  const socket = /^error connecting to (.+) \([^()]*\)$/.exec(stderrOf(err).split("\n")[0] ?? "")?.[1];
  if (socket === undefined || existsSync(socket)) return false;
  return !listenerBoundAt(socket);
}

/** True when a Unix socket is bound and listening at `path`. Linux lists every Unix socket in
 *  /proc/net/unix as `Num RefCount Protocol Flags Type St Inode Path`, with St 01 for a listener and
 *  the path it bound, which outlives a rename of the socket file. No other platform exposes the bind
 *  table, so there a missing socket file reads as no listener, as tmux itself reads it. */
function listenerBoundAt(path: string): boolean {
  if (process.platform !== "linux") return false;
  return readFileSync("/proc/net/unix", "utf8").split("\n").some((line) => {
    // Only the seven metadata fields are whitespace-separated; keep the path verbatim.
    const entry = /^(?:\S+\s+){5}(\S+)\s+\S+\s+(.*)$/.exec(line);
    return entry?.[1] === "01" && entry[2] === path;
  });
}

function stderrOf(err: unknown): string {
  return String((err as { stderr?: unknown }).stderr ?? "");
}

/** A failed tmux call's text: tmux's stderr, then Node's message, which names the command. */
function failureText(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown };
  return `${String(e.stderr ?? "")} ${String(e.message ?? "")}`.trim();
}

/** The running tmux server's pid, or undefined when no server is running. */
export function serverPid(opts: { timeoutMs?: number } = {}): string | undefined {
  try {
    return execFileSync("tmux", ["-u", "display-message", "-p", "#{pid}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeoutMs,
      // SIGKILL, because Node waits for a timed-out child to exit, and one that handles SIGTERM would
      // outlast the timeout.
      killSignal: "SIGKILL",
    }).trim();
  } catch (err) {
    if (noServer(err)) return undefined;
    throw new Error(`tmux: couldn't read the server pid: ${failureText(err)}`, { cause: err });
  }
}

/** Sessions holding window `windowId` (a window can be linked into more than one), or none once its
 *  server no longer lists it. Like {@link paneState}, a failed listing throws instead of reading as
 *  gone. */
export function windowSessions(windowId: string): string[] {
  return windowLines("#{window_id} #{session_name}")
    .filter((l) => l.startsWith(`${windowId} `))
    .map((l) => l.slice(windowId.length + 1));
}

/** Every window on the server in `format`, one line for each session holding it, or none when no
 *  server is running. A failed listing throws instead of reading as no windows. */
function windowLines(format: string): string[] {
  try {
    return execFileSync("tmux", ["-u", "list-windows", "-a", "-F", format], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EXIT_PROBE_MS,
    })
      .split("\n")
      .filter(Boolean);
  } catch (err) {
    if (noServer(err)) return [];
    throw new Error(`tmux: couldn't list windows: ${failureText(err)}`, { cause: err });
  }
}

/** The window holding pane `paneId`, or undefined once its server no longer lists the pane. A pane
 *  that exited under `remain-on-exit` is still listed, so it still has a window. Like
 *  {@link paneState}, a failed listing throws instead of reading as gone. */
export function paneWindow(paneId: string): string | undefined {
  try {
    return execFileSync("tmux", ["-u", "list-panes", "-a", "-F", "#{pane_id} #{window_id}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EXIT_PROBE_MS,
    })
      .split("\n")
      .find((l) => l.startsWith(`${paneId} `))
      ?.slice(paneId.length + 1);
  } catch (err) {
    if (noServer(err)) return undefined;
    throw new Error(`tmux: couldn't list the window holding pane ${paneId}: ${failureText(err)}`, { cause: err });
  }
}

/** The process tmux started in pane `paneId` of the server whose pid is `server`, or undefined when that server lists no
 *  such pane. Like {@link paneState}, a failed listing throws. */
export function panePid(paneId: string, server: string): string | undefined {
  try {
    return execFileSync("tmux", ["-u", "list-panes", "-a", "-F", "#{pid} #{pane_id} #{pane_pid}"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EXIT_PROBE_MS,
      killSignal: "SIGKILL",
    })
      .split("\n")
      .find((l) => l.startsWith(`${server} ${paneId} `))
      ?.split(" ")[2];
  } catch (err) {
    if (noServer(err)) return undefined;
    throw new Error(`tmux: couldn't list the process of pane ${paneId}: ${failureText(err)}`, { cause: err });
  }
}

export type PaneState = "running" | "exited";

/** A missing or different server proves exit only when the recorded server is gone too. */
function missingServerState(paneId: string, server: string | undefined): PaneState {
  if (server === undefined) return "exited";
  try {
    process.kill(Number(server), 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return "exited";
    throw err;
  }
  throw new Error(`tmux: couldn't prove pane ${paneId} exited: recorded server ${server} still runs but does not answer here`);
}

/** Authoritative process state for a stable pane ID, optionally bound to its opening server.
 * A successful listing that no longer contains the pane proves exit; `pane_dead=1` also handles
 * `remain-on-exit`. The server identity is read in that same listing, so reused pane ids cannot
 * name a replacement seat. Provider/permission failures still throw. */
export function paneState(paneId: string, server?: string): PaneState {
  let panes: string;
  try {
    const format = server === undefined ? "#{pane_id} #{pane_dead}" : "#{pid} #{pane_id} #{pane_dead}";
    panes = execFileSync("tmux", ["-u", "list-panes", "-a", "-F", format], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EXIT_PROBE_MS,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    // A missing socket is unknown, while tmux's own no-server answer can prove exit.
    if (noServer(err)) return missingServerState(paneId, server);
    throw new Error(`tmux: couldn't prove pane ${paneId} exited: ${failureText(err)}`, { cause: err });
  }
  for (const line of panes.split("\n").filter(Boolean)) {
    const fields = line.trim().split(/\s+/);
    if (server !== undefined && fields.shift() !== server) return missingServerState(paneId, server);
    const [id, dead] = fields;
    if (id === paneId) return dead === "1" ? "exited" : "running";
  }
  return "exited";
}

/** The text pane `paneId` (`%N`) of the server whose pid is `server` shows now, or undefined once it
 *  has exited or that server is gone. */
export function capturePane(paneId: string, server: string): string | undefined {
  let screen: string;
  try {
    screen = execFileSync("tmux", ["-u", "capture-pane", "-p", "-t", paneId], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: EXIT_PROBE_MS,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    if (paneState(paneId) === "exited") return undefined;
    throw new Error(`tmux: couldn't capture pane ${paneId}: ${failureText(err)}`, { cause: err });
  }
  // capture-pane also reads a pane kept after its process exited (`remain-on-exit`); a pane still
  // running on `server` after the capture was running during it. A later server reuses pane ids.
  return paneState(paneId) === "exited" || serverPid({ timeoutMs: EXIT_PROBE_MS }) !== server ? undefined : screen;
}

/** Bounded polling over tmux's authoritative pane inventory. */
export async function waitForPaneExit(
  paneId: string,
  opts: {
    timeoutMs?: number;
    pollMs?: number;
    server?: string;
  } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? EXIT_WAIT_MS;
  const pollMs = opts.pollMs ?? EXIT_POLL_MS;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (paneState(paneId, opts.server) === "exited") return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`tmux: pane ${paneId} did not exit within ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, remaining)));
  }
}

/** True when a close failed because its window or session is already gone. tmux reports that as
 *  `can't find window: <target>` or `can't find session: <name>`, and the socket path or the target
 *  may itself hold those words, so only the start of stderr counts. */
function isWindowGone(err: unknown): boolean {
  return /^can't find (window|session): /.test(String((err as { stderr?: unknown }).stderr ?? ""));
}

/** The stable refs for a freshly-opened window: its window ID (`@N`) and the ID of its initial
 *  (only) pane (`%N`). Both survive renames/reorders — drive later close/split/send/refs calls off
 *  these, not the mutable `session:name` target or pane indexes. */
export interface WindowRefs {
  windowId: string;
  paneId: string;
  /** The tmux server's pid. Window and pane IDs restart with a new server, so a reference that
   *  outlives this server must carry it. */
  serverPid: string;
  /** The process tmux started in the pane. */
  panePid: string;
}

/** Open a new tmux window `name` in `session` running `command` (a shell string).
 *  Created detached (unfocused) by default; pass `focus: true` to switch to it.
 *  Returns the stable window ID (`@N`) and its initial pane ID (`%N`). */
export function openWindow(
  session: string,
  name: string,
  command: string,
  cwd: string,
  opts: { focus?: boolean } = {},
): WindowRefs {
  // Trailing `:` forces a target-*session* + next free index. A bare numeric session name (the
  // default `tmux new` session is "0") would otherwise be read as window-index 0 → "index 0 in use".
  const args = ["new-window", "-t", `${session}:`, "-n", name, "-c", cwd];
  if (!(opts.focus ?? false)) args.push("-d");
  // -P -F prints the new window + pane IDs before returning — stable across renames and reorders.
  args.push("-P", "-F", "#{window_id} #{pane_id} #{pid} #{pane_pid}", command);
  const out = execFileSync("tmux", ["-u", ...args], { encoding: "utf8" }).trim();
  const [windowId, paneId, serverPid, panePid] = out.split(/\s+/);
  if (!windowId || !paneId || !serverPid || !panePid)
    throw new Error(`tmux: couldn't read window/pane IDs from new-window ("${out}")`);
  return { windowId, paneId, serverPid, panePid };
}

/** Split `target` (a window ID `@N`, or session:window) creating a new pane running `command`.
 *  Returns the new pane's stable ID (`%N`). Direction:
 *  `"horizontal"` → stacked top/bottom rows (tmux `-v`, the default);
 *  `"vertical"` → side-by-side columns (tmux `-h`).
 *  `ratio` is the first pane's fraction — the new pane gets `(1 - ratio)`. */
export function splitWindow(
  target: string,
  command: string,
  cwd: string,
  direction: "vertical" | "horizontal",
  ratio?: number,
): string {
  const args = ["split-window", "-t", target, "-c", cwd];
  if (direction === "vertical") args.push("-h"); // side-by-side columns = tmux -h
  // `-l <n>%` is the modern size syntax; the old `-p <n>` is deprecated and errors "size missing"
  // on tmux 3.4. The new pane gets (1 - ratio); the first keeps `ratio`.
  if (ratio !== undefined) args.push("-l", `${Math.round((1 - ratio) * 100)}%`);
  // -P -F prints the new pane's ID — use it as a stable target (pane indexes shift under
  // `pane-base-index` and renumber on close).
  args.push("-P", "-F", "#{pane_id}", command);
  return execFileSync("tmux", ["-u", ...args], { encoding: "utf8" }).trim();
}

/** Focus a window by target (`session:name` or window ID). */
export function selectWindow(target: string): void {
  try {
    execFileSync("tmux", ["-u", "select-window", "-t", target], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (err) {
    throw new Error(`tmux: couldn't select window ${target}: ${failureText(err)}`, { cause: err });
  }
}

/** tmux arguments that run command `args` only on the server whose pid is `server`, when one is given.
 *  A later server reuses window and pane ids, so an id kept from an earlier server can name another
 *  window; tmux checks its pid in the same command. */
function onServer(server: string | undefined, args: string[]): string[] {
  return server === undefined ? args : ["if-shell", "-F", `#{==:#{pid},${server}}`, args.map(shellQuote).join(" ")];
}

/** Kill a tmux window by target (window ID `@N`, or `session:name`). Idempotent: already-gone is a no-op. */
export function closeWindow(target: string): void {
  try {
    execFileSync("tmux", ["-u", "kill-window", "-t", target], { stdio: "pipe" });
  } catch (err) {
    if (isWindowGone(err)) return;
    throw err;
  }
}

/** Kill pane `paneId` (`%N`) wherever it is now, on server `opts.server` only when given. Idempotent:
 *  already-gone is a no-op. */
export function closePane(paneId: string, opts: { timeoutMs?: number; server?: string } = {}): void {
  try {
    execFileSync("tmux", ["-u", ...onServer(opts.server, ["kill-pane", "-t", paneId])], {
      stdio: "pipe",
      timeout: opts.timeoutMs,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    // The socket path may hold these words too, so only the start of stderr counts.
    if (/^can't find pane: /.test(String((err as { stderr?: unknown }).stderr ?? ""))) return;
    if (opts.server !== undefined && noServer(err) && missingServerState(paneId, opts.server) === "exited") return;
    throw err;
  }
}

/** Kill window `windowId` (`@N`) only while `session` holds it and pane `paneId` (`%N`) is in it or
 *  gone, and report whether it was killed. tmux checks and kills in one command, so a pane or window
 *  that moves after the caller's own listing cannot pass a stale check and lose its window. */
export function closeWindowIfHeld(session: string, windowId: string, paneId: string): boolean {
  // Non-empty while any session lists the pane in another window.
  const paneElsewhere = `#{S:#{W:#{P:#{?#{==:#{pane_id},${paneId}},#{?#{==:#{window_id},${windowId}},,1},}}}}`;
  // kill-window's own exact (`=`) target checks the session: if-shell runs its command even when its
  // `-t` names no window. tmux quotes a command string as sh does.
  const kill = `kill-window -t ${shellQuote(`=${session}:${windowId}`)}`;
  try {
    const out = execFileSync("tmux", ["-u", "if-shell", "-F", `#{?${paneElsewhere},0,1}`, kill, "display-message -p refused"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return out.trim() !== "refused";
  } catch (err) {
    if (isWindowGone(err)) return false;
    throw err;
  }
}

/** Window names open in `session`, or none once no server is running. */
export function listWindows(session: string): string[] {
  // tmux escapes a tab in a session name, so the first tab ends it; a window name can hold one.
  const prefix = `${session}\t`;
  return windowLines("#{session_name}\t#{window_name}")
    .filter((l) => l.startsWith(prefix))
    .map((l) => l.slice(prefix.length));
}

/** Stable window IDs (`@N`) of every window in `session` whose name is exactly `label`. */
export function windowRefs(session: string, label: string): string[] {
  return windowLines("#{window_id}\t#{session_name}\t#{window_name}").flatMap((l) => {
    const tab = l.indexOf("\t");
    return l.slice(tab + 1) === `${session}\t${label}` ? [l.slice(0, tab)] : [];
  });
}

/** Render `env` as shell-safe `KEY='value'` pairs. tmux (like cmux) shell-renders env into the
 *  command line — pty passes it structurally — so reject any KEY that isn't a valid env identifier
 *  before rendering, rather than splice an attacker-influenced name into the command. Shipped
 *  connectors only generate safe names today; this is defense-in-depth. */
function envPairs(env: Record<string, string>): string[] {
  return Object.entries(env).map(([k, v]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      throw new Error(`tmux: refusing to render unsafe env var name ${JSON.stringify(k)}`);
    return `${k}=${shellQuote(v)}`;
  });
}

/** Shell command string that runs `command args` with `env -i` isolation — only the given
 *  `env` entries reach the process (the tmux server's inherited env is stripped). */
export function isolatedCommand(
  env: Record<string, string>,
  command: string,
  args: string[],
): string {
  return ["env", "-i", ...envPairs(env), shellQuote(command), ...args.map(shellQuote)].join(" ");
}

/** Shell command string that runs `command args` with extra `env` merged into the inherited env. */
export function mergedCommand(
  env: Record<string, string>,
  command: string,
  args: string[],
): string {
  return ["env", ...envPairs(env), shellQuote(command), ...args.map(shellQuote)].join(" ");
}

/** Wrap a secret-bearing command body (e.g. an {@link isolatedCommand} `env -i KEY='val' … cmd`) in a
 *  private launcher script and return a `bash` invocation of it. tmux runs the command we hand it as a
 *  process argument — visible to any local `ps`/`tmux list-panes` — so passing the rendered `env`
 *  inline would leak the agent's creds + control token (and any model-provider key). Instead the body
 *  lives in a fresh 0o700 temp dir as a 0o600 (owner-only) script; tmux only ever sees `bash <path>`,
 *  and the secrets are read from the file, never the command line. The script removes its directory
 *  before it execs, so the secrets stay on disk only until bash opens it, and exits instead of running
 *  the agent when the removal fails; a caller whose tmux command fails removes `dir` itself, since
 *  nothing will run the script. */
export function privateLaunch(commandBody: string): { command: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "cotal-tmux-"));
  const scriptPath = join(dir, "launch.sh");
  writeFileSync(scriptPath, `#!/usr/bin/env bash\nrm -rf -- ${shellQuote(dir)} || exit\nexec ${commandBody}\n`, { mode: 0o600 });
  return { command: `bash ${shellQuote(scriptPath)}`, dir };
}

/** Type literal text into a tmux target, on server `opts.server` only when given.
 *  `-l` bypasses tmux's key-name lookup; `--` guards against text starting with `-`. */
export function send(text: string, target: string, opts: { timeoutMs?: number; server?: string } = {}): void {
  try {
    execFileSync("tmux", ["-u", ...onServer(opts.server, ["send-keys", "-l", "-t", target, "--", text])], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: opts.timeoutMs,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    throw new Error(`tmux: couldn't send text to ${target}: ${failureText(err)}`, { cause: err });
  }
}

/** Send a named key sequence (e.g. `"Enter"`, `"C-c"`) to a tmux target, on server `opts.server` only
 *  when given. `--` guards against key names starting with `-`. */
export function sendKey(key: string, target: string, opts: { timeoutMs?: number; server?: string } = {}): void {
  try {
    execFileSync("tmux", ["-u", ...onServer(opts.server, ["send-keys", "-t", target, "--", key])], {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: opts.timeoutMs,
      killSignal: "SIGKILL",
    });
  } catch (err) {
    throw new Error(`tmux: couldn't send key to ${target}: ${failureText(err)}`, { cause: err });
  }
}
