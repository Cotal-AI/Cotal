import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { executionDescriptorPath, executionStore, selectExecutionProgram, type ExecutionDescriptor } from "../../cotal.js";
import { rollbackWait } from "./wake-rollback-budget.js";

const exec = promisify(execFile);

/** Fail only a cold start of the selected candidate, after the bootstrap has observed the start. */
export function installWakeStartupFault(root: string, previous: string, target: string) {
  const preload = join(root, "wake-startup-fault.mjs");
  const attemptLog = join(root, "wake-startup-fault.log");
  const armed = join(root, "wake-startup-fault-armed");
  const reason = "3 starts in a row ended with an error before the daemon answered";
  writeFileSync(preload, `import { appendFileSync, existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
if (process.env.COTAL_DAEMON_NATIVE_SERVICE === '1' && process.env.INVOCATION_ID &&
    !process.env.COTAL_DAEMON_WORKER_UNIT && process.argv[2] === 'daemon' && process.argv[3] === 'serve') {
  registerHooks({ load(url, context, next) {
    const identity = Reflect.get(globalThis, Symbol.for('cotal.execution.identity'));
    if (Reflect.get(globalThis, Symbol.for('cotal.execution.loaded.version')) === ${JSON.stringify(target)} &&
        identity && url.startsWith('file:') && fileURLToPath(url) === identity.loadedEntry.replace(/\\/cotal\\.js$/, '/cotal-program.js') &&
        existsSync(${JSON.stringify(armed)})) {
      appendFileSync(${JSON.stringify(attemptLog)}, String(process.pid) + '\\n', { mode: 0o600 });
      throw new Error('test fault before candidate daemon startup');
    }
    return next(url, context);
  } });
}\n`, { flag: "wx", mode: 0o600 });
  return {
    nodeOptions: `--import=${pathToFileURL(preload).href}`,
    arm: () => writeFileSync(armed, "ready\n", { flag: "wx", mode: 0o600 }),
    disarm: () => unlinkSync(armed),
    assertFallback: (installed: string, home: string, generation: string) => {
      assert.equal(selectExecutionProgram(installed).root, realpathSync(installed), "the bootstrap did not return to the verified installed release");
      const attempts = readFileSync(attemptLog, "utf8").trim().split("\n");
      assert.equal(attempts.length, 3);
      assert.equal(new Set(attempts).size, 3);
      const left = JSON.parse(readFileSync(join(executionStore(installed), `.left-${generation}.json`), "utf8"));
      assert.deepEqual({ ...left, at: undefined }, { v: 1, generation, version: target, to: previous, reason, at: undefined });
      const { fallback } = JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8"));
      assert.deepEqual({ ...fallback, at: undefined }, { version: target, to: previous, reason, at: undefined });
    },
  };
}

export async function publishUnconfirmedWakeCandidate(cli: string, root: string, installed: string, env: NodeJS.ProcessEnv, version: string, priorGeneration?: string): Promise<string> {
  const { stdout } = await exec(cli, ["update", "--self"], { cwd: root, env, timeout: rollbackWait(420_000), maxBuffer: 8 * 1024 * 1024 });
  assert.ok(stdout.includes(`cotal-ai@${version} in use and reconciled`), `candidate update did not complete:\n${stdout}`);
  const descriptor = JSON.parse(readFileSync(executionDescriptorPath(installed), "utf8")) as ExecutionDescriptor;
  assert.equal(descriptor.generation.version, version);
  assert.equal(descriptor.previous, undefined, "the fixture must start with the actual registry installation");
  assert.equal(selectExecutionProgram(installed).root, join(executionStore(installed), descriptor.generation.id, "cotal-ai"));
  if (priorGeneration === undefined) assertUnconfirmedWakeCandidate(installed, descriptor.generation.id);
  else assert.notEqual(descriptor.generation.id, priorGeneration, "forward update must select a fresh generation");
  return descriptor.generation.id;
}

export function assertUnconfirmedWakeCandidate(installed: string, generation: string): void {
  assert.ok(!existsSync(join(executionStore(installed), `.confirmed-${generation}.json`)), "the candidate was already confirmed by a native owner; startup rollback cannot be exercised");
  assert.ok(!existsSync(join(executionStore(installed), `.left-${generation}.json`)), "the candidate was already left before the wake cut");
}
