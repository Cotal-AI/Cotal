/**
 * What a call to the Manager has left when its credential was slow (`src/manager-call.ts`). The credential command may
 * need up to 28 seconds, because it asks a second time after a first request that nobody answered. The message server is
 * a stand-in that counts the logins, so this needs no broker. `manager-connect-deadline` covers the rest with a real one.
 *
 * Run: pnpm smoke:manager-call-credential-time
 */
import { createServer, type AddressInfo } from "node:net";
import { mock } from "node:test";
import { createCalloutAuth } from "@cotal-ai/auth";
import { createSpaceAuth, EpEnvelopeError } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { invokeUserManager } from "../src/manager-call.js";

const { check, finish } = createSuite();
const space = "credentialtime", owner = `u_${"a".repeat(26)}`, actor = "helper", lifecycleUid = "a".repeat(26), managerInstanceId = "b".repeat(26);
const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const token = `${part({ alg: "EdDSA" })}.${part({ sub: owner, aud: space, act: { owner, actor, lifecycleUid, managerInstanceId, view: "manager-caller" } })}.${"c".repeat(86)}`;
const auth = await createSpaceAuth(space);
const { sentinelCreds } = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });

let logins = 0, greets = true;
/** Greets a client and refuses its login, or says nothing at all. */
const server = createServer((socket) => {
  socket.on("error", () => {}).on("data", (data) => {
    if (!String(data).includes("CONNECT")) return;
    logins++;
    socket.end("-ERR 'Authorization Violation'\r\n");
  });
  if (greets) socket.write('INFO {"server_id":"x","version":"2.12.0","max_payload":1048576,"headers":true,"auth_required":true}\r\n');
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const servers = `nats://127.0.0.1:${(server.address() as AddressInfo).port}`;

/** One call whose credential takes `seconds`, on a clock that is moved on instead of waited for. */
async function call(seconds: number, deadlineMs?: number): Promise<{ code?: string; message: string; logins: number }> {
  logins = 0;
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const bearer = async (): Promise<string> => { mock.timers.tick(seconds * 1_000); return token; };
  try {
    await invokeUserManager({ space, servers, tls: false, lifecycleUid, managerInstanceId, userAuth: { owner, actor, sentinelCreds, bearerCmd: ["unused"] } },
      bearer, "ps", undefined, deadlineMs === undefined ? {} : { deadlineMs });
    return { message: "answered", logins };
  } catch (e) {
    return { ...(e instanceof EpEnvelopeError ? { code: e.code } : {}), message: e instanceof Error ? e.message : String(e), logins };
  } finally {
    mock.timers.reset();
  }
}

try {
  const quick = await call(1), slow = await call(17);
  check("a call without a deadline of its own goes on when its credential took 17 seconds", quick.logins === 1 && slow.logins === 1 && slow.code === quick.code, { quick, slow });
  const named = await call(17, 15_000);
  check("a deadline the caller names still covers the credential", named.logins === 0 && named.code === "deadline-exceeded" && named.message.includes("WAS NOT RUN"), named);
  greets = false;
  const silent = await call(0, 400);
  check("a message server that does not answer in time is named as the reason", silent.code === "unavailable" && silent.message.includes("message server") && silent.message.includes("WAS NOT RUN"), silent);
} finally {
  server.close();
}
finish();
