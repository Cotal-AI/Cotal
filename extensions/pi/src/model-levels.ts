/**
 * The thinking levels of a model, read without selecting it. pi lists them from the model object alone
 * (`getSupportedThinkingLevels` in its own pi-ai package), so the model read applies that function, from the
 * install of the pi program it asked, to the descriptors pi sent. Another version's copy differs (a pi that
 * lists `max` and one that does not), so no other copy is used.
 *
 * The function belongs to a package Cotal does not own, so it never runs in a Cotal process. A one-shot
 * child process, started the way pi is started and with no Cotal variable and no credential in its
 * environment, imports it, reads the descriptors on its input and returns the levels on a pipe of its own.
 * The parent loads nothing from the install, checks the shape of what comes back, and on any failure gives a
 * fixed reason in place of the levels.
 */
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { launchEnv } from "@cotal-ai/connector-core";
import { selectPiInstall, type PiInstall } from "./pi-install.js";

/** How long the child gets, from its start to its answer. */
const CHILD_BOUND_MS = 5_000;
/** The most the child may answer with. */
const CHILD_MAX_BYTES = 1_048_576;
/** What a level may be: pi's own are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`. Nothing from the install's library reaches a
 *  terminal or the app unless every character is one of these. */
const LEVEL_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** What the child runs: import the entry named by its argument, apply the function to each descriptor read from standard input,
 *  and write the answer to descriptor 3, which nothing the library prints can reach. */
const CHILD = `
import { readFileSync, writeSync } from "node:fs";
import { pathToFileURL } from "node:url";
const models = JSON.parse(readFileSync(0, "utf8"));
const library = await import(pathToFileURL(process.argv[1]).href);
const levels = models.map((model) => {
  try { const listed = library.getSupportedThinkingLevels(model); return Array.isArray(listed) ? listed : null; }
  catch { return null; }
});
writeSync(3, JSON.stringify({ levels, node: Number(process.versions.node.split(".")[0]) }));
process.exit(0);
`;

const NO_LIBRARY = "this pi install has no model library to load";
const NOT_RUN = "this pi install's model library could not be run";
const UNUSABLE = "this pi install's model library gave no usable thinking levels";
const NO_REASONING = "a model description did not say whether it reasons";

/** A model's levels, or the fixed reason they are not listed. */
type Levels = string[] | { why: string };

/** The environment of the child: what pi's own start gets of the operating system, and nothing of Cotal's and no provider key. Its
 *  PATH is the one pi was found on when the Manager names it, so the `node` beside pi is the one that runs. */
function childEnv(path?: string): Record<string, string> {
  const env = launchEnv({ ...(path !== undefined ? { path } : {}) });
  for (const name of Object.keys(env)) if (/^COTAL_/i.test(name) || name.toUpperCase() === "NODE_OPTIONS") delete env[name];
  return env;
}

/** Runs the child over `input` and resolves with what it wrote to its answer pipe. Rejects on any failure, and the child never outlives the call. */
function runChild(entry: string, input: string, path?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // `node` is looked up in the child's own PATH, which is where the shebang of pi's program finds the Node that runs pi.
    const child = spawn("node", ["--input-type=module", "-e", CHILD, entry], { cwd: dirname(entry), env: childEnv(path), stdio: ["pipe", "ignore", "ignore", "pipe"], windowsHide: true });
    let answer = "";
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (error) reject(error); else resolve(answer);
    };
    const timer = setTimeout(() => finish(new Error("the child did not answer in time")), CHILD_BOUND_MS);
    const pipe = child.stdio[3] as Readable;
    pipe.setEncoding("utf8");
    pipe.on("data", (data: string) => {
      if (answer.length + data.length > CHILD_MAX_BYTES) return finish(new Error("the child's answer was too long"));
      answer += data;
    });
    child.on("error", () => finish(new Error("the child could not be started")));
    child.on("close", (code) => finish(code === 0 ? undefined : new Error("the child failed")));
    child.stdin!.on("error", () => {});
    child.stdin!.end(input);
  });
}

function checkedLevels(value: unknown, count: number): { levels: (string[] | null)[]; node: number } | undefined {
  const { levels, node } = (value ?? {}) as { levels?: unknown; node?: unknown };
  if (!Array.isArray(levels) || levels.length !== count || typeof node !== "number" || !Number.isInteger(node) || node < 1 || node > 999) return undefined;
  const checked: (string[] | null)[] = [];
  for (const one of levels) {
    if (one === null) { checked.push(null); continue; }
    if (!Array.isArray(one) || !one.every((level) => typeof level === "string" && LEVEL_NAME.test(level))) return undefined;
    checked.push(one as string[]);
  }
  return { levels: checked, node };
}

/** The levels pi lists for each descriptor, in order, from the pi install that holds `bin`, or one fixed reason for all of them. `install` is
 *  the selection the caller read before it asked pi for its models, and is read here when the caller has none. `node` is the major version of
 *  the Node the child ran under, a closed number the child reports, and `ms` is how long the read took. */
export async function readLevels(bin: string, models: readonly { reasoning?: unknown; thinkingLevelMap?: unknown }[], install: PiInstall = selectPiInstall(bin), path?: string): Promise<{ levels: Levels[]; node?: number; ms: number }> {
  const started = Date.now();
  const done = (levels: Levels[], node?: number) => ({ levels, ...(node !== undefined ? { node } : {}), ms: Date.now() - started });
  const all = (why: string) => done(models.map(() => ({ why })));
  if ("why" in install) return all(install.why);
  const entry = install.entry;
  if (!entry) return all(NO_LIBRARY);
  const input = models.map((m) => ({
    ...(typeof m.reasoning === "boolean" ? { reasoning: m.reasoning } : {}),
    ...(typeof m.thinkingLevelMap === "object" && m.thinkingLevelMap !== null ? { thinkingLevelMap: m.thinkingLevelMap } : {}),
  }));
  let answered: ReturnType<typeof checkedLevels>;
  try { answered = checkedLevels(JSON.parse(await runChild(entry, JSON.stringify(input), path)), models.length); }
  catch { return all(NOT_RUN); }
  if (!answered) return all(UNUSABLE);
  return done(models.map((m, at) => {
    if (typeof m.reasoning !== "boolean") return { why: NO_REASONING };
    return answered.levels[at] ?? { why: UNUSABLE };
  }), answered.node);
}
