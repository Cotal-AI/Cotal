import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";
import { normalizeConfirmText } from "@cotal-ai/seat";
import { CommandFailure } from "@cotal-ai/workspace";

export const codexWindowsInstaller = "https://chatgpt.com/codex/install.ps1";
export const codexReplaceBlocked = "Cannot replace older standalone install without confirmation:";
const replacePrompt = "Replace it with the current Codex setup now? [y/N]:";
const launchPrompt = normalizeConfirmText("Start Codex now? [y/N]:");
const installedLine = /Codex CLI \S+ installed successfully\./;

type Emit = (line: string) => void;

/** Approve the replacement only; an unexpected question stops the installer. */
export function codexReplacementConsole(write: Emit, progress: Emit) {
  const replace = normalizeConfirmText(replacePrompt);
  let output = "";
  let confirmed = false;
  return {
    get confirmed() { return confirmed; },
    push(chunk: string) {
      output = (output + chunk).slice(-4096);
      const raw = output.split(/[\r\n]/).filter(line => normalizeConfirmText(line)).at(-1) ?? "";
      const line = normalizeConfirmText(raw);
      if (!confirmed && line === replace) {
        confirmed = true;
        write("y\r");
        progress("Replacing the older Codex installation…");
      } else if (line.endsWith("[y/N]:") && !(confirmed && line === replace)) {
        return { question: raw, installed: confirmed && line === launchPrompt && installedLine.test(output) };
      }
    },
  };
}

export function codexReplacementFailure(reason: string, detail = ""): CommandFailure {
  return new CommandFailure("failed", "OPERATION_FAILED", reason, { native: { code: "CODEX_REPLACE_FAILED", detail } });
}

export async function replaceStandaloneCodex(powershell: string, command: string, dir: string, env: NodeJS.ProcessEnv, timeoutMs: number, progress: Emit, clean: (line: string) => string) {
  try {
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (!folder?.isDirectory() || folder.isSymbolicLink() || !["codex.exe", "rg.exe"].every(name => lstatSync(win32.join(dir, name), { throwIfNoEntry: false })?.isFile())) {
      throw codexReplacementFailure("Choose Check again because the older Codex installation is no longer at the expected location.");
    }
  } catch (error) {
    if (error instanceof CommandFailure) throw error;
    throw codexReplacementFailure("Check that your Windows account can access the older Codex installation, then try again.");
  }
  const result = await runReplacementConsole(powershell, command, env, timeoutMs, progress, clean).catch(error => {
    throw codexReplacementFailure("Open PowerShell and run OpenAI’s Codex installer because Cotal couldn’t start its installer console.", clean(String(error)));
  });
  const detail = result.tail.join("\n");
  if (result.unexpectedPrompt) throw codexReplacementFailure(`Open PowerShell and answer this question from OpenAI’s installer: ${result.unexpectedPrompt}`, detail);
  if (detail.includes("Could not download OpenAI’s Codex installer")) throw codexReplacementFailure("Check your internet connection because Cotal couldn’t download OpenAI’s Codex installer.", detail);
  if (result.timedOut) throw codexReplacementFailure("Open PowerShell and run OpenAI’s Codex installer because the update did not finish in Cotal.", detail);
  if (detail.includes("Refusing to replace non-empty directory")) throw codexReplacementFailure("Check for unrelated files in the older Codex installation folder before updating it.", detail);
  if (/being used by another process|sharing violation/i.test(detail)) throw codexReplacementFailure("Close any running Codex processes before updating the older installation.", detail);
  if (detail.includes(codexReplaceBlocked)) throw codexReplacementFailure("Open PowerShell and approve the replacement in OpenAI’s Codex installer because Cotal couldn’t confirm it.", detail);
  if (result.code !== 0 && !result.installed) throw codexReplacementFailure("Open PowerShell and run OpenAI’s Codex installer to see why it stopped.", detail);
  let replaced = false;
  try { replaced = result.confirmed && lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true; }
  catch { throw codexReplacementFailure("Choose Check again because Cotal could not read the Codex installation after the update.", detail); }
  if (!replaced) throw codexReplacementFailure("Choose Check again because OpenAI’s installer did not confirm that it replaced the older Codex.", detail);
  return { code: 0, timedOut: false, tail: result.tail };
}

async function runReplacementConsole(powershell: string, command: string, env: NodeJS.ProcessEnv, timeoutMs: number, progress: Emit, clean: (line: string) => string) {
  const { spawn } = await import("@lydell/node-pty");
  const args = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")];
  const proc = spawn(powershell, args, { cwd: homedir(), env, cols: 512, rows: 24, useConptyDll: true });
  const prompts = codexReplacementConsole(input => proc.write(input), progress);
  return new Promise<{ code: number; timedOut: boolean; confirmed: boolean; installed: boolean; tail: string[]; unexpectedPrompt?: string }>(resolve => {
    let output = "", timedOut = false, stopping = false, installed = false;
    let unexpectedPrompt: string | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      try { proc.kill(); } catch { /* The installer may have already exited. */ }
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
    proc.onExit(({ exitCode }) => {
      clearTimeout(timer);
      clearInterval(watch);
      resolve({ code: exitCode, timedOut, confirmed: prompts.confirmed, installed, unexpectedPrompt, tail: output.split(/[\r\n]+/).map(clean).filter(Boolean).slice(-40) });
    });
  });
}
