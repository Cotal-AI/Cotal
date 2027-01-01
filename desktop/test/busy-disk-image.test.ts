/** macOS calls a disk image busy while any other program has a file of it open. That ends neither the build of the app nor its checks. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const script = (name: string): string => fileURLToPath(new URL(`../scripts/${name}`, import.meta.url));
const BUSY = "hdiutil: create failed - Resource busy", bash = { skip: process.platform === "win32" && "these scripts run only on a Mac" };

/** One of the scripts with stand-ins for the programs it calls. Each call is a line in `calls`. */
function run(context: TestContext, name: string, args: readonly string[], programs: Record<string, string>) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "cotal-busy-image-"))), calls = join(folder, "calls");
  context.after(() => rmSync(folder, { recursive: true }));
  mkdirSync(join(folder, "image"));
  for (const [program, body] of Object.entries({ sleep: "", ...programs })) {
    writeFileSync(join(folder, program), `#!/bin/bash\necho "${program} $*" >> "$CALLS"\nbefore=$(grep -c "^${program} $1" "$CALLS")\n${body}\n`);
    chmodSync(join(folder, program), 0o755);
  }
  const { status, stdout, stderr } = spawnSync("bash", [script(name), ...args.map(arg => arg.replace("IMAGE", join(folder, "image")))], { encoding: "utf8", env: { PATH: `${folder}:${process.env.PATH}`, CALLS: calls, IMAGE: join(folder, "image") } });
  return { status, stdout, stderr, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
}

const BUILD = "pnpm --dir desktop exec tauri build --bundles app,dmg", AGAIN = "pnpm --dir desktop exec tauri bundle --bundles app,dmg";
for (const [what, pnpm, status, calls] of [
  ["a build that works runs once", "exit 0", 0, [BUILD]],
  ["a busy image starts only the packaging again", `[ "$before" -gt 2 ] || { echo "${BUSY}" >&2; exit 1; }`, 0, [BUILD, "sleep 30", AGAIN, "sleep 30", AGAIN]],
  ["an image that stays busy ends it after three tries", `echo "${BUSY}"; exit 7`, 7, [BUILD, "sleep 30", AGAIN, "sleep 30", AGAIN]],
  ["any other failure ends it at once", "echo 'error: could not compile'; exit 101", 101, [BUILD]],
] as const) test(`package-macos: ${what}`, bash, context => {
  const ran = run(context, "package-macos.sh", ["--bundles", "app,dmg"], { pnpm });
  assert.deepEqual([ran.status, ran.calls], [status, calls]);
});

const mounted = 'echo "/dev/disk3s5 on / (apfs, local)"; echo "/dev/disk5s1 on $IMAGE (hfs, local, read-only)"';
const image = (detach: string, info = 'echo "/dev/disk5	GUID_partition_scheme"') => `case "$1" in info) ${info} ;; detach) ${detach} ;; esac`;
for (const [what, mount, hdiutil, status, tries] of [
  ["the disk is named, and a busy one is tried again", mounted, image('[ "$before" -gt 2 ] || { echo "Resource busy"; exit 16; }'), 0, 3],
  ["an image that went by itself is detached", mounted, image("exit 16", "true"), 0, 1],
  ["one that stays busy fails with macOS's own words", mounted, image("echo 'Resource busy'; exit 16"), 16, 10],
  ["a folder without an image is refused", 'echo "/dev/disk3s5 on / (apfs, local)"', image("exit 0"), 1, 0],
] as const) test(`detach-image: ${what}`, bash, context => {
  const ran = run(context, "detach-image.sh", ["IMAGE"], { mount, hdiutil }), detached = ran.calls.filter(call => call.startsWith("hdiutil detach"));
  assert.deepEqual([ran.status, detached.length], [status, tries]);
  assert.ok(detached.every(call => call === "hdiutil detach /dev/disk5"));
  if (status) assert.match(ran.stderr, status === 16 ? /Resource busy/ : /No disk image is mounted/);
});

test("the Mac build goes through that script with everything that follows `tauri build`", () => {
  const steps = parse(readFileSync(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8")).jobs["native-build"].steps as { name?: string; run?: string }[];
  const run = steps.find(step => step.name === "Build desktop packages")?.run ?? "";
  assert.match(run, /\$args = @\('--dir', 'desktop', 'exec', 'tauri', 'build', '--bundles', /);
  assert.match(run, /if \(\$env:RUNNER_OS -eq 'macOS'\) \{[^{}]*\$packaging = \$args\[5\.\.\(\$args\.Count - 1\)\]\s+& bash desktop\/scripts\/package-macos\.sh @packaging\s+\} else \{\s+& pnpm @args\s+\}\s+if \(\$LASTEXITCODE -ne 0\) \{ throw 'Desktop build failed\.' \}/);
});
