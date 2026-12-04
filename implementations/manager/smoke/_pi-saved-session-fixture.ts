import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const exec = promisify(execFile);
const sourceText = "PI-SAVED-SOURCE";

/** An installed Pi with its own agent folder, one saved session in each of two directories, written
 *  by Pi itself against a loopback provider, and a launch environment that forwards that folder. */
export async function piSavedSessionFixture(pi: string, root: string, cwd: string, other: string) {
  assert.ok(isAbsolute(pi), "the Pi picker smoke requires an absolute pi binary");
  const agentDir = join(root, "pi-picker-agent");
  const temp = await mkdtemp(join(tmpdir(), "pf-"));
  const configHome = join(temp, "config");
  await mkdir(join(configHome, "cotal"), { recursive: true });
  await writeFile(join(configHome, "cotal", "config.json"), JSON.stringify({ spawn: { env: ["PI_CODING_AGENT_DIR"] } }));
  const provider = await startMockProvider(["mock-model"]);
  await mkdir(agentDir, { recursive: true });
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ compaction: { enabled: false } }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: provider.url, api: "openai-completions", apiKey: "mock",
    compat: { supportsDeveloperRole: false }, models: [{ id: "mock-model", reasoning: false, input: ["text"] }] } } }));
  const model = "mock/mock-model";
  const vars = { PI_CODING_AGENT_DIR: agentDir, PATH: [dirname(pi), process.env.PATH].join(delimiter), TMPDIR: temp, XDG_CONFIG_HOME: configHome };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const close = async () => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await provider.close();
    await rm(temp, { recursive: true, force: true });
  };
  const run = (dir: string, args: string[]) => {
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
    // Print mode reads piped stdin until it closes.
    const running = exec(pi, ["--offline", "--model", model, ...args], { cwd: dir, env: { ...cleanEnv, ...vars }, timeout: 30_000 });
    running.child.stdin?.end();
    return running.catch((error: { stdout?: string; stderr?: string }) => {
      throw new Error(`pi ${args.join(" ")} failed: ${String(error.stderr ?? "").slice(-600)} ${String(error.stdout ?? "").slice(-300)}`);
    });
  };
  const sessionFolder = (dir: string) => join(agentDir, "sessions", `--${dir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
  const sessionFile = async (dir: string) => {
    const folder = sessionFolder(dir);
    const files = (await readdir(folder)).filter((name) => name.endsWith(".jsonl"));
    assert.equal(files.length, 1, `one Pi session in ${folder}`);
    return join(folder, files[0]!);
  };
  try {
    await run(cwd, ["-p", `${sourceText} first prompt`]);
    await run(other, ["-p", "Foreign Pi prompt"]);
    const source = await sessionFile(cwd);
    const nativeId = (JSON.parse((await readFile(source, "utf8")).split("\n")[0]!) as { id: string }).id;
    Object.assign(process.env, vars);
    return {
      model, agentDir, nativeId, sourceText, close, sessionFolder,
      fingerprint: async () => createHash("sha256").update(await readFile(source)).digest("hex"),
      changeSource: async () => { await run(cwd, ["-p", "--session", source, "Another Pi prompt"]); },
      requestCount: () => provider.requests().length,
      sawPrefix: (marker: string) => provider.requests().some((r) => r.last.includes(`ECHO:${marker}`) && r.text.includes(sourceText)),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
