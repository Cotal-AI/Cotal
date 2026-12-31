// One exchange of an agent's standing token for a fresh bearer. Loaded by the `agent-bearer` command, so it
// imports neither core's root nor this package's.
import { isCredentialTransportUrl } from "@cotal-ai/core/loopback";
import { exchangeWithRetry, failureCode, type ExchangeLimits } from "./exchange-retry.js";
import { exchangeRateLimit, readAuthResponseJson } from "./response-json.js";

// Callers kill the `agent-bearer` command after 30 s by default, so both attempts and the pause fit inside 28.
const EXCHANGE_LIMITS: ExchangeLimits = {
  attemptMs: 15_000, budgetMs: 28_000, minLeftMs: 5_000, waitMs: () => 1_000 + Math.random() * 1_000, retryAfterCapSeconds: 10,
};

/** What an exchange that failed says beside its sentence: that no HTTP answer came, or how long to wait. */
export interface AgentExchangeFailure { unanswered?: true; retryAfterSeconds?: number }

/** The `/exchange` URL under a pinned public base. `what` names the value in the refusal. */
export function agentExchangeUrl(base: string, what: string): string {
  let u: URL;
  try { u = new URL(base); }
  catch { throw new Error(`agent-bearer: ${what} is not a URL (got ${JSON.stringify(base)})`); }
  // Match the remote-registration and enrollment transport rule: HTTPS, except a loopback HTTP
  // literal where the actor token never leaves this machine. Names such as localhost get no
  // exception because name resolution chooses where the credential goes.
  if (!isCredentialTransportUrl(u))
    throw new Error(`agent-bearer: ${what} must be https://, except for a loopback HTTP literal (got ${u.protocol}//) - the actor token must never cross plaintext off this machine`);
  u.pathname = `${u.pathname.replace(/\/$/, "")}/exchange`;
  u.search = "";
  u.hash = "";
  return u.toString();
}

// Keep the diagnosis from both current and older authorities, without their operator instructions.
function missingSpawnerDiagnosis(reason: string | undefined, actor: string, space: string): string | undefined {
  const missing = /^agent "([A-Za-z0-9_]+)": spawner "[A-Za-z0-9_]+\.[A-Za-z0-9_]+"(?: \(an ancestor\))? is no longer granted(?=[. ]|$)/.exec(reason ?? "");
  if (missing?.[1] !== actor) return reason;
  return `${missing[0]}. Renewal requires that spawner's grant in space ${JSON.stringify(space)}.`;
}

interface AgentExchangeOptions {
  exchangeUrl: string;
  headers?: Record<string, string>;
  local?: true;
  space: string;
  body: { owner: string; actor: string; actorToken: string; view?: string; managerInstanceId?: string };
}

/** Exchange `body.actorToken` at `exchangeUrl` and return the bearer. `local` is the exchange of this computer's own
 *  auth service. An error carries what {@link AgentExchangeFailure} says. */
export function exchangeAgentToken(options: AgentExchangeOptions): Promise<string> {
  return exchangeAgentTokenWithProfile(options, false);
}

export function exchangeServiceCheckedAgentToken(options: AgentExchangeOptions): Promise<string> {
  return exchangeAgentTokenWithProfile(options, true);
}

async function exchangeAgentTokenWithProfile({ exchangeUrl, headers, local, space, body }: AgentExchangeOptions,
  requireServiceChecked: boolean): Promise<string> {
  const failure = (message: string, said: AgentExchangeFailure & { exitCode?: number }) => Object.assign(new Error(message), said);
  const requestBody = JSON.stringify(body);
  let res: Response;
  let answered = false;
  try {
    res = await exchangeWithRetry(async (signal) => {
      const response = await fetch(exchangeUrl, { method: "POST", headers: { "content-type": "application/json", ...headers }, redirect: "manual", body: requestBody, signal });
      answered = true;
      return response;
    }, EXCHANGE_LIMITS);
  } catch (e) {
    const reason = [e instanceof Error ? e.message : String(e), failureCode(e)].filter((part) => part !== undefined).join(": ");
    throw failure(
      local
        ? `agent-bearer: the user-auth service did not answer at ${exchangeUrl.replace(/\/exchange$/, "")} (${reason}) - restart it with \`cotal up\``
        : `agent-bearer: the pinned exchange did not answer at ${exchangeUrl} (${reason})`,
      answered ? {} : { unanswered: true },
    );
  }
  if (res.status >= 300 && res.status < 400)
    throw new Error(`agent-bearer: the pinned exchange answered ${res.status} with redirect Location ${JSON.stringify(res.headers.get("location") ?? "")} - redirects are refused so an HTTPS pin cannot walk the actor token onto plaintext or another host`);
  if (!res.ok) {
    const refused = (await readAuthResponseJson(res, `agent-bearer: the exchange at ${exchangeUrl}`)) as { error?: string };
    const limited = exchangeRateLimit(res.status, refused, body.actor);
    if (limited) throw failure(`agent-bearer: ${limited.message}; ${limited.remedy}`, { retryAfterSeconds: limited.retryAfterSeconds, exitCode: 2 });
    const detail = res.status === 401 ? missingSpawnerDiagnosis(refused.error, body.actor, space) : refused.error;
    throw new Error(`agent-bearer: exchange refused: ${detail ?? `HTTP ${res.status}`}`);
  }
  const out = (await readAuthResponseJson(res, `agent-bearer: the exchange at ${exchangeUrl}`)) as { token?: string; channelProfile?: unknown };
  if (requireServiceChecked && out.channelProfile !== "service-checked")
    throw new Error("agent-bearer: the issuer did not confirm service-checked channels. Update the issuer and Manager before starting this agent.");
  if (typeof out.token !== "string" || !out.token)
    throw new Error("agent-bearer: the auth service's exchange returned no token - its build may be stale; restart it with `cotal up`");
  return out.token;
}
