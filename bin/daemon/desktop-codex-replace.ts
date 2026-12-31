import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { cancelled } from "./cancelled.js";
import { CommandFailure, discardCodexReplacementJournal, writeCodexReplacementJournal } from "@cotal-ai/workspace";

export const codexWindowsInstaller = "https://chatgpt.com/codex/install.ps1";
export const codexReplaceBlocked = "Cannot replace older standalone install without confirmation:";
const replacePrompt = "Replace it with the current Codex setup now? [y/N]:";
const removalPrompts = ["npm", "bun"].map(manager => [`Uninstall the existing ${manager}-managed Codex now? [y/N]:`, manager] as const);
const launchPrompt = "Start Codex now? [y/N]:";
const installedLine = /^Codex CLI \S+ installed successfully\.$/;
const olderInstallLine = /^==> We found an older Codex install at (.+)$/;
const questionLine = /\?\s*(?:\[[^\]]+\])?\s*:?$|\?[^\r\n]*:\s*$|\[(?:y(?:es)?\s*[/|]\s*n(?:o)?|n(?:o)?\s*[/|]\s*y(?:es)?)\]\s*:?$/i;
const stopTimeoutMs = 10_000;
const promptQuietMs = 750;

type Emit = (line: string) => void;

/** Approve one matching replacement and decline package removal only after the new junction exists. */
export function codexReplacementConsole(dir: string, write: Emit, progress: Emit, replaced: () => boolean) {
  let pending = "", target: string | undefined;
  let confirmed = false;
  let completed = false, declinedRemoval = false, answered = false;
  const inspect = (line: string, complete: boolean, quiet = false) => {
    if (!line || answered) return;
    if (complete) {
      target = olderInstallLine.exec(line)?.[1] ?? target;
      completed ||= installedLine.test(line);
    }
    const manager = removalPrompts.find(([prompt]) => prompt === line)?.[1];
    if (!confirmed && line === replacePrompt && target?.toLowerCase() === dir.toLowerCase()) {
      confirmed = answered = true;
      write("y\r");
      progress("Replacing the older Codex installation…");
    } else if (manager && confirmed && !declinedRemoval && replaced()) {
      declinedRemoval = answered = true;
      write("n\r");
      progress(`Keeping your ${manager}-managed Codex installation…`);
    } else if (quiet || (questionLine.test(line) && (complete || ![replacePrompt, launchPrompt, ...removalPrompts.map(([prompt]) => prompt)].some(prompt => prompt !== line && prompt.startsWith(line))))) {
      return { question: line, installed: confirmed && completed && line === launchPrompt,
        differentFolder: line === replacePrompt && target !== undefined && target.toLowerCase() !== dir.toLowerCase() };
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

export function codexReplacementFailure(reason: string, detail = "", recovery?: "folder" | "check-again"): CommandFailure {
  return new CommandFailure("failed", "OPERATION_FAILED", reason, { native: { code: "CODEX_REPLACE_FAILED", detail: recovery ? { recovery, output: detail } : detail } });
}

/** Wait for the console to exit even if taskkill races a natural exit. */
export function stopCodexConsole(taskkill: string, pid: number, exited: Promise<number>, exitCode: () => number | undefined, close: () => void,
  kill: (file: string, args: string[], options: { cwd: string; windowsHide: true; timeout: number }, callback: (error: Error | null) => void) => void = execFile) {
  const alreadyExited = exitCode();
  if (alreadyExited !== undefined) return Promise.resolve<{ code: number; stopFailure?: string }>({ code: alreadyExited });
  return new Promise<{ code: number; stopFailure?: string }>(resolve => {
    const timer = setTimeout(() => {
      try { close(); } catch { /* The console may have already exited. */ }
      resolve({ code: -1, stopFailure: "Cotal couldn’t confirm that OpenAI’s installer stopped; wait for it to close before trying again." });
    }, stopTimeoutMs);
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    kill(taskkill, ["/T", "/F", "/PID", String(pid)], { cwd: win32.dirname(taskkill), windowsHide: true, timeout: stopTimeoutMs }, () => {
      void exited.then(code => {
        clearTimeout(timer);
        resolve({ code });
      });
    });
  });
}

export function requireOlderCodexFolder(dir: string): void {
  try {
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (!folder?.isDirectory() || folder.isSymbolicLink() || !["codex.exe", "rg.exe"].every(name => lstatSync(win32.join(dir, name), { throwIfNoEntry: false })?.isFile())) {
      throw codexReplacementFailure("The older Codex installation is no longer at the expected location. Choose Check again.", "", "check-again");
    }
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw codexReplacementFailure("Check that your Windows account can access the older Codex installation, then try again.");
  }
}

function oldFolderStays(dir: string): boolean {
  try { return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() === true; }
  catch { return false; }
}

export async function replaceStandaloneCodex(powershell: string, taskkill: string, command: string, dir: string, env: NodeJS.ProcessEnv, timeoutMs: number, progress: Emit, clean: (line: string) => string, signal?: AbortSignal) {
  requireOlderCodexFolder(dir);
  const runId = randomUUID();
  const result = await runReplacementConsole(powershell, taskkill, command, dir, env, timeoutMs, progress, clean, runId, signal).catch(error => {
    if (error instanceof CommandFailure) throw error;
    throw codexReplacementFailure("Cotal couldn’t start OpenAI’s Codex installer.", clean(String(error)));
  });
  const detail = result.tail.join("\n");
  if (result.stopFailure) throw codexReplacementFailure(result.stopFailure, detail);
  let beforeSwap = false;
  if (result.confirmed) {
    try { beforeSwap = lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() !== true; }
    catch { /* An unreadable folder cannot establish that the swap did not happen. */ }
    if (beforeSwap) {
      try { discardCodexReplacementJournal(runId); }
      catch { throw codexReplacementFailure("Cotal couldn’t clear the interrupted Codex update. Choose Check again.", "", "check-again"); }
    }
  }
  if (result.cancelled) throw cancelled("You stopped the Codex update.");
  if (result.differentFolder) throw codexReplacementFailure("OpenAI’s installer found older Codex in a different folder. Choose Check again.", detail, "check-again");
  if (result.unexpectedPrompt) throw codexReplacementFailure("Cotal stopped because OpenAI’s installer asked a question it could not approve. Choose Check again.", `${result.unexpectedPrompt}\n${detail}`, "check-again");
  if (detail.includes("Could not download OpenAI’s Codex installer")) throw codexReplacementFailure("Check your internet connection because Cotal couldn’t download OpenAI’s Codex installer.", detail);
  if (result.timedOut) throw codexReplacementFailure("OpenAI’s installer took too long and was stopped.", detail);
  // The folder is only offered while it is there and no link: a finished swap leaves a link, whatever an earlier line says.
  const nonEmpty = `Refusing to replace non-empty directory at ${dir} with a junction.`.toLowerCase();
  if (oldFolderStays(dir) && result.lines.some(line => line.toLowerCase() === nonEmpty || `${line.toLowerCase()}.` === nonEmpty)) throw codexReplacementFailure("Other files are in the older Codex folder, so OpenAI’s installer left it as it is. Open the folder and move them out, then try again.", detail, "folder");
  const folderPath = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const locksFolder = new RegExp(`(?:^|[\\s'\"])${folderPath}(?=$|[\\s'\"\\\\])`, "i");
  if (beforeSwap && result.lines.some(line => locksFolder.test(line) && /being used by another process|sharing violation/i.test(line)
    || /^The process cannot access the file because it is being used by another process\.?$/i.test(line))) {
    throw codexReplacementFailure("Close any running Codex processes before updating the older installation.", detail);
  }
  if (detail.includes(codexReplaceBlocked)) throw codexReplacementFailure("OpenAI’s installer did not accept the replacement confirmation.", detail);
  // Stopping the optional launch offer can exit nonzero after the success line. Still require
  // a confirmed stop above, the replacement junction below, and the caller's executable verification.
  if (result.code !== 0 && !result.installed) throw codexReplacementFailure("OpenAI’s installer stopped before completing the Codex update.", detail);
  let replaced = false;
  try { replaced = result.confirmed && lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true; }
  catch { throw codexReplacementFailure("Cotal couldn’t read the Codex installation after the update.", detail); }
  if (!replaced || !result.root) throw codexReplacementFailure("OpenAI’s installer did not confirm that it replaced the older Codex.", detail);
  return { code: 0, timedOut: false, tail: result.tail, codexRoot: result.root };
}

async function runReplacementConsole(powershell: string, taskkill: string, command: string, dir: string, env: NodeJS.ProcessEnv, timeoutMs: number, progress: Emit, clean: (line: string) => string, runId: string, signal?: AbortSignal) {
  const { spawn } = await import("@lydell/node-pty");
  const args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")];
  progress("Starting OpenAI’s installer…");
  const proc = spawn(powershell, args, { cwd: homedir(), env, cols: 512, rows: 24, useConptyDll: true });
  // The pinned node-pty only disposes this worker on data received after kill().
  // A PowerShell refusal can close the output pipe before kill() is called.
  const { _agent: agent } = proc as typeof proc & {
    _agent?: { inSocket?: { destroy(): void }; _conoutSocketWorker?: { dispose(): void } };
  };
  const input = agent?.inSocket;
  const outputWorker = agent?._conoutSocketWorker;
  if (typeof input?.destroy !== "function" || typeof outputWorker?.dispose !== "function") {
    try { proc.kill(); } catch { /* The console can already be closing. */ }
    if (typeof input?.destroy === "function") input.destroy();
    if (typeof outputWorker?.dispose === "function") outputWorker.dispose();
    throw codexReplacementFailure("This version of Cotal cannot safely control OpenAI’s installer console.");
  }
  let closed = false;
  const closeConsole = () => {
    if (closed) return;
    closed = true;
    try { proc.kill(); }
    finally {
      input.destroy();
      outputWorker.dispose();
    }
  };
  let journalFailed = false;
  let root: string | undefined;
  const prompts = codexReplacementConsole(dir, input => {
    if (journalFailed) return;
    if (input === "y\r") {
      try { root = writeCodexReplacementJournal(dir, runId, env); }
      catch { journalFailed = true; return; }
    }
    proc.write(input);
  }, line => { if (!journalFailed) progress(line); }, () => {
    try { return lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true && lstatSync(win32.join(dir, "codex.exe"), { throwIfNoEntry: false })?.isFile() === true; }
    catch { return false; }
  });
  return new Promise<{ code: number; timedOut: boolean; cancelled: boolean; confirmed: boolean; installed: boolean; tail: string[]; lines: string[]; root?: string; unexpectedPrompt?: string; stopFailure?: string; differentFolder?: boolean }>(resolve => {
    let output = "", timedOut = false, cancelledByPerson = false, stopping = false, installed = false;
    let unexpectedPrompt: string | undefined;
    let differentFolder: boolean | undefined;
    let promptTimer: ReturnType<typeof setTimeout> | undefined;
    let recordExit!: (code: number) => void;
    let observedExit: number | undefined;
    const exited = new Promise<number>(resolveExit => { recordExit = resolveExit; });
    const finish = (code: number, stopFailure?: string) => {
      clearTimeout(timer);
      clearTimeout(promptTimer);
      clearInterval(watch);
      signal?.removeEventListener("abort", cancel);
      const lines = stripVTControlCharacters(output).split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
      const tail = lines.map(clean).filter(line => line && !/^==> (?:Current PowerShell session:|Future PowerShell windows:)/i.test(line)).slice(-40);
      resolve({ code, stopFailure, timedOut, cancelled: cancelledByPerson, confirmed: prompts.confirmed, installed, unexpectedPrompt, differentFolder, lines, tail, root });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      clearTimeout(promptTimer);
      void stopCodexConsole(taskkill, proc.pid, exited, () => observedExit, closeConsole).then(result =>
        finish(result.code, result.stopFailure ?? (journalFailed ? "Cotal couldn’t save the Codex update before approving it." : undefined)));
    };
    const handlePrompt = (prompt: ReturnType<typeof prompts.push>) => {
      if (prompt) {
        installed = prompt.installed;
        differentFolder = "differentFolder" in prompt && prompt.differentFolder;
        if (!installed) unexpectedPrompt = clean(prompt.question);
        stop();
      }
    };
    proc.onData(chunk => {
      output = (output + chunk).slice(-16_384);
      if (stopping) return;
      handlePrompt(prompts.push(chunk));
      if (journalFailed) stop();
      if (!stripVTControlCharacters(chunk).trim() && !chunk.includes("\n")) return;
      clearTimeout(promptTimer);
      if (!stopping && prompts.awaitingLine) promptTimer = setTimeout(() => handlePrompt(prompts.quiet()), promptQuietMs);
    });
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const caller = process.ppid;
    const watch = setInterval(() => { try { process.kill(caller, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") stop(); } }, 2_000);
    const cancel = () => { if (stopping) return; cancelledByPerson = true; stop(); };
    if (signal?.aborted) cancel(); else signal?.addEventListener("abort", cancel, { once: true });
    const exit = proc.onExit(({ exitCode }) => {
      exit.dispose();
      observedExit = exitCode;
      try { closeConsole(); } catch { /* The native console may already be gone. */ }
      recordExit(exitCode);
      if (!stopping) finish(exitCode);
    });
  });
}
