/**
 * What `cotal spawn --own-sign-in` refuses before anybody signs in. Everything after that needs the background service and
 * a space that people sign in to, and a trial on Windows shows it.
 *
 * Run: pnpm smoke:spawn-own-sign-in
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { isCommandFailure, recordMesh } from "@cotal-ai/workspace";
import { checkOwnSignIn, spawnWithOwnSignIn } from "../src/commands/spawn-own-sign-in.js";
import { spawnUsesManager } from "../src/lib/spawn-defaults.js";

const { check, finish } = createSuite();
const user = privateUserHome(), root = join(user.dir, "project");
mkdirSync(root);
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(user.dir, "cotal");
process.env.XDG_CONFIG_HOME = join(user.dir, "config");
mkdirSync(process.env.COTAL_HOME, { mode: 0o700 });

type Values = Parameters<typeof checkOwnSignIn>[0];
const wanted = { "own-sign-in": true, name: "reviewer", agent: "codex" } as Values;
const streams = [process.stdin, process.stdout] as const, was = streams.map((stream) => stream.isTTY);
const terminal = (is: boolean): void => { for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: is, configurable: true }); };
const said = (error: unknown): string => isCommandFailure(error) ? `${error.code}: ${error.message}` : String(error);
const refusal = (values: Values): string | undefined => { try { checkOwnSignIn(values); return undefined; } catch (error) { return said(error); } };
const starts = (values: Values): Promise<string | undefined> => spawnWithOwnSignIn(values, [], undefined, undefined).then(() => undefined, said);

try {
  terminal(true);
  check("a person in a terminal may ask for it", refusal(wanted) === undefined, refusal(wanted));
  check("and it goes through a manager", spawnUsesManager({ "own-sign-in": true }) && !spawnUsesManager({}));
  for (const key of ["COTAL_LIFECYCLE_UID", "COTAL_MANAGER_INSTANCE", "COTAL_NAME", "COTAL_ID", "COTAL_ACCEPTED_TOKEN"]) {
    process.env[key] = "somebody";
    check(`not inside an agent's session, which ${key} shows`, !!refusal(wanted)?.startsWith("PERMISSION_DENIED: only a person can sign in"), refusal(wanted));
    delete process.env[key];
  }
  for (const [flag, value] of [["foreground", true], ["on", "another-manager"], ["creds", "file"], ["json", true], ["plain", true], ["dry-run", true], ["live-only", true], ["resume", "conversation"]] as const) {
    const answer = refusal({ ...wanted, [flag]: value } as Values);
    check(`not with --${flag}`, !!answer?.includes(`can't be combined with --${flag}`), answer);
  }
  check("not without a name", !!refusal({ ...wanted, name: undefined } as Values)?.includes("needs the agent's name and its app"));
  check("not without an app", !!refusal({ ...wanted, agent: undefined } as Values)?.includes("needs the agent's name and its app"));
  check("--harness names the app as well", refusal({ "own-sign-in": true, name: "reviewer", harness: "codex" } as Values) === undefined);
  terminal(false);
  check("not without a terminal", !!refusal(wanted)?.includes("needs a terminal in which you can sign in"), refusal(wanted));
  check("without the option nothing is asked", refusal({ name: "reviewer", json: true } as Values) === undefined);
  terminal(true);

  recordMesh({ space: "unguarded", root, server: "nats://127.0.0.1:1", mode: "open", ts: new Date().toISOString() });
  recordMesh({ space: "terminal", root, server: "nats://127.0.0.1:1", mode: "auth", ts: new Date().toISOString() });
  const open = await starts({ ...wanted, space: "unguarded" } as Values), elsewhere = await starts({ ...wanted, space: "terminal" } as Values);
  check("a space without sign-in is refused", !!open?.startsWith("UNSUPPORTED:") && open.includes("runs without sign-in"), open);
  check("so is one in which the background service runs no agents", !!elsewhere?.startsWith("TARGET_UNAVAILABLE:") && elsewhere.includes("the background service on this computer runs no agents"), elsewhere);
} finally {
  for (const [index, stream] of streams.entries()) Object.defineProperty(stream, "isTTY", { value: was[index], configurable: true });
  user.restore();
}
finish();
