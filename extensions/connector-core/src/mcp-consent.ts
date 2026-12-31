/**
 * Whether MCP servers from Cloud run in this seat (SPEC 13.22). The Manager decides it at each launch
 * from the computer user's setting (`cotal host mcp`), from whose agent it is and from whether another
 * person is signed in on the computer account. It pins the answer into the seat's launch env after
 * everything else, so neither a persona nor `spawn.env` can set it (`spawn.env` cannot name a `COTAL_`
 * key). A launch with no Manager pins it off.
 *
 * Only a seat Cotal launched reads it, from the env of its own launch, and hands the value to its
 * MCP lane. A person's own or linked connect is always off, whatever its env holds: a seat's shell
 * passes its env on to whatever it starts.
 *
 * A server runs as this computer account, with what the account can reach, like the agent's own tools.
 */
import { readFileSync } from "node:fs";
import { keptSignInKey, type McpConsent } from "@cotal-ai/core";
import { readMaterial } from "./session-env.js";

/** The seat env key the Manager pins. Matches `MCP_CONSENT_ENV` in `@cotal-ai/workspace`. */
export const MCP_CONSENT_ENV = "COTAL_MCP_FROM_CLOUD";
/** The seat env key with what the later look reads. Matches `MCP_LOOK_AGAIN_ENV` there. */
export const MCP_LOOK_AGAIN_ENV = "COTAL_MCP_LOOK_AGAIN";
/** The refusal and lock text when the seat carries no consent. */
export const MCP_CONSENT_OFF = "This computer does not allow MCP servers from Cloud for this agent; run `cotal host mcp` on it to see why, and restart the agent after a change";

/** The consent a launched seat's own launch env carries: `allowed` only for the value `1`. */
export function launchConsent(env: NodeJS.ProcessEnv): McpConsent {
  return env[MCP_CONSENT_ENV] === "1" ? "allowed" : "off";
}

/** The consent of a seat whose launch is proven by its parsed launch material: read only when the
 *  material file parsed and the seat's control key came from it, and no join link is set. A pointer
 *  that does not parse, or a key from the environment, is a hand configuration: off. Call it before
 *  the material is scrubbed. */
export function materialConsent(env: NodeJS.ProcessEnv): McpConsent {
  if (env.COTAL_LINK?.trim()) return "off";
  let material;
  try { material = readMaterial(env); } catch { return "off"; }
  const key = material?.controlKey;
  if (typeof key !== "string" || key === "" || !env.COTAL_CONTROL_SOCKET?.trim()) return "off";
  return launchConsent(env);
}

/** A JSON file, or undefined where there is none. Any other failure throws. */
function readIfThere(file: unknown): Record<string, unknown> | undefined {
  if (typeof file !== "string" || file === "") throw new Error("not a file name");
  try { return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

const isMap = (value: unknown): value is Record<string, unknown> => Object.prototype.toString.call(value) === "[object Object]";

/** Whether something has switched MCP servers from Cloud off since the launch: a setting that is there and
 *  is not `allow`, or a sign-in that was not there then. `named` is what the Manager named at launch.
 *  Nothing named, or a file that is not there, says nothing. Whatever cannot be read says off. Of a
 *  sign-in file only the server's address and the subject are used. A sign-in without a token or an expiry is
 *  a damaged one, as for whoever signs in with it. */
export function mcpOffNow(named: string | undefined): boolean {
  if (!named) return false;
  try {
    const { settings, signIns, known } = JSON.parse(named) as { settings: unknown[]; signIns: unknown[]; known: unknown };
    if (!Array.isArray(known)) return true;
    const setting = settings.map(readIfThere).some((saved) => saved !== undefined && (saved.v !== 1 || saved.allow !== true));
    return setting || signIns.map(readIfThere).some((saved) => saved !== undefined && (saved.ver !== 1 || !isMap(saved.sessions)
      || Object.entries(saved.sessions).some(([idp, session]) => !isMap(session)
        || typeof session.token !== "string" || !session.token || !Number.isFinite(session.expiresAt) || !known.includes(keptSignInKey(idp, typeof session.sub === "string" ? session.sub : undefined)))));
  } catch { return true; }
}
