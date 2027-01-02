/** How Windows takes a maker's installer script: the shipped command and the shipped runner with the computer's own Windows PowerShell,
 *  against a server on this computer. Nothing of a script runs before all of it is there, its letters arrive as they were written, and
 *  the digest that Cotal gets is the one of the bytes that were served. The real makers' scripts run in the Codex suite.
 *  Run: tsx bin/smoke/daemon-agent-app-script-win.smoke.ts */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { scriptLimitBytes, windowsScriptCommand, withWindowsDigest, type ScriptUse } from "../daemon/agent-app-script.js";
import { run } from "../daemon/desktop-agent-apps.js";
import { daemonPaths } from "../daemon/endpoint.js";
import { createSuite } from "./sentinel.mjs";

if (process.platform !== "win32") skipSuite("daemon-agent-app-script-win: Windows PowerShell exists only on Windows");

const { check, finish } = createSuite();
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-app-script-win-"));
const paths = daemonPaths(process.env, join(root, "it's ’ home"));
mkdirSync(paths.state, { recursive: true });
const powershell = win32.join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const marker = join(root, "ran");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** A script that leaves a marker as its first act, then says what it sees. The lines after it are only length. */
const script = Buffer.from(`[System.IO.File]::WriteAllText($env:SCRIPT_MARKER, 'ran')
Write-Output "Grüße, 日本, ’"
Write-Output "folder: $([bool]$env:COTAL_INSTALLER_FOLDER)"
Get-Item C:\\nowhere -ErrorAction SilentlyContinue
Write-Output "errors: $ErrorActionPreference"
`);
const long = Buffer.concat([script, Buffer.from(`# ${"x".repeat(70_000)}\n`)]);
const marked = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), script]);
const text = { "content-type": "text/plain" };
let stalled: (() => void) | undefined;
const answers: Record<string, (res: ServerResponse) => void> = {
  whole: res => res.writeHead(200, text).end(script),
  // claude.ai serves its script with this type and no character set.
  binary: res => res.writeHead(200, { "content-type": "application/octet-stream" }).end(script),
  marked: res => res.writeHead(200, text).end(marked),
  moved: res => res.writeHead(302, { location: "/whole" }).end(),
  missing: res => res.writeHead(404).end("no"),
  // PowerShell itself takes this one for a whole download.
  cut: res => { res.writeHead(200, { ...text, "content-length": long.length }).write(long.subarray(0, 30_000)); setTimeout(() => res.socket?.end(), 300); },
  "cut without a length": res => { res.writeHead(200, text).write(long.subarray(0, 30_000)); setTimeout(() => res.socket?.end(), 300); },
  "too large": res => res.writeHead(200, text).end(Buffer.concat([script, Buffer.alloc(scriptLimitBytes, "#")])),
  throws: res => res.writeHead(200, text).end("throw 'This computer has no room for the app.'\n"),
  stalled: res => { res.writeHead(200, text).write(long.subarray(0, 30_000)); stalled?.(); },
};
const server = createServer((req, res) => { answers[decodeURIComponent(req.url!.slice(1))]!(res); });
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
const address = (answer: string) => `http://127.0.0.1:${(server.address() as { port: number }).port}/${encodeURIComponent(answer)}`;
const folders = join(paths.state, "agent-apps", "scripts");

async function install(answer: string, { failure, signal }: { failure?: string; signal?: AbortSignal } = {}) {
  rmSync(marker, { force: true });
  const use: ScriptUse = { paths, app: "probe" };
  const ended = await withWindowsDigest(use, address(answer), digest => run(powershell,
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", windowsScriptCommand(address(answer), failure)],
    { env: { ...process.env, SCRIPT_MARKER: marker, ...digest }, timeoutMs: 60_000, ...(signal ? { signal } : {}) }));
  return { code: ended.code, cancelled: ended.cancelled, said: ended.tail, ran: existsSync(marker), digest: use.ran?.sha256, left: readdirSync(folders) };
}

try {
  const says = ["Grüße, 日本, ’", "folder: False", "errors: Continue"];
  // What a service that was ended in the middle left behind, and another app's own folder beside it.
  for (const name of ["probe.left01", "probe-two.left01"]) { mkdirSync(join(folders, name), { recursive: true }); writeFileSync(join(folders, name, "sha256"), "x"); }
  for (const [answer, served] of [["whole", script], ["binary", script], ["marked", marked], ["moved", script]] as const) {
    const seen = await install(answer);
    check(`${answer}: the script runs, its letters are right and the digest is the served one`, seen.code === 0 && seen.ran && seen.said.join("|") === says.join("|") && seen.digest === sha256(served), seen);
    check(`${answer}: no folder of this app is left, and another app's stays`, seen.left.join() === "probe-two.left01", seen.left);
  }
  for (const [answer, reason] of [["missing", /404/], ["cut", /^The connection was closed before the whole installer had arrived\.$/], ["cut without a length", /connection was closed/],
    ["too large", /^The installer was not run, because it is larger than 4 MB\.$/]] as const) {
    const seen = await install(answer);
    check(`${answer}: nothing runs, and the reason is the last line`, seen.code === 1 && !seen.ran && seen.digest === undefined && reason.test(seen.said.at(-1) ?? "") && seen.left.join() === "probe-two.left01", seen);
  }
  const codex = await install("cut", { failure: "Could not download OpenAI’s Codex installer" });
  check("a download that fails for Codex says so first", codex.code === 1 && !codex.ran && codex.said.at(-1) === "Could not download OpenAI’s Codex installer: The connection was closed before the whole installer had arrived.", codex);
  const threw = await install("throws");
  check("a script that stops by throwing leaves its own sentence", threw.code === 1 && threw.said.at(-1) === "This computer has no room for the app.", threw);
  const stop = new AbortController();
  stalled = () => setTimeout(() => stop.abort(), 500);
  const stopped = await install("stalled", { signal: stop.signal });
  check("a download that the person stops runs nothing and leaves no folder", stopped.cancelled === true && !stopped.ran && stopped.left.join() === "probe-two.left01", stopped);
  // Nothing can be written where the folder belongs.
  rmSync(join(paths.state, "agent-apps"), { recursive: true });
  writeFileSync(join(paths.state, "agent-apps"), "");
  rmSync(marker, { force: true });
  const use: ScriptUse = { paths, app: "probe" };
  const bare = await withWindowsDigest(use, address("whole"), digest => run(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", windowsScriptCommand(address("whole"))],
    { env: { ...process.env, SCRIPT_MARKER: marker, ...digest }, timeoutMs: 60_000 }));
  check("without a digest the script runs all the same", bare.code === 0 && existsSync(marker) && use.ran === undefined, bare);
} finally {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
finish();
