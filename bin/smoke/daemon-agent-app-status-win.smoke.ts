/** The account status the desktop bridge reads for Codex on Windows, through the built CLI. The bridge runs Codex from `COTAL_CODEX_BIN`
 *  when that names a program (the Windows selection's own override), so each cell points it at a stand-in of its own and reads the row
 *  `agent-apps` answers. A `.cmd` goes through cmd.exe as the bridge sends every batch file, and a `.exe` runs directly. The stand-ins
 *  write fixed synthetic bytes and start no login: a marker file proves it. Fixture evidence, never the maker's own output. */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { createSuite } from "./sentinel.mjs";

if (process.platform !== "win32") skipSuite("daemon-agent-app-status-win: the batch-file path through cmd.exe exists only on Windows");

const { check, finish } = createSuite();
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-app-status-win-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

interface Frame { event?: string; ok?: boolean; result?: { apps?: { name: string; state: string }[] }; error?: { code: string } }

/** One `agent-apps` request through the built bridge with Codex pointed at `program`; the codex row's state, or what refused it. */
function stateWith(name: string, program: string): Promise<string> {
  const home = join(root, name);
  mkdirSync(join(home, "cotal"), { recursive: true });
  const env = smokeTelemetryEnv({ ...process.env, COTAL_HOME: join(home, "cotal"), COTAL_CODEX_BIN: program, DO_NOT_TRACK: "1" });
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "daemon", "desktop"], { env, cwd: home, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let out = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${name}: the bridge did not answer`)); }, 120_000);
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.stderr.resume();
    child.once("close", () => {
      clearTimeout(timer);
      const last = out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame).at(-1);
      resolve(last?.ok === true ? (last.result?.apps?.find(app => app.name === "codex")?.state ?? "no codex row") : `refused:${last?.error?.code}`);
    });
    child.stdin.end(`${JSON.stringify({ op: "agent-apps" })}\r\n`);
  });
}

const lines = (...rows: string[]) => `${rows.join("\r\n")}\r\n`;

/** A batch stand-in. `login status` jumps to `status`, whose lines the cell gives; a plain `login` leaves a marker and exits 0. */
function batch(name: string, status: string[]): { program: string; started: () => boolean } {
  const dir = join(root, `${name}-bin`);
  mkdirSync(dir, { recursive: true });
  const program = join(dir, "codex.cmd");
  writeFileSync(program, lines(
    "@echo off",
    `if "%1"=="--version" (echo codex-cli 0.1.0& exit /b 0)`,
    `if "%1"=="login" if "%2"=="status" goto status`,
    `if "%1"=="login" (echo x> "%~dp0login-started"& exit /b 0)`,
    "exit /b 2",
    ":status",
    ...status,
  ));
  return { program, started: () => existsSync(join(dir, "login-started")) };
}

try {
  // The exact stand-in batch file: no login prints the text on stderr and exits 1, and the bridge reads it as signed out.
  const positive = batch("positive", ["echo Not logged in>&2", "exit /b 1"]);
  const signedOut = await stateWith("positive", positive.program);
  check("a batch file that prints the no-login text on stderr and exits 1 reads signed out", signedOut === "signed-out", signedOut);
  check("and it starts no login", !positive.started());

  // The shell's own failure: the batch file's last command is one cmd.exe cannot run, so cmd.exe prints its own error and ends with its own
  // code. Whatever that code is, the text is not the maker's, so the row cannot read signed out.
  const failing = batch("shell", ["missing-command-for-the-status-check"]);
  const shellFailure = await stateWith("shell", failing.program);
  check("a batch file whose shell step fails reads unable to check", shellFailure === "auth-unknown", shellFailure);
  check("and it starts no login", !failing.started());

  // A program run directly, with no cmd.exe: node's own error for a script it cannot find exits 1 with text of its own.
  const direct = join(root, "direct-bin");
  mkdirSync(direct, { recursive: true });
  const exe = join(direct, "codex.exe");
  copyFileSync(process.execPath, exe);
  const own = await stateWith("direct", exe);
  check("a program run directly whose own error exits 1 with its own text reads unable to check", own === "auth-unknown", own);
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
