import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { debuglog, stripVTControlCharacters } from "node:util";
import { CommandFailure } from "@cotal-ai/workspace";

export const codexWindowsInstaller = "https://chatgpt.com/codex/install.ps1";
export const codexReplaceBlocked = "Cannot replace older standalone install without confirmation:";
const replacePrompt = "Replace it with the current Codex setup now? [y/N]:";
const launchPrompt = "Start Codex now? [y/N]:";
const installedLine = /Codex CLI \S+ installed successfully\./;
const olderInstallLine = /^==> We found an older Codex install at (.+)$/;
const questionLine = /\?\s*(?:\[[^\]]+\])?\s*:?$|\?[^\r\n]*:\s*$|\[(?:y(?:es)?\s*[/|]\s*n(?:o)?|n(?:o)?\s*[/|]\s*y(?:es)?)\]\s*:?$/i;
const stopTimeoutMs = 10_000;
const trace = debuglog("cotal-codex-console");

type Emit = (line: string) => void;

/** Approve the replacement only; an unexpected question stops the installer. */
export function codexReplacementConsole(dir: string, write: Emit, progress: Emit) {
  let output = "";
  let confirmed = false;
  let answeredAt = -1;
  let discarded = 0;
  return {
    get confirmed() { return confirmed; },
    push(chunk: string) {
      output += chunk;
      if (output.length > 4096) {
        discarded += output.length - 4096;
        output = output.slice(-4096);
      }
      const clean = stripVTControlCharacters(output);
      const lines = clean.split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
      const line = lines.at(-1) ?? "";
      const position = discarded + output.trimEnd().length;
      const target = lines.map(line => olderInstallLine.exec(line)?.[1]).findLast(Boolean);
      if (!confirmed && line === replacePrompt && target && target.toLowerCase() === dir.toLowerCase()) {
        confirmed = true;
        answeredAt = position;
        write("y\r");
        progress("Replacing the older Codex installation…");
      } else if ((line !== replacePrompt || position !== answeredAt) && questionLine.test(line)) {
        // Read-Host can split its question and answer hint across writes.
        if ([replacePrompt, launchPrompt].some(prompt => prompt.startsWith(line) && prompt !== line)) return;
        return { question: line, installed: confirmed && line === launchPrompt && installedLine.test(clean) };
      }
    },
  };
}

export function codexReplacementFailure(reason: string, detail = ""): CommandFailure {
  return new CommandFailure("failed", "OPERATION_FAILED", reason, { native: { code: "CODEX_REPLACE_FAILED", detail } });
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
  if (result.stopUnconfirmed) throw codexReplacementFailure("Cotal couldn’t confirm that OpenAI’s installer stopped; wait for it to close before trying again.", detail);
  if (result.unexpectedPrompt) throw codexReplacementFailure("Cotal stopped because OpenAI’s installer asked a question it could not approve.", `${result.unexpectedPrompt}\n${detail}`);
  if (detail.includes("Could not download OpenAI’s Codex installer")) throw codexReplacementFailure("Check your internet connection because Cotal couldn’t download OpenAI’s Codex installer.", detail);
  if (result.timedOut) throw codexReplacementFailure("OpenAI’s installer took too long and was stopped.", detail);
  if (detail.includes("Refusing to replace non-empty directory")) throw codexReplacementFailure("Check for unrelated files in the older Codex installation folder before updating it.", detail);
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
  const closeConsole = () => {
    try { proc.kill(); }
    finally {
      agent.inSocket.destroy();
      agent._conoutSocketWorker.dispose();
      trace("closed ConPTY input and scheduled output worker disposal (pid %d)", proc.pid);
    }
  };
  const prompts = codexReplacementConsole(dir, input => proc.write(input), progress);
  return new Promise<{ code: number; timedOut: boolean; confirmed: boolean; installed: boolean; tail: string[]; unexpectedPrompt?: string; stopUnconfirmed: boolean }>(resolve => {
    let output = "", timedOut = false, stopping = false, installed = false;
    let unexpectedPrompt: string | undefined;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;
    let exitCode: number | undefined;
    let exited = false;
    let treeStopped = false;
    const finish = (code: number, stopUnconfirmed: boolean) => {
      clearTimeout(timer);
      clearTimeout(stopTimer);
      clearInterval(watch);
      trace("console settled: exit=%d, stop unconfirmed=%s", code, stopUnconfirmed);
      resolve({ code, stopUnconfirmed, timedOut, confirmed: prompts.confirmed, installed, unexpectedPrompt, tail: output.split(/[\r\n]+/).map(clean).filter(Boolean).slice(-40) });
    };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      stopTimer = setTimeout(() => {
        try { closeConsole(); } catch { /* The console may have already exited. */ }
        finish(-1, true);
      }, stopTimeoutMs);
      if (!Number.isSafeInteger(proc.pid) || proc.pid <= 0) return;
      execFile(taskkill, ["/T", "/F", "/PID", String(proc.pid)], { windowsHide: true, timeout: stopTimeoutMs }, error => {
        treeStopped = !error;
        if (exitCode !== undefined) finish(exitCode, !treeStopped);
      });
    };
    proc.onData(chunk => {
      output = (output + chunk).slice(-16_384);
      if (stopping) return;
      const prompt = prompts.push(chunk);
      if (prompt) {
        installed = prompt.installed;
        if (!installed) unexpectedPrompt = clean(prompt.question);
        stop();
      }
    });
    const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
    const caller = process.ppid;
    const watch = setInterval(() => { try { process.kill(caller, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") stop(); } }, 2_000);
    proc.onExit(event => {
      if (exited) return;
      exited = true;
      exitCode = event.exitCode;
      trace("ConPTY output closed: pid=%d, exit=%d", proc.pid, exitCode);
      try { closeConsole(); } catch { /* The native console may already be gone. */ }
      if (!stopping || treeStopped) finish(exitCode, false);
    });
  });
}
