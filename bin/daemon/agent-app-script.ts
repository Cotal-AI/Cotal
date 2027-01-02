/** The maker's installer script of an agent app: the whole script is there before any of it runs, and afterwards this computer
 *  keeps a record of what ran. The record is never read to decide anything, so no failure here stops an install, an update or a removal. */
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import type { DaemonPaths } from "./endpoint.js";

/** The largest script today has 71 KB. */
export const scriptLimitBytes = 4 * 1024 * 1024;
const tooLarge = `is larger than ${scriptLimitBytes / 1024 / 1024} MB`;
export const scriptTimeoutMs = 2 * 60_000;

/** One change of an app that may run its maker's script. `ran` is set once it did: the address that the connector declares, and the
 *  SHA-256 of the bytes that ran. */
export interface ScriptUse { readonly paths: DaemonPaths; readonly app: string; ran?: { readonly address: string; readonly sha256: string } }

export const sha256Of = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Collects a download and says when it is too large to go on. */
export function scriptCollector(stop: () => void) {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    take(chunk: Buffer) { size += chunk.length; if (size > scriptLimitBytes) stop(); else chunks.push(chunk); },
    get problem() { return size > scriptLimitBytes ? `it ${tooLarge}` : undefined; },
    script: () => Buffer.concat(chunks),
  };
}

/** Windows PowerShell downloads the script itself, since that goes through the system's proxy. The script stays in memory: the bytes
 *  whose digest is written are the bytes that run, read as UTF-8. PowerShell takes a download that was cut off for a whole one, so its
 *  length is compared with the one that the server named. The folder for the digest travels in the environment, and is taken out of it
 *  before the maker's script starts. `failure` goes before the reason when the download fails. */
export function windowsScriptCommand(address: string, failure?: string): string {
  const fetch = [
    `$response = Invoke-WebRequest -UseBasicParsing -Uri '${address}'`,
    "$bytes = $response.RawContentStream.ToArray()",
    "$length = $response.Headers['Content-Length']",
    "if ($length -and [long]$length -ne $bytes.Length) { throw 'The connection was closed before the whole installer had arrived.' }",
    `if ($bytes.Length -gt ${scriptLimitBytes}) { throw 'The installer was not run, because it ${tooLarge}.' }`,
  ].join("; ");
  const load = [
    "$ErrorActionPreference = 'Stop'",
    "$folder = $env:COTAL_INSTALLER_FOLDER",
    "Remove-Item Env:\\COTAL_INSTALLER_FOLDER -ErrorAction SilentlyContinue",
    failure ? `try { ${fetch} } catch { throw "${failure}: $($_.Exception.Message)" }` : fetch,
    "try { $hash = [System.Security.Cryptography.SHA256CryptoServiceProvider]::new().ComputeHash($bytes); [System.IO.File]::WriteAllText((Join-Path $folder 'sha256'), [System.BitConverter]::ToString($hash)) } catch { }",
    "[System.Text.Encoding]::UTF8.GetString($bytes).TrimStart([char]0xFEFF)",
  ].join("; ");
  // Windows PowerShell redraws its progress bar for every block it downloads. Nobody sees it here, and it slows a large download many times over.
  // A script that stops by throwing leaves its own sentence as the last line, not a PowerShell error record.
  return `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); try { $installer = & { ${load} }; $installer | iex } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`;
}

const appsFolder = (paths: DaemonPaths): string => join(paths.state, "agent-apps");

function removeFolder(folder: string): void {
  try { rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  catch { /* A program that is still ending holds it. The next change of the same app removes it. */ }
}

/** A private folder for the digest of one run. A service that was ended in the middle can have left one behind. */
function digestFolder({ paths, app }: ScriptUse): string {
  const parent = join(appsFolder(paths), "scripts"), prefix = `${app}.`;
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  for (const left of readdirSync(parent)) if (left.startsWith(prefix)) removeFolder(join(parent, left));
  return mkdtempSync(join(parent, prefix));
}

/** Run `windowsScriptCommand` with the environment it needs, and take over the digest that it wrote. */
export async function withWindowsDigest<T>(use: ScriptUse | undefined, address: string, run: (env: NodeJS.ProcessEnv) => Promise<T>): Promise<T> {
  let folder: string | undefined;
  try { folder = use && digestFolder(use); } catch { /* The script runs all the same, and nothing is written down. */ }
  if (!use || folder === undefined) return await run({});
  try {
    const result = await run({ COTAL_INSTALLER_FOLDER: folder });
    try {
      const sha256 = readFileSync(join(folder, "sha256"), "utf8").replaceAll("-", "").toLowerCase();
      if (/^[0-9a-f]{64}$/.test(sha256)) use.ran = { address, sha256 };
    } catch { /* PowerShell could not write it. */ }
    return result;
  } finally { removeFolder(folder); }
}

export const scriptRecordFile = (paths: DaemonPaths, app: string): string => join(appsFolder(paths), "installed", `${app}.script.json`);

async function fileDigest(file: string): Promise<string | null> {
  try {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } catch { return null; }
}

/** Write down what an installer that succeeded ran, and the digest of the program that starts the app now. For some apps, such as
 *  Hermes and pi, that program is only a small starter. */
export async function recordRanScript({ paths, app, ran }: ScriptUse, program: string | undefined, version: string): Promise<void> {
  if (!ran) return;
  const programSha256 = program === undefined ? null : await fileDigest(program);
  try {
    const file = scriptRecordFile(paths, app);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeSecretFileAtomic(file,
      `${JSON.stringify({ v: 1, app, script: ran.address, scriptSha256: ran.sha256, programSha256, version, recordedAt: new Date().toISOString() })}\n`);
  } catch { /* The install stands without it. */ }
}

/** The app is gone, and so is what was written down about it. */
export function forgetRanScript(paths: DaemonPaths, app: string): void {
  try { rmSync(scriptRecordFile(paths, app), { force: true }); } catch { /* It decides nothing. */ }
}
