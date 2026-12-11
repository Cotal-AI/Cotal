/** The target pre-install's answer for a Manager whose custody read got no usable reply: an explicit
 *  refusal with the reviewer's sentence, never a receipt. Every other failure keeps its earlier
 *  handling. The errors come from the real exchange client against local servers.
 *
 *  Run: pnpm smoke:execution-preinstall-custody */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { createSuite } from "@cotal-ai/smoke-kit";
import { postRemoteExchange } from "../../implementations/auth/src/remote-exchange.js";
import { credentialFailure } from "@cotal-ai/workspace";
import { unknownCustodyRefusal } from "../daemon/execution-preinstall.js";

const { check, finish } = createSuite();
const manager = { space: "custody-space", instanceId: "a".repeat(26) };
const sentence = `Custody could not be verified for Manager ${manager.instanceId} in ${manager.space}. This updater cannot safely continue.`;
process.env.COTAL_IDP_TIMEOUT_MS = "1500";

const fakeJwt = (): string => {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + 3600 })}.fixture`;
};
async function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createHttpServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()); }) };
}
const idp = await listen((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ token: fakeJwt() })); });

/** The error the pre-install sees: it reads custody outside the updater's retry scope. */
async function exchangeError(url: string): Promise<unknown> {
  try { await postRemoteExchange({ space: manager.space, actor: "cli" } as never, `${url}/exchange`, idp.url, "fixture-session"); }
  catch (error) { return error; }
  return undefined;
}

try {
  {
    const host = await listen(() => { /* never answers */ });
    const error = await exchangeError(host.url);
    await host.close();
    check("an exchange host that sends no headers: refused with the reviewer's sentence", unknownCustodyRefusal(error, manager) === sentence, { got: unknownCustodyRefusal(error, manager) ?? null });
  }
  {
    const probe = createNetServer();
    await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const error = await exchangeError(`http://127.0.0.1:${port}`);
    check("a refused connection: refused with the reviewer's sentence", unknownCustodyRefusal(error, manager) === sentence, { got: unknownCustodyRefusal(error, manager) ?? null });
  }
  {
    const host = await listen((_req, res) => { res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "denied" })); });
    const error = await exchangeError(host.url);
    await host.close();
    check("a 403 from the exchange keeps its earlier handling", error !== undefined && unknownCustodyRefusal(error, manager) === undefined);
  }
  {
    const host = await listen(() => { /* never answers */ });
    const inner = await exchangeError(host.url);
    await host.close();
    const refusal = Object.assign(credentialFailure("refused", "the exchange refused this actor"), { cause: inner });
    check("a refusal wrapping a no-answer failure keeps its earlier handling", unknownCustodyRefusal(refusal, manager) === undefined);
  }
  for (const [label, error] of [
    ["an identity change", new Error(`Manager ${manager.space} identity changed`)],
    ["an unknown work count from a Manager that answered", new Error(`Manager ${manager.space} work count is unknown`)],
    ["an unreadable daemon", new Error("daemon custody is unavailable: closed")],
  ] as const) check(`${label} keeps its earlier handling`, unknownCustodyRefusal(error, manager) === undefined);
  check("the sentence makes no claim about what was changed", !/nothing .*changed|was not installed/i.test(sentence));
} finally {
  await idp.close();
}
await finish();
