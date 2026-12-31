/**
 * The real exchange for the group E cells: one POST to stock's own `handleExchange` (service-exchange-routes.ts, the loopback policy) over a socket in this process,
 * and the bearer it answers decoded by `validateUserToken` against the issuer's published key. Nothing here builds a token or a grant by hand. The context carries only
 * what the agent-secret and conversation-resume arms read, and it goes through `partialCtx`, the one helper both this file and the door rig use for a partial handler context.
 */
import { createServer } from "node:http";
import { ConnectLimiter } from "../src/connect-limit.js";
import { createUserTokenIssuer, generateSigningKey, type UserTokenIssuer } from "../src/issuer.js";
import { LOOPBACK_POLICY, handleExchange } from "../src/service-exchange-routes.js";
import type { HandlerCtx } from "../src/service.js";
import { validateUserToken, type ValidatedUserToken } from "../src/token.js";
import { partialCtx, RigDefect } from "./managed-attested-write.cells.js";

const CAP = "rig-exchange-capability";
let issuerOnce: Promise<UserTokenIssuer> | undefined;
const rigIssuer = (): Promise<UserTokenIssuer> => issuerOnce ??= generateSigningKey().then(key => createUserTokenIssuer({ issuer: "https://rig.example/exchange", key }));

/** Where the ledger lives and whose space it is. */
export interface Where { dir: string; space: string; owner: string }
export interface Reply { status: number; body: Record<string, unknown> }
/** An exchange answer: the decoded bearer, or the refusal as the route answered it. */
export type Issued = { ok: true; status: 200; token: ValidatedUserToken } | { ok: false; status: number; error: string };

/** One POST to /exchange. `plugins` is the plugin channel state the route reads; `resume` sends the conversation resume header. */
export async function postExchange(where: Where, body: unknown, o: { plugins?: boolean; resume?: boolean; mint?: HandlerCtx["mintConnectCredential"] } = {}): Promise<Reply> {
  const issuer = await rigIssuer();
  const ctx = partialCtx<HandlerCtx>({ cap: CAP, failures: [], badCaps: [], space: where.space, dir: where.dir, issuer,
    resolvePluginChannelState: async () => ({ enabled: o.plugins ?? false }),
    connectLimiter: new ConnectLimiter(), mintConnectCredential: o.mint ?? (async () => "rigcredential") });
  const server = createServer((req, res) => {
    handleExchange(req, res, ctx, LOOPBACK_POLICY).catch((e: unknown) => { res.writeHead(500); res.end(JSON.stringify({ error: `rig defect, not a finding: ${e instanceof Error ? e.message : String(e)}` })); });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const at = server.address();
    if (at === null || typeof at === "string") throw new RigDefect("rig defect, not a finding: the exchange rig did not bind a port");
    const res = await fetch(`http://127.0.0.1:${at.port}/exchange`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${CAP}`, ...(o.resume === true ? { "cotal-conversation-resume": "1" } : {}) }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> };
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => { server.close(() => resolve()); });
  }
}

/** The agent-secret exchange through the route, with the bearer decoded. A refusal keeps the status and the sentence the route gave. */
export async function exchangeFor(where: Where, actor: string, actorToken: string, plugins: boolean, mint?: HandlerCtx["mintConnectCredential"]): Promise<Issued> {
  const reply = await postExchange(where, { owner: where.owner, actor, actorToken }, { plugins, ...(mint !== undefined ? { mint } : {}) });
  const bearer = reply.body.token;
  if (reply.status !== 200 || typeof bearer !== "string") return { ok: false, status: reply.status, error: String(reply.body.error ?? JSON.stringify(reply.body)) };
  const issuer = await rigIssuer();
  try { return { ok: true, status: 200, token: await validateUserToken(bearer, { key: issuer.localKeySet(), issuer: issuer.issuer, audience: where.space }) }; }
  catch (e) { return { ok: false, status: 200, error: `the issued bearer did not validate: ${e instanceof Error ? e.message : String(e)}` }; }
}

/** One conversation resume check through the route: the grant the caller holds, compared with what the exchange would issue. */
export const resumeFor = (where: Where, actor: string, actorToken: string, lifecycleUid: string, grant: unknown): Promise<Reply> =>
  postExchange(where, { owner: where.owner, actor, actorToken, conversationResume: { v: 1, lifecycleUid, grant } }, { resume: true });
