/**
 * Preloaded into one `cotal down --preserve-state` child with `--import`, to refuse one step of its
 * connection or sign-in. Every sign-in exchange appends "<view>:ok" or "<view>:refused" to the file
 * named by SMOKE_TRACE, where the exchange without a view is "base".
 *
 * SMOKE_REFUSE_VIEW=<view>:<n>    the stock auth provider answers the first n exchanges for that view.
 *                                 Every later one fails as when the auth service does not answer.
 * SMOKE_REFUSE_DIALS=<n>:<path>   while the file at path exists, the first n connections to the
 *                                 broker send no credential, so the broker refuses them.
 */
import { appendFileSync, existsSync } from "node:fs";
import { Socket } from "node:net";
import { cotalAuthProvider } from "@cotal-ai/auth";

const { SMOKE_TRACE: trace, SMOKE_REFUSE_VIEW: view = "none:0", SMOKE_REFUSE_DIALS: dials = "" } = process.env;
// A daemon this command starts loads the preload too, and must connect as it normally does.
delete process.env.SMOKE_REFUSE_VIEW;
delete process.env.SMOKE_REFUSE_DIALS;
const [refusedView, allowed] = view.split(":");
const stock = cotalAuthProvider.userCredentials;
let seen = 0;

cotalAuthProvider.userCredentials = async (request) => {
  const view = request.view ?? "base";
  const refused = view === refusedView && ++seen > Number(allowed);
  appendFileSync(trace, `${view}:${refused ? "refused" : "ok"}\n`);
  if (refused) throw Object.assign(new Error(`the user-auth service for space "${request.space}" did not answer the exchange`), { code: "unavailable" });
  return stock.call(cotalAuthProvider, request);
};

const [, limit, marker] = /^(\d+):(.+)$/.exec(dials) ?? [];
let left = Number(limit ?? 0);
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...rest) {
  if (left > 0 && Buffer.from(chunk).toString("latin1", 0, 9) === "CONNECT {" && existsSync(marker)) {
    left--;
    appendFileSync(trace, "dial:refused\n");
    return write.call(this, 'CONNECT {"verbose":false,"pedantic":false,"protocol":1}\r\nPING\r\n', ...rest);
  }
  return write.call(this, chunk, ...rest);
};
