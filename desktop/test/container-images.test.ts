/** Docker Hub refuses a pull now and then. That doesn't end a job of a release before it has checked anything. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

interface Step { readonly name?: string; readonly run?: string }
const jobs = parse(readFileSync(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8")).jobs as Record<string, { steps?: readonly Step[] }>;
const images = (text = ""): string[] => [...new Set([...text.matchAll(/\b(?:debian|fedora|ubuntu):[\d.]+/g)].map(([name]) => name))].sort();
const running = Object.entries(jobs).filter(([, { steps = [] }]) => steps.some(({ run }) => run?.includes("docker run")));

test("every job that runs a container fetches its images first", () => {
  assert.deepEqual(running.map(([name]) => name), ["linux-rpm-files", "linux-deb", "linux-rpm-command"]);
  for (const [name, { steps = [] }] of running) {
    const first = steps.findIndex(({ run }) => run?.includes("docker run")), fetched = steps.slice(0, first).filter(({ run }) => run?.includes("docker pull"));
    assert.equal(fetched.length, 1, name);
    assert.deepEqual(images(fetched[0]!.run), images(steps.slice(first).map(({ run }) => run ?? "").join("\n")), name);
  }
});

test("a refused pull is tried again, and an image that can't be fetched is left to the step that runs it", { skip: process.platform === "win32" && "these jobs run only on Linux" }, context => {
  const folder = mkdtempSync(join(tmpdir(), "cotal-images-")), calls = join(folder, "calls"), script = jobs["linux-deb"]!.steps!.find(({ run }) => run?.includes("docker pull"))!.run!;
  context.after(() => rmSync(folder, { recursive: true }));
  for (const [program, body] of [["sleep", ""], ["docker", 'case "$3" in debian:*) [ "$(grep -c "$3" "$CALLS")" -gt 2 ] ;; fedora:*) exit 1 ;; esac']] as const) {
    writeFileSync(join(folder, program), `#!/bin/bash\necho "${program} $*" >> "$CALLS"\n${body}\n`);
    chmodSync(join(folder, program), 0o755);
  }
  const { status } = spawnSync("bash", ["-e", "-c", script], { env: { PATH: `${folder}:${process.env.PATH}`, CALLS: calls } });
  const pull = (image: string) => `docker pull --quiet ${image}`;
  assert.deepEqual([status, readFileSync(calls, "utf8").trim().split("\n")], [0, [
    pull("debian:12"), "sleep 10", pull("debian:12"), "sleep 20", pull("debian:12"),
    ...[10, 20, 40, 60, 0].flatMap(pause => [pull("fedora:44"), `sleep ${pause}`]),
    pull("ubuntu:24.04"),
  ]]);
});
