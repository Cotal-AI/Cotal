import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { format, stripVTControlCharacters } from "node:util";
import { CommandFailure } from "@cotal-ai/workspace";

export const codexWindowsInstaller = "https://chatgpt.com/codex/install.ps1";
export const codexReplaceBlocked = "Cannot replace older standalone install without confirmation:";
const replacePrompt = "Replace it with the current Codex setup now? [y/N]:";
const npmPrompt = "Uninstall the existing npm-managed Codex now? [y/N]:";
const launchPrompt = "Start Codex now? [y/N]:";
const installedLine = /^Codex CLI \S+ installed successfully\.$/;
const olderInstallLine = /^==> We found an older Codex install at (.+)$/;
const questionLine = /\?\s*(?:\[[^\]]+\])?\s*:?$|\?[^\r\n]*:\s*$|\[(?:y(?:es)?\s*[/|]\s*n(?:o)?|n(?:o)?\s*[/|]\s*y(?:es)?)\]\s*:?$/i;
const stopTimeoutMs = 10_000;
const promptQuietMs = 750;
function trace(message: string, ...args: unknown[]): void {
  if (process.env.COTAL_SMOKE_CODEX_CONSOLE === "1" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted") {
    process.stderr.write(`[Codex console] ${format(message, ...args)}\n`);
  }
}

type Emit = (line: string) => void;

/** Approve one matching replacement and decline npm removal only after the new junction exists. */
export function codexReplacementConsole(dir: string, write: Emit, progress: Emit, replaced: () => boolean) {
  let pending = "", target: string | undefined;
  let confirmed = false;
  let completed = false, declinedNpm = false, answered = false;
  const inspect = (line: string, complete: boolean, quiet = false) => {
    if (!line || answered) return;
    if (complete) {
      target = olderInstallLine.exec(line)?.[1] ?? target;
      completed ||= installedLine.test(line);
    }
    if (!confirmed && line === replacePrompt && target?.toLowerCase() === dir.toLowerCase()) {
      confirmed = answered = true;
      write("y\r");
      progress("Replacing the older Codex installation…");
    } else if (line === npmPrompt && confirmed && !declinedNpm && replaced()) {
      declinedNpm = answered = true;
      write("n\r");
      trace("declined npm removal after verifying the replacement");
    } else if (quiet || (questionLine.test(line) && (complete || ![replacePrompt, npmPrompt, launchPrompt].some(prompt => prompt !== line && prompt.startsWith(line))))) {
      return { question: line, installed: confirmed && completed && line === launchPrompt };
    }
  };
  const tail = () => stripVTControlCharacters(pending).trim();
  return {
    get confirmed() { return confirmed; },
    get awaitingLine() { return !answered && !!tail(); },
    quiet() { return inspect(tail(), false, true); },
    push(chunk: string) {
      const lines = (pending + chunk).split("\n");
      pending = lines.pop() ?? "";
      if (pending.length > 4096) return { question: "The installer left an oversized line waiting for input.", installed: false };
      for (const raw of lines) {
        const stop = inspect(stripVTControlCharacters(raw).trim(), true);
        answered = false;
        if (stop) return stop;
      }
      return inspect(tail(), false);
    },
  };
}

export function codexReplacementFailure(reason: string, detail = "", recovery?: "folder" | "path"): CommandFailure {
  return new CommandFailure("failed", "OPERATION_FAILED", reason, { native: { code: "CODEX_REPLACE_FAILED", detail: recovery ? { recovery, output: detail } : detail } });
}

/** A stop is confirmed only when taskkill succeeds and the console exits before the deadline. */
export function stopCodexConsole(taskkill: string, pid: number, exited: Promise<number>, close: () => void,
  kill: (file: string, args: string[], options: { windowsHide: true; timeout: number }, callback: (error: Error | null) => void) => void = execFile) {
  return new Promise<{ code: number; stopFailure?: string }>(resolve => {
    const timer = setTimeout(() => {
      try { close(); } catch { /* The console may have already exited. */ }
      resolve({ code: -1, stopFailure: "Cotal couldn’t confirm that OpenAI’s installer stopped; wait for it to close before trying again." });
    }, stopTimeoutMs);
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    kill(taskkill, ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: stopTimeoutMs }, error => {
      if (error) return;
      void exited.then(code => {
        clearTimeout(timer);
        resolve({ code });
      });
    });
  });
}

export async function replaceStandaloneCodex(powershell: string, taskkill: string, command: string, dir: string, env: NodeJS.ProcessEnv, timeoutMs: number, progress: Emit, clean: (line: string) => string) {
  try {
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (!folder?.isDirectory() || folder.isSymbolicLink() || !["codex.exe", "rg.exe"].every(name => lstatSync(win32.join(dir, name), { throwIfNoEntry: false })?.isFile())) {
      throw codexReplacementFailure("The older Codex installation is no longer at the expected location.");
    }
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw codexReplacementFailure("Check that your Windows account can access the older Codex installation, then try again.");
  }
  const result = await runReplacementConsole(powershell, taskkill, command, dir, env, timeoutMs, progress, clean).catch(error => {
    throw codexReplacementFailure("Cotal couldn’t start OpenAI’s Codex installer.", clean(String(error)));
  });
  const detail = result.tail.join("\n");
  if (result.stopFailure) throw codexReplacementFailure(result.stopFailure, detail);
  if (result.unexpectedPrompt) throw codexReplacementFailure("Cotal stopped because OpenAI’s installer asked a question it could not approve.", `${result.unexpectedPrompt}\n${detail}`);
  if (detail.includes("Could not download OpenAI’s Codex installer")) throw codexReplacementFailure("Check your internet connection because Cotal couldn’t download OpenAI’s Codex installer.", detail);
  if (result.timedOut) throw codexReplacementFailure("OpenAI’s installer took too long and was stopped.", detail);
  if (detail.includes("Refusing to replace non-empty directory")) throw codexReplacementFailure("Move any unrelated files out of the older Codex folder before updating it.", detail, "folder");
  if (/being used by another process|sharing violation/i.test(detail)) throw codexReplacementFailure("Close any running Codex processes before updating the older installation.", detail);
  if (detail.includes(codexReplaceBlocked)) throw codexReplacementFailure("OpenAI’s installer did not accept the replacement confirmation.", detail);
  if (result.code !== 0 && !result.installed) throw codexReplacementFailure("OpenAI’s installer stopped before completing the Codex update.", detail);
  let replaced = false;
  try { replaced = result.confirmed && lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true; }
  catch { throw codexReplacementFailure("Cotal couldn’t read the Codex installation after the update.", detail); }
  if (!replaced) throw codexReplacementFailure("OpenAI’s installer did not confirm that it replaced the older Codex.", detail);
  return { code: 0, timedOut: false, tail: result.tail };
}

async function runReplacementConsole(powershell: string, taskkill: string, command: string, dir: string, env: NodeJS.ProcessEnv, timeoutMs: number, progress: Emit, clean: (line: string) => string) {
  const { spawn } = await import("@lydell/node-pty");
  const args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")];
  const proc = spawn(powershell, args, { cwd: homedir(), env, cols: 512, rows: 24, useConptyDll: true });
  // The pinned node-pty only disposes this worker on data received after kill().
  // A PowerShell refusal can close the output pipe before kill() is called.
  const { _agent: agent } = proc as typeof proc & {
    _agent: { inSocket: { destroy(): void }; _conoutSocketWorker: { dispose(): void } };
  };
  let closed = false;
  const closeConsole = () => {
    if (closed) return;
    closed = true;
    try { proc.kill(); }
    finally {
      agent.inSocket.destroy();
      agent._conoutSocketWorker.dispose();
      trace("closed ConPTY input and scheduled output worker disposal (pid %d)", proc.pid);
    }
  };
  const prompts = codexReplacementConsole(dir, input => proc.write(input), progress, () => {
    try { return lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true && lstatSync(win32.join(dir, "codex.exe"), { throwIfNoEntry: false })?.isFile() === true; }
    catch { return false; }
  });
  return new Promise<{ code: number; timedOut: boolean; confirmed: boolean; installed: boolean; tail: string[]; unexpectedPrompt?: string; stopFailure?: string }>(resolve => {
    let output = "", timedOut = false, stopping = false, installed = false;
    let unexpectedPrompt: string | undefined;
    let promptTimer: ReturnType<typeof setTimeout> | undefined;
    let recordExit!: (code: number) => void;
    const exited = new Promise<number>(resolveExit => { recordExit = resolveExit; });
    const finish = (code: number, stopFailure?: string) => {
      clearTimeout(timer);
      clearTimeout(promptTimer);
      clearInterval(watch);
      trace("console settled: exit=%d, stop unconfirmed=%s", code, !!stopFailure);
      resolve({ code, stopFailure, timedOut, confirmed: prompts.confirmed, installed, unexpectedPrompt, tail: stripVTControlCharacters(output).split(/[\r\n]+/).map(clean).filter(line => line && !/^==> (?:Current PowerShell session:|Future PowerShell windows:)/i.test(line)).slice(-40) });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      clearTimeout(promptTimer);
      void stopCodexConsole(taskkill, proc.pid, exited, closeConsole).then(result => finish(result.code, result.stopFailure));
    };
    const handlePrompt = (prompt: ReturnType<typeof prompts.push>) => {
      if (prompt) {
        installed = prompt.installed;
        if (!installed) unexpectedPrompt = clean(prompt.question);
        stop();
      }
    };
    proc.onData(chunk => {
      output = (output + chunk).slice(-16_384);
      if (stopping) return;
      handlePrompt(prompts.push(chunk));
      if (!stripVTControlCharacters(chunk).trim() && !chunk.includes("\n")) return;
      clearTimeout(promptTimer);
      if (!stopping && prompts.awaitingLine) promptTimer = setTimeout(() => handlePrompt(prompts.quiet()), promptQuietMs);
    });
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const caller = process.ppid;
    const watch = setInterval(() => { try { process.kill(caller, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") stop(); } }, 2_000);
    const exit = proc.onExit(({ exitCode }) => {
      exit.dispose();
      trace("ConPTY output closed: pid=%d, exit=%d", proc.pid, exitCode);
      try { closeConsole(); } catch { /* The native console may already be gone. */ }
      recordExit(exitCode);
      if (!stopping) finish(exitCode);
    });
  });
}
