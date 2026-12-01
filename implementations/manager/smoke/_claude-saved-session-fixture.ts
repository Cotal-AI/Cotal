import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const exec = promisify(execFile);

export async function claudeSavedSessionFixture(bin: string, root: string, cwd: string) {
  assert.ok(isAbsolute(bin), "the fixture requires the absolute pinned Claude binary");
  assert.equal((await exec(bin, ["--version"], { timeout: 10_000 })).stdout.trim(), "2.1.332 (Claude Code)");
  const profile = join(await realpath(root), "claude-profile");
  const model = "claude-opus-5-5";
  const project = join(profile, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  const source = randomUUID();
  const sourceToken = "CLAUDE-OWNER-SOURCE";
  const forkToken = "CLAUDE-OWNER-FORK";
  await mkdir(profile);
  await writeFile(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, bypassPermissionsModeAccepted: true,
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
    const { stdout } = await exec(bin, ["-p", "--output-format", "json", "--strict-mcp-config", "--setting-sources", "", "--model", model,
      "--session-id", source, `Reply with ${sourceToken}. ECHO:${sourceToken}`], {
      cwd, env: { HOME: profile, PATH: process.env.PATH, DO_NOT_TRACK: "1", ...profileEnv }, timeout: 45_000, maxBuffer: 512 * 1024,
    });
    const reply = JSON.parse(stdout);
    assert.ok(reply.subtype === "success" && reply.session_id === source && reply.result.includes(sourceToken), "fixture source did not finish");
    const sourcePath = join(project, `${source}.jsonl`);
    const hash = async () => createHash("sha256").update(await readFile(sourcePath)).digest("hex");
    const before = await hash();
    Object.assign(process.env, profileEnv);
    return {
      model, profile, source, sourceToken, forkToken, close,
      requestCount: () => provider.requests().length,
      sourceUnchanged: async () => await hash() === before,
      async hasFork() {
        const files = (await readdir(project)).filter((name) => name.endsWith(".jsonl") && name !== `${source}.jsonl`);
        if (files.length !== 1) return false;
        const text = await readFile(join(project, files[0]!), "utf8");
        const replies = text.split("\n").flatMap((line) => {
          try {
            const row = JSON.parse(line);
            return row.type === "assistant" && row.message !== undefined ? [JSON.stringify(row.message)] : [];
          } catch { return []; }
        });
        const prefix = replies.findIndex((message) => message.includes(sourceToken));
        return prefix >= 0 && replies.findIndex((message) => message.includes(forkToken)) > prefix;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
