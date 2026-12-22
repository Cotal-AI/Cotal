/**
 * The live conformance suite's user-auth mesh fixture, run as its own process:
 *
 *   tsx implementations/auth/smoke/_live-user-auth-fixture.ts
 *
 * It hosts a local Better Auth identity provider (in-memory, loopback only) with one disposable user,
 * so a user-auth mesh needs no external sign-in. It prints `COTAL_LIVE_USER_AUTH_READY {"idp":"<url>"}`
 * once the provider answers, and then reads one request per line on stdin:
 *
 *   login   signs the disposable user in through the device flow into $COTAL_HOME, approving the
 *           device itself, and answers `COTAL_LIVE_USER_AUTH_LOGIN {"sub":"<subject>"}`.
 *
 * A failed request answers `COTAL_LIVE_USER_AUTH_ERROR {"message":"..."}`. It exits when stdin closes
 * or it is signalled. The mesh itself (`cotal up --user-auth`) and the actor grant stay with the
 * runner, which sees the ready line and the subject only.
 */
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { jwt } from "better-auth/plugins/jwt";
import { deviceAuthorization } from "better-auth/plugins/device-authorization";
import { bearer } from "better-auth/plugins/bearer";
import { toNodeHandler } from "better-auth/node";
import { establishIdpSession } from "../src/index.js";
import { approveDevice } from "./_device-approval.js";
import { privateUserHome } from "@cotal-ai/smoke-kit";
privateUserHome();

const CLIENT_ID = "cotal-cli";
const PREFIX = "COTAL_LIVE_USER_AUTH_";
const say = (tag: string, data: unknown): void => console.log(`${PREFIX}${tag} ${JSON.stringify(data)}`);

const home = process.env.COTAL_HOME;
if (!home) {
  console.error("COTAL_HOME is not set: the sign-in is saved there");
  process.exit(2);
}

let handler: ReturnType<typeof toNodeHandler> | undefined;
const idp = createServer((req, res) => handler!(req, res));
await new Promise<void>((done) => idp.listen(0, "127.0.0.1", done));
const origin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const base = `${origin}/api/auth`;
const auth = betterAuth({
  baseURL: origin,
  secret: randomBytes(24).toString("hex"),
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [
    jwt({ jwt: { issuer: origin, audience: origin } }),
    deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id) => id === CLIENT_ID }),
    bearer(),
  ],
});
handler = toNodeHandler(auth);
const signup = await auth.api.signUpEmail({
  body: { email: `live-${randomBytes(4).toString("hex")}@example.test`, password: randomBytes(16).toString("hex"), name: "Live Conformance" },
  returnHeaders: true,
});
const cookie = signup.headers.get("set-cookie")!.split(";")[0]!;

const stop = (): never => {
  idp.closeAllConnections();
  idp.close();
  process.exit(0);
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
say("READY", { idp: base });

for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() !== "login") {
    say("ERROR", { message: `unknown request ${JSON.stringify(line.slice(0, 40))}` });
    continue;
  }
  try {
    const { sub } = await establishIdpSession({
      dir: home, idpUrl: base, clientId: CLIENT_ID,
      onPrompt: (prompt) => approveDevice({ base, cookie, origin }, prompt.userCode),
    });
    say("LOGIN", { sub });
  } catch (e) {
    say("ERROR", { message: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
  }
}
stop();
