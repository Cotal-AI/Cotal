/**
 * The one-time code that signs the app's own window for Cotal Cloud in. This is no command. The app starts it when the person opens the
 * dashboard (`desktop/src-tauri/src/cloud_window.rs`). It asks Cotal Cloud with the sign-in that this computer holds, and that sign-in goes
 * nowhere else. The app gets only the code, which works once and for a minute.
 *
 *     node cloud-view-code.js
 *
 * It is no barrier against another program of the same account, which could read that sign-in itself.
 */
import { loadIdpSession } from "@cotal-ai/auth";
import { COTAL_CLOUD_IDP, homeCotalDir } from "@cotal-ai/workspace";
import { inAgentSession } from "./agent-session.js";
import { startedByTheApp } from "./started-by-app.js";

const LIMIT_MS = 8_000;
const AGAIN = "Check your connection, then try again.";

const say = (frame: unknown): void => { process.stdout.write(`${JSON.stringify(frame)}\n`); };
const refuse = (code: "USAGE_INVALID" | "CREDENTIAL_EXPIRED" | "NOT_SIGNED_IN" | "OPERATION_FAILED", message: string): void =>
  say({ v: 1, event: "result", ok: false, error: { code, message } });

/** A refusal is one of these sentences. What Cotal Cloud or this computer said itself is never repeated. */
async function askForCode(): Promise<void> {
  if (inAgentSession()) return refuse("USAGE_INVALID", "This is an agent's session, and Cotal Cloud opens here with your own sign-in.");
  if (!startedByTheApp()) return refuse("USAGE_INVALID", "Cotal couldn't confirm that its own window asked. Quit Cotal, open it again, then try once more.");
  let token: string | undefined;
  try { token = loadIdpSession(homeCotalDir(), COTAL_CLOUD_IDP)?.token; }
  catch { return refuse("OPERATION_FAILED", "Cotal couldn't read the sign-in that is saved on this computer."); }
  if (!token) return refuse("NOT_SIGNED_IN", "This computer isn't signed in to Cotal Cloud.");
  let status: number, code: unknown;
  try {
    const answer = await fetch(`${COTAL_CLOUD_IDP}/handoff/code`, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(LIMIT_MS),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}",
    });
    status = answer.status;
    // An answer that is no JSON is an answer all the same. One that breaks off is none.
    const said = status === 200 ? await answer.json().catch((error: unknown) => { if (error instanceof SyntaxError) return undefined; throw error; }) as { code?: unknown } | null | undefined : undefined;
    code = said?.code;
  } catch { return refuse("OPERATION_FAILED", `Cotal Cloud isn't answering. ${AGAIN}`); }
  if (status === 401) return refuse("CREDENTIAL_EXPIRED", "Cotal Cloud doesn't accept the sign-in that is saved on this computer any more.");
  if (status === 429) return refuse("OPERATION_FAILED", "It was opened several times just now. Wait a minute, then try again.");
  if (typeof code !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(code)) return refuse("OPERATION_FAILED", "Cotal Cloud gave an answer that this app doesn't know. Try again.");
  say({ v: 1, event: "result", ok: true, result: { code } });
}

await askForCode();
