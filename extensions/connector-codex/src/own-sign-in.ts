/**
 * A Codex sign-in that one agent has for itself. An agent gets the person's own through a link (sign-in-link.ts). Where
 * Windows lets this account make none, the person can sign in to Codex for a single agent instead. That sign-in lies in the
 * agent's own Codex folder as an ordinary file, serves one life of this agent, and goes when that life ends for good
 * (core's seat-sign-in.ts). The person's own `auth.json` is neither read nor changed.
 *
 * Codex gets the person's terminal directly and nothing that it prints is read, kept or passed on.
 */
import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { claimSeatSignIn, hasSeatSignIn, seatSignInLost, type LaunchOpts, type LaunchSeat, type SeatOwnSignIn, type SeatSignInClaim } from "@cotal-ai/core";
import { codexBin, discoveryEnv } from "./codex-program.js";
import { codexSeatHome } from "./session.js";
import { mayLink } from "./sign-in-link.js";

const SIGN_IN_FILE = "auth.json";
/** Keeps Codex's sign-in in its own folder whatever its settings say, and never in the system's keychain, which every folder shares. */
export const SIGN_IN_FILE_STORE: [string, string] = ["cli_auth_credentials_store", '"file"'];
/** Codex prefers a token from these to the sign-in in its folder. */
const TOKEN_VARIABLES = ["CODEX_ACCESS_TOKEN", "CODEX_API_KEY"];
/** How long an agent waits for the command that started it to say that the sign-in is for it. */
const CLAIM_WITHIN_MS = 15_000;
const SIGN_OUT_WITHIN_MS = 15_000;

/** What someone can do about a sign-in that Codex refuses or that is gone: an agent gets one only together with its life. */
const START_OVER = "End this agent, which also ends its conversation, and start a new one with a sign-in of its own.";
export const OWN_SIGN_IN_REFUSED = `Codex doesn't accept this agent's own sign-in any more. ${START_OVER}`;
const OWN_SIGN_IN_GONE = `This agent's own Codex sign-in is gone. ${START_OVER}`;

const NOT_MINE: Readonly<Record<Exclude<SeatSignInClaim, "mine">, string>> = {
  "signing-in": "Someone is signing in to Codex for an agent with this name right now. Start the agent again afterwards, or use another name.",
  waiting: "Someone signed in to Codex for an agent with this name, and it belongs to another start. Try again in ten minutes, or use another name.",
  ending: "The Codex sign-in of an earlier agent with this name hasn't been removed yet. Try again in a moment, or use another name.",
  "other-life": "The Codex sign-in for this name belongs to another agent. Sign that one out under Agent apps in the Cotal app, or use another name.",
  gone: "The Codex sign-in for this agent was removed before the agent used it. Start the agent again.",
  lost: OWN_SIGN_IN_GONE,
  unreadable: "Cotal can't read which agent the Codex sign-in for this name belongs to. It started nothing and deleted nothing. Use another name.",
};

const isFile = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;

/** Windows reads the names of variables in any case. */
function dropVariables(env: NodeJS.ProcessEnv, names: readonly string[]): void {
  for (const key of Object.keys(env)) if (names.includes(key.toUpperCase())) delete env[key];
}

type Programs = Pick<LaunchOpts, "resolvedBinaries" | "resolvedPath">;

/** Codex in an agent's own folder, without this agent's or any other identity in its environment. */
function codexIn(home: string, { resolvedBinaries, resolvedPath }: Programs): { bin: string; env: NodeJS.ProcessEnv; args(command: string): string[] } {
  const env = discoveryEnv(resolvedPath);
  dropVariables(env, [...TOKEN_VARIABLES, "CODEX_HOME"]);
  env.CODEX_HOME = home;
  return { bin: codexBin(resolvedBinaries, env), env, args: command => ["-c", SIGN_IN_FILE_STORE.join("="), command] };
}

export const codexOwnSignIn: SeatOwnSignIn = {
  credentials: SIGN_IN_FILE,
  unavailable: () => mayLink() === true ? "Codex agents use your own Codex sign-in on this computer, so they don't need one of their own." : undefined,
  async signIn(home, programs) {
    const { bin, env, args } = codexIn(home, programs);
    // Ctrl+C reaches both programs. Codex ends with it, and this one still has to clean up.
    const stay = (): void => {};
    process.on("SIGINT", stay);
    let code: number | null;
    try {
      code = await new Promise<number | null>((done, failed) => {
        spawn(bin, args("login"), { cwd: home, env, stdio: "inherit" }).once("error", failed).once("close", done);
      });
    } finally {
      process.off("SIGINT", stay);
    }
    if (code !== 0) throw new Error("The sign-in to Codex wasn't finished.");
    // A setting that an organization fixes can still send it to the system's keychain.
    if (!isFile(join(home, SIGN_IN_FILE))) throw new Error("Codex doesn't keep its sign-in in a file on this computer, so an agent can't have one of its own.");
  },
  async signOut(home, programs) {
    const { bin, env, args } = codexIn(home, programs);
    await new Promise<void>((done, failed) => {
      spawn(bin, args("logout"), { cwd: home, env, stdio: "ignore", windowsHide: true, timeout: SIGN_OUT_WITHIN_MS, killSignal: "SIGKILL" })
        .once("error", failed).once("close", () => done());
    });
  },
};

/** Whether an agent of this name may have a sign-in of its own, so that a start isn't refused for the missing link. It decides nothing
 *  else: the agent's own program still finds out whose it is. */
export function mayHaveOwnSignIn({ root, space, name }: LaunchSeat): boolean {
  try { return hasSeatSignIn(codexSeatHome(root, space, name)); } catch { return false; }
}

/** Why an agent whose own sign-in is gone doesn't go on, also where it could use the person's own by now. */
export function withoutOwnSignIn({ root, space, name, lifecycleUid }: LaunchSeat): string | undefined {
  try { return seatSignInLost(codexSeatHome(root, space, name), lifecycleUid) ? OWN_SIGN_IN_GONE : undefined; } catch { return undefined; }
}

/** Called by the agent's program before it starts Codex: whether Codex has to use the sign-in in this folder. Throws, with the folder as
 *  it was, when there is one that this agent may not use or that is gone. */
export async function usesOwnSignIn(codexHome: string, lifecycleUid: string | undefined): Promise<boolean> {
  const claim = await claimSeatSignIn(codexHome, lifecycleUid, CLAIM_WITHIN_MS);
  if (claim === undefined) return false;
  if (claim !== "mine") throw new Error(NOT_MINE[claim]);
  if (!isFile(join(codexHome, SIGN_IN_FILE))) throw new Error(OWN_SIGN_IN_GONE);
  dropVariables(process.env, TOKEN_VARIABLES);
  return true;
}
