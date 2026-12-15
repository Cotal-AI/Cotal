import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";

const exec = promisify(execFile);
const pkg = fileURLToPath(new URL("../../../extensions/connector-hermes/", import.meta.url));
const nativeId = "20261202_040000_111111";
const sourceText = "HERMES-SAVED-SOURCE";

const seed = `
from pathlib import Path
import sys
from hermes_state import SessionDB
home, project, other, mutation = sys.argv[1:]
db = SessionDB(db_path=Path(home) / 'state.db')
try:
    if mutation == 'rename':
        db.set_session_title('${nativeId}', 'Edited Hermes title')
    else:
        for id, cwd, closed, title in (('${nativeId}', project, True, 'Saved Hermes session'),
                ('20261202_040001_222222', project, False, 'Active fixture'),
                ('20261202_040002_333333', other, True, 'Foreign fixture'),
                ('20261202_040003_444444', None, True, 'Unbound fixture')):
            db.create_session(id, 'cli', cwd=cwd, model='mock-model')
            db.set_session_title(id, title)
            db.append_message(id, 'user', 'Fixture source prompt')
            db.append_message(id, 'assistant', '${sourceText}', finish_reason='stop')
            if closed:
                db.end_session(id, 'exit')
finally:
    db.close()
`;

export async function hermesSavedSessionFixture(uv: string, root: string, cwd: string, other: string) {
  assert.ok(isAbsolute(uv), "the Hermes picker smoke requires an absolute uv binary");
  const profile = join(root, "hermes-picker-source");
  const temp = await mkdtemp(join(tmpdir(), "hf-"));
  const configHome = join(temp, "config");
  await mkdir(join(configHome, "cotal"), { recursive: true });
  await writeFile(join(configHome, "cotal", "config.json"), JSON.stringify({ spawn: { env: ["HERMES_INFERENCE_PROVIDER", "CUSTOM_BASE_URL", "CUSTOM_API_KEY"] } }));
  await mkdir(profile);
  const model = "mock-model";
  const provider = await startMockProvider([model]);
  const vars = { HERMES_HOME: profile, HERMES_INFERENCE_PROVIDER: "custom", CUSTOM_BASE_URL: provider.url,
    CUSTOM_API_KEY: "mock", PATH: [dirname(uv), process.env.PATH].join(delimiter), TMPDIR: temp, XDG_CONFIG_HOME: configHome };
  const previous = Object.fromEntries(Object.keys(vars).map((key) => [key, process.env[key]]));
  const close = async () => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await provider.close();
    await rm(temp, { recursive: true, force: true });
  };
  const run = (args: string[]) => {
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
    return exec(uv, ["run", "--no-sync", "--project", pkg, "--quiet", ...args], {
      cwd, env: { ...cleanEnv, ...vars }, timeout: 15_000,
    });
  };
  try {
    assert.match((await run(["hermes", "--version"])).stdout, /Hermes Agent v0\.19\.0\b/);
    await run(["python", "-I", "-c", seed, profile, cwd, other, "seed"]);
    Object.assign(process.env, vars);
    return {
      model, profile, nativeId, sourceText, close,
      fingerprint: async () => createHash("sha256").update(await readFile(join(profile, "state.db"))).digest("hex"),
      changeSource: async () => { await run(["python", "-I", "-c", seed, profile, cwd, other, "rename"]); },
      requestCount: () => provider.requests().length,
      sawPrefix: (marker: string) => provider.requests().some((r) => r.last.includes(`ECHO:${marker}`) && r.text.includes(sourceText)),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
