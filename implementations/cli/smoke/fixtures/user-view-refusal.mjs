/**
 * The auth-provider double for the user-view-refusal smoke, preloaded into the CLI child with
 * `--import`. The base exchange (the connect, which asks for no view) answers a bearer whose
 * principal a client can read; every elevated-view exchange reports the sign-in it would need,
 * with the `signed-out` code the provider's own login gate throws once the session is gone. The
 * provider object here is the module instance the CLI resolves by name, so the patch reaches the
 * registry's copy.
 */
import { cotalAuthProvider } from "@cotal-ai/auth";

const idpUrl = "https://idp.example/api/auth";
const claims = Buffer.from(
  JSON.stringify({ sub: "smoke-owner", act: { actor: "cli", lifecycleUid: "smoke-lifecycle-1" } }),
).toString("base64url");

cotalAuthProvider.userCredentials = async ({ view }) => {
  if (view === undefined) return { bearer: `smoke.${claims}.sig`, sentinelCreds: "smoke sentinel" };
  throw Object.assign(
    new Error(
      `not logged in to ${idpUrl} - this space requires a user identity and there is no anonymous fallback; run \`cotal login --idp ${idpUrl}\` to sign in again`,
    ),
    { code: "signed-out" },
  );
};
