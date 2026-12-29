/** Replacing a private record that another process has open, also run by smoke:secret-fs. Windows refuses the rename
 *  until that process closes the file. The holder is a real process with a handle that shares reading only. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrivateFileParts, writeSecretFile, writeSecretFileAtomic } from "../src/secret-fs.js";

const HELD = ["EPERM", "EACCES", "EBUSY"];
const codeOf = (work: () => void): string | undefined => { try { work(); return undefined; } catch (error) { return (error as NodeJS.ErrnoException).code ?? "no code"; } };
/** What the test's own processes inherit: nothing of the session that runs this suite. */
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COTAL_")));
const root = mkdtempSync(join(tmpdir(), "cotal-held-record-"));
const record = join(root, "record.json");
const saved = () => readFileSync(record, "utf8");
const alone = (at: string) => assert.deepEqual(readdirSync(root), ["record.json"], `only the record is there ${at}`);

if (process.platform !== "win32") {
  writeSecretFileAtomic(record, "old\n");
  writeSecretFileAtomic(record, "new\n");
  assert.equal(saved(), "new\n");
  alone("after a save");
  console.log("held record: only Windows refuses to replace an open file");
} else {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  /** Another process that has the record open for `ms` from the moment this resolves. */
  const holder = async (ms: number) => {
    const script = "$f = [IO.File]::Open($env:HELD_RECORD, 'Open', 'Read', 'Read'); [Console]::Out.WriteLine('held'); [Threading.Thread]::Sleep([int]$env:HELD_MS); $f.Close()";
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...env, HELD_RECORD: record, HELD_MS: String(ms) }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const ended = once(child, "exit");
    await Promise.race([once(child.stdout, "data"), ended.then(() => { throw new Error("the holder ended before it held the record"); })]);
    return { end: async () => { child.kill(); await ended; } };
  };
  const timed = (work: () => void) => { const from = performance.now(); const code = codeOf(work); return { code, took: performance.now() - from }; };

  writeSecretFile(record, "old\n");
  const long = await holder(60_000);
  const plain = join(root, "plain.tmp");
  writeFileSync(plain, "plain\n");
  assert.ok(HELD.includes(codeOf(() => renameSync(plain, record))!), "one plain rename is refused while the record is open");
  rmSync(plain);
  const refused = timed(() => writeSecretFileAtomic(record, "new\n"));
  assert.ok(HELD.includes(refused.code!), `a record that stays open ends the save with the refusal: ${refused.code}`);
  assert.ok(refused.took >= 500 && refused.took < 5_000, `it waited briefly: ${Math.round(refused.took)} ms`);
  assert.equal(saved(), "old\n", "the old record is unchanged");
  alone("after a refused save");
  await long.end();

  const brief = await holder(400);
  const waited = timed(() => writeSecretFileAtomic(record, "new\n"));
  assert.equal(waited.code, undefined, "a save goes through once the other process closes the record");
  assert.equal(saved(), "new\n");
  alone("after a save that waited");
  await brief.end();

  const again = await holder(400);
  const parts = createPrivateFileParts(record);
  parts.write(Buffer.from("parts\n"));
  const published = timed(() => parts.publish());
  assert.equal(published.code, undefined, "a file written in pieces waits in the same way");
  assert.equal(saved(), "parts\n");
  alone("after a file in pieces");
  await again.end();

  const reader = spawn(process.execPath, ["-e", "const fs = require('fs'); process.stdout.write('reading'); for (;;) { try { fs.readFileSync(process.env.HELD_RECORD); } catch {} }"],
    { env: { ...env, HELD_RECORD: record }, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
  const readerEnded = once(reader, "exit");
  await once(reader.stdout, "data");
  const codes = Array.from({ length: 50 }, (_, n) => codeOf(() => writeSecretFileAtomic(record, `${n}\n`))).filter(Boolean);
  reader.kill();
  await readerEnded;
  assert.deepEqual(codes, [], "50 saves go through while another process reads the record all the time");
  assert.equal(saved(), "49\n");
  alone("after 50 saves");
  console.log(`held record: refused after ${Math.round(refused.took)} ms, saved after ${Math.round(waited.took)} ms and ${Math.round(published.took)} ms`);
}
rmSync(root, { recursive: true, force: true, maxRetries: 10 });
