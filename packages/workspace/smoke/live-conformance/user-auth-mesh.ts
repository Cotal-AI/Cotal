/**
 * The runner's side of the user-auth mesh fixture: starts `implementations/auth/smoke/_live-user-auth-fixture.ts`
 * as its own process, the way the suite runs its scripted provider, and speaks to it in lines. The
 * workspace package sits below the auth package, so nothing here imports it; the fixture is a path.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

const PREFIX = "COTAL_LIVE_USER_AUTH_";

export interface UserAuthFixture {
  /** The identity provider's auth base URL, for `cotal up --user-auth --idp`. */
  readonly idp: string;
  /** Sign the disposable user in under the fixture's COTAL_HOME and return its subject. */
  login(): Promise<string>;
  stop(): Promise<void>;
}

export async function startUserAuthFixture(repo: string, env: NodeJS.ProcessEnv, waitMs = 90_000): Promise<UserAuthFixture> {
  const script = join(repo, "implementations", "auth", "smoke", "_live-user-auth-fixture.ts");
  const child = spawn(join(repo, "node_modules", ".bin", "tsx"), [script], { cwd: repo, env, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => {});
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const queued: string[] = [];
  const waiting: Array<(line: string | undefined) => void> = [];
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => { const wake = waiting.shift(); if (wake) wake(line); else queued.push(line); });
  lines.on("close", () => { while (waiting.length) waiting.shift()!(undefined); });

  const next = (what: string): Promise<string> => new Promise((resolve, reject) => {
    const line = queued.shift();
    if (line !== undefined) return resolve(line);
    const timer = setTimeout(() => reject(new Error(`the user-auth fixture did not ${what} within ${waitMs} ms`)), waitMs);
    waiting.push((got) => {
      clearTimeout(timer);
      if (got === undefined) reject(new Error(`the user-auth fixture ended before it could ${what}`));
      else resolve(got);
    });
  });
  const answer = async (tag: string, what: string): Promise<Record<string, string>> => {
    for (;;) {
      const line = await next(what);
      if (!line.startsWith(PREFIX)) continue;
      const space = line.indexOf(" ");
      const name = line.slice(PREFIX.length, space);
      const data = JSON.parse(line.slice(space + 1)) as Record<string, string>;
      if (name === "ERROR") throw new Error(`the user-auth fixture could not ${what}: ${data.message}`);
      if (name === tag) return data;
    }
  };
  const stop = async (): Promise<void> => {
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
    await exited;
    clearTimeout(kill);
  };

  let idp: string;
  try {
    idp = (await answer("READY", "start")).idp!;
  } catch (e) {
    await stop();
    throw e;
  }
  return {
    idp,
    async login() {
      child.stdin.write("login\n");
      return (await answer("LOGIN", "sign the user in")).sub!;
    },
    stop,
  };
}
