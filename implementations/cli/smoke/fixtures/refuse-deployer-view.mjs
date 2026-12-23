/**
 * Preloaded into one `cotal down --preserve-state` child with `--import`. The stock auth provider
 * answers the first SMOKE_DEPLOYER_VIEWS exchanges for the `deployer` view. Every later one fails
 * the way the provider reports an auth service that does not answer. No other exchange changes. Each
 * deployer exchange appends "ok" or "refused" to the file named by SMOKE_DEPLOYER_TRACE.
 */
import { appendFileSync } from "node:fs";
import { cotalAuthProvider } from "@cotal-ai/auth";

const allowed = Number(process.env.SMOKE_DEPLOYER_VIEWS);
const stock = cotalAuthProvider.userCredentials;
let seen = 0;

cotalAuthProvider.userCredentials = async (request) => {
  if (request.view !== "deployer") return stock.call(cotalAuthProvider, request);
  const refused = ++seen > allowed;
  appendFileSync(process.env.SMOKE_DEPLOYER_TRACE, `${refused ? "refused" : "ok"}\n`);
  if (refused) throw Object.assign(new Error(`the user-auth service for space "${request.space}" did not answer the exchange`), { code: "unavailable" });
  return stock.call(cotalAuthProvider, request);
};
