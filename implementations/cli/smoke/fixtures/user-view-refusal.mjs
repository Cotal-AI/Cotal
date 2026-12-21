/**
 * The auth-provider double for the user-view-refusal smoke, preloaded into the CLI child with
 * `--import`. The base exchange (the connect, which asks for no view) always answers a bearer whose
 * principal a client can read. Every elevated-view exchange answers by the mode named in
 * SMOKE_USER_VIEW_MODE: "signed-out" (the default) throws the sign-in failure the provider's own
 * login gate throws once a session is gone, "refused" throws the auth service's own denial with
 * its `refused` code, and "grant" answers a view bearer. Each exchange appends "<view> ok" or
 * "<view> refused" to the file named by SMOKE_USER_TRACE, so a suite can prove which exchanges ran
 * and which one was refused. The provider object here is the module instance the CLI resolves by
 * name, so the patch reaches the registry's copy.
 */
import { appendFileSync } from "node:fs";
import { cotalAuthProvider } from "@cotal-ai/auth";

const idpUrl = "https://idp.example/api/auth";
const mode = process.env.SMOKE_USER_VIEW_MODE ?? "signed-out";
const trace = process.env.SMOKE_USER_TRACE;
// The bearer's ids are NATS-safe tokens: the product validates owner and actor as one
// [A-Za-z0-9_] segment before it dials, so a hyphen in them fails before any connection opens.
const claims = Buffer.from(
  JSON.stringify({ sub: "smokeowner", act: { actor: "cli", lifecycleUid: "smoke_lifecycle_1" } }),
).toString("base64url");
const note = (exchange, outcome) => {
  if (trace) appendFileSync(trace, `${exchange} ${outcome}\n`);
};

cotalAuthProvider.userCredentials = async ({ view }) => {
  if (view === undefined) {
    note("base", "ok");
    return { bearer: `smoke.${claims}.sig`, sentinelCreds: "smoke sentinel" };
  }
  if (mode === "grant") {
    note(view, "ok");
    return { bearer: `smoke.${claims}.sig`, sentinelCreds: "smoke sentinel" };
  }
  note(view, "refused");
  if (mode === "refused") {
    throw Object.assign(
      new Error(
        `signed in, but the exchange for actor "cli" (view "${view}") was refused: the actor row for owner "smoke-owner" holds no admin scope; grant it again with \`cotal actor grant cli --sub smoke-owner --full\``,
      ),
      { code: "refused" },
    );
  }
  throw Object.assign(
    new Error(
      `not logged in to ${idpUrl} - this space requires a user identity and there is no anonymous fallback; run \`cotal login --idp ${idpUrl}\` to sign in again`,
    ),
    { code: "signed-out" },
  );
};
