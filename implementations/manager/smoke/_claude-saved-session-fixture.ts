import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { chmod, copyFile, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import type { Connector } from "@cotal-ai/core";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const exec = promisify(execFile);

export async function seedInteractiveClaude(opts: { bin: string; cwd: string; profile: string; model: string; id: string; token: string; env: NodeJS.ProcessEnv }): Promise<void> {
  const { spawn } = await import("@lydell/node-pty");
  const path = join(opts.profile, "projects", opts.cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${opts.id}.jsonl`);
  const terminal = spawn(opts.bin, [
    ` Reply with ${opts.token}. ECHO:${opts.token}`, "--model", opts.model, "--session-id", opts.id,
    "--strict-mcp-config", "--setting-sources", "", "--settings", JSON.stringify({ disableAllHooks: true }),
  ], { cwd: opts.cwd, env: { ...opts.env, TERM: "xterm-256color" }, name: "xterm-256color", cols: 120, rows: 36 });
  let exited = false;
  const exit = new Promise<number>((resolve) => terminal.onExit(({ exitCode }) => { exited = true; resolve(exitCode); }));
  const output = terminal.onData(() => {});
  try {
    const deadline = Date.now() + 45_000;
    let replied = false;
    while (!exited && Date.now() < deadline) {
      const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      replied = text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).some((line) => {
        const row = JSON.parse(line);
        return row.type === "assistant" && row.sessionId === opts.id && JSON.stringify(row.message ?? null).includes(opts.token);
      });
      if (replied) break;
      await delay(100);
    }
    assert.ok(replied, "interactive Claude source did not write the expected assistant reply");
    terminal.write("/exit\r");
    const status = await Promise.race([exit, delay(8_000, undefined, { ref: false })]);
    assert.equal(status, 0, "interactive Claude source did not exit cleanly");
  } finally {
    if (!exited) {
      try { terminal.kill("SIGKILL"); } catch (error) { if (!exited) throw error; }
      await Promise.race([exit, delay(3_000, undefined, { ref: false })]);
    }
    output.dispose();
  }
}

export async function claudeSavedSessionFixture(bin: string, root: string, cwd: string) {
  assert.ok(isAbsolute(bin), "the fixture requires the absolute pinned Claude binary");
  const profile = join(await realpath(root), "claude-profile");
  const model = "claude-opus-5-5";
  const project = join(profile, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const source = randomUUID();
  const sourceToken = "CLAUDE-OWNER-SOURCE";
  const forkToken = "CLAUDE-OWNER-FORK";
  const freshToken = "CLAUDE-OWNER-FRESH";
  await mkdir(profile);
  const childEnv = { HOME: profile, PATH: process.env.PATH, DO_NOT_TRACK: "1" };
  assert.match((await exec(bin, ["--version"], { cwd, env: childEnv, timeout: 10_000 })).stdout.trim(), /^\d+\.\d+\.\d+ \(Claude Code\)$/);
  await writeFile(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true,
    projects: { [cwd]: { hasTrustDialogAccepted: true } },
    mcpServers: { cotal: { command: "node", args: ["cotal-seat"] } } }), { mode: 0o600 });
  await writeFile(join(profile, "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }), { mode: 0o600 });
  const provider = await startMockProvider([model]);
  const profileEnv = { CLAUDE_CONFIG_DIR: profile, ANTHROPIC_BASE_URL: provider.url.replace(/\/v1$/, ""), ANTHROPIC_AUTH_TOKEN: "mock" };
  const previous = Object.fromEntries(Object.keys(profileEnv).map((key) => [key, process.env[key]]));
  const close = async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await provider.close();
  };
  try {
    await seedInteractiveClaude({ bin, cwd, profile, model, id: source, token: sourceToken, env: { ...childEnv, ...profileEnv } });
    await chmod(project, 0o700);
    const sourcePath = join(project, `${source}.jsonl`);
    const hash = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");
    const before = await hash(sourcePath);
    let sourceAtHandoff = before;
    const laterToken = "CLAUDE-OWNER-EDITED";
    let moveAtHandoff = false;
    const copyWithMtime = async (target: string) => {
      await copyFile(sourcePath, target);
      await exec("touch", ["-r", sourcePath, target], { cwd, env: childEnv, timeout: 10_000 });
      assert.equal((await stat(target, { bigint: true })).mtimeNs, (await stat(sourcePath, { bigint: true })).mtimeNs);
    };
    const otherProfile = join(await realpath(root), "other-claude-profile");
    const otherProject = join(otherProfile, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
    await mkdir(otherProject, { recursive: true, mode: 0o700 });
    const otherSourcePath = join(otherProject, `${source}.jsonl`);
    await copyWithMtime(otherSourcePath);

    const journals = async () => Promise.all((await readdir(project))
      .filter((name) => name.endsWith(".jsonl") && name !== `${source}.jsonl`)
      .map(async (name) => {
        const text = await readFile(join(project, name), "utf8");
        return text.split("\n").flatMap((line) => {
          try {
            const row = JSON.parse(line);
            return row.type === "assistant" && row.message !== undefined ? [JSON.stringify(row.message)] : [];
          } catch { return []; }
        });
      }));
    const retainedPath = async (ref: string) => {
      assert.match(ref, /^cfr1_[A-Za-z0-9_-]{24}$/);
      const marker = join(project, `.cotal-${ref}.json`);
      const text = await readFile(marker, "utf8");
      assert.equal((await stat(marker)).mode & 0o077, 0);
      assert.ok(!text.includes(source));
      const id: string = JSON.parse(text).id;
      assert.match(id, /^[0-9a-f-]{36}$/i);
      return join(project, `${id}.jsonl`);
    };
    Object.assign(process.env, profileEnv);
    return {
      model, profile, source, sourceToken, forkToken, freshToken, close,
      installHandoffProbe(connector: Connector): () => void {
        const build = connector.buildLaunch;
        const managed = connector.buildManagedLaunch;
        const atHandoff = (opts: Parameters<Connector["buildLaunch"]>[0], spec: ReturnType<Connector["buildLaunch"]>) => {
          if (moveAtHandoff && opts.resumeFromHandle && !opts.validateOnly) {
            moveAtHandoff = false;
            const current = readFileSync(sourcePath, "utf8");
            const next = current.replaceAll(sourceToken, laterToken);
            assert.notEqual(current, next);
            const pending = `${sourcePath}.handoff`;
            writeFileSync(pending, next, { mode: 0o600, flag: "wx" });
            renameSync(pending, sourcePath);
            sourceAtHandoff = createHash("sha256").update(next).digest("hex");
          }
          return spec;
        };
        connector.buildLaunch = (opts) => atHandoff(opts, build.call(connector, opts));
        if (managed) connector.buildManagedLaunch = async (opts) => atHandoff(opts, await managed.call(connector, opts));
        return () => {
          connector.buildLaunch = build;
          connector.buildManagedLaunch = managed;
        };
      },
      replaceAfterBuild() { moveAtHandoff = true; },
      handoffReplaced: () => sourceAtHandoff !== before,
      requestCount: () => provider.requests().length,
      providerSawPrefix(turn: string, includeSource: boolean) {
        const requests = provider.requests().filter((request) => request.last.includes(`ECHO:${turn}`));
        return requests.length > 0 && requests.every((request) => request.text.includes(sourceToken) === includeSource && !request.text.includes(laterToken));
      },
      sourceUnchanged: async () => await hash(sourcePath) === sourceAtHandoff,
      async hideOriginals() {
        await rename(sourcePath, `${sourcePath}.held`);
        await rename(otherSourcePath, `${otherSourcePath}.held`);
      },
      async restoreSource() { await rename(`${sourcePath}.held`, sourcePath); },
      async retainedText(ref: string) { return readFile(await retainedPath(ref), "utf8"); },
      async retainedReply(ref: string, marker: string) {
        const text = await readFile(await retainedPath(ref), "utf8");
        return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).some((line) => {
          const row = JSON.parse(line);
          return row.type === "assistant" && JSON.stringify(row.message ?? null).includes(marker);
        });
      },
      sawEditedPrefix(turn: string) {
        return provider.requests().some((request) => request.last.includes(`ECHO:${turn}`) && request.text.includes(laterToken));
      },
      async withChangedFork<T>(ref: string, replacement: boolean, run: () => Promise<T>): Promise<T> {
        const path = await retainedPath(ref), held = `${path}.held`;
        await rename(path, held);
        try {
          if (replacement) await copyFile(held, path);
          return await run();
        } finally {
          if (replacement) await rm(path);
          await rename(held, path);
        }
      },
      async onlyOriginals() {
        const dirs = await Promise.all([readdir(project), readdir(otherProject)]);
        return dirs.every((names) => names.filter((name) => name.endsWith(".jsonl")).join() === `${source}.jsonl`)
          && await hash(sourcePath) === before && await hash(otherSourcePath) === before;
      },
      async withWorldWritableProject<T>(run: () => Promise<T>): Promise<T> {
        await chmod(project, 0o777);
        try { return await run(); }
        finally { await chmod(project, 0o700); }
      },
      async withOtherProfile<T>(run: () => Promise<T>): Promise<T> {
        process.env.CLAUDE_CONFIG_DIR = otherProfile;
        try { return await run(); }
        finally { process.env.CLAUDE_CONFIG_DIR = profile; }
      },
      async replaceSourceAtSameMtime() {
        const replacement = `${sourcePath}.replacement`;
        await copyWithMtime(replacement);
        await rename(replacement, sourcePath);
      },
      async hasFork() {
        const [replies, ...extra] = await journals();
        if (!replies || extra.length) return false;
        const prefix = replies.findIndex((message) => message.includes(sourceToken));
        return prefix >= 0 && replies.findIndex((message) => message.includes(forkToken)) > prefix;
      },
      async hasFreshSession() {
        const rows = await journals();
        return rows.length === 2 && rows.some((messages) => messages.some((message) => message.includes(freshToken))
          && messages.every((message) => !message.includes(sourceToken) && !message.includes(forkToken)));
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
