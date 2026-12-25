/**
 * Preloaded into one `cotal down --preserve-state` child with `--import`, to refuse one step of its
 * connection or sign-in. Every sign-in exchange appends "<view>:ok" or "<view>:refused" to the file
 * named by SMOKE_TRACE, where the exchange without a view is "base".
 *
 * SMOKE_REFUSE_VIEW=<view>:<n>    the stock auth provider answers the first n exchanges for that view.
 *                                 Every later one fails as when the auth service does not answer.
 * SMOKE_SHORT_SIGN_IN=<seconds>   the first sign-in to the manager asks the auth service for that
 *                                 lifetime, and the roster read after the prepare waits until the
 *                                 auth service no longer accepts it.
 * SMOKE_REFUSE_DIALS=<n>:<path>   while the file at path exists, the first n connections to the
 *                                 broker send no credential, so the broker refuses them.
 * SMOKE_REFUSE_ABORT=1            changes the abort's attempt id by one same-size byte, so the real
 *                                 manager refuses it while retaining the attempt the command holds.
 * SMOKE_DROP_BEFORE_ABORT=1       sends a valid abort before the command's abort, so the second real
 *                                 manager answer proves it no longer holds the attempt.
 */
import { appendFileSync, existsSync } from "node:fs";
import { Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { cotalAuthProvider } from "@cotal-ai/auth";

const { SMOKE_TRACE: trace, SMOKE_REFUSE_VIEW: view = "none:0", SMOKE_SHORT_SIGN_IN: short, SMOKE_REFUSE_DIALS: dials = "", SMOKE_REFUSE_ABORT: refuseAbort, SMOKE_DROP_BEFORE_ABORT: dropBeforeAbort } = process.env;
// A daemon this command starts loads the preload too, and must connect as it normally does.
delete process.env.SMOKE_REFUSE_VIEW;
delete process.env.SMOKE_SHORT_SIGN_IN;
delete process.env.SMOKE_REFUSE_DIALS;
delete process.env.SMOKE_REFUSE_ABORT;
delete process.env.SMOKE_DROP_BEFORE_ABORT;
const [refusedView, allowed] = view.split(":");
const stock = cotalAuthProvider.userCredentials;
let seen = 0;
let prepared = false;
let shortEndsAt;

if (short !== undefined) {
  const fetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const body = String(input).endsWith("/exchange") ? JSON.parse(init.body) : undefined;
    if (body?.view !== "manager-caller" || shortEndsAt !== undefined) return fetch(input, init);
    shortEndsAt = Date.now() + Number(short) * 1_000;
    return fetch(input, { ...init, body: JSON.stringify({ ...body, ttlSec: Number(short) }) });
  };
}

cotalAuthProvider.userCredentials = async (request) => {
  const view = request.view ?? "base";
  if (prepared && shortEndsAt !== undefined && view === "deployer") {
    await delay(Math.max(0, shortEndsAt + 7_000 - Date.now())); // 5 seconds of clock tolerance, and the seconds a JWT rounds to
    prepared = false;
    appendFileSync(trace, "sign-in:expired\n");
  }
  const refused = view === refusedView && ++seen > Number(allowed);
  appendFileSync(trace, `${view}:${refused ? "refused" : "ok"}\n`);
  if (refused) throw Object.assign(new Error(`the user-auth service for space "${request.space}" did not answer the exchange`), { code: "unavailable" });
  return stock.call(cotalAuthProvider, request);
};

const [, limit, marker] = /^(\d+):(.+)$/.exec(dials) ?? [];
let left = Number(limit ?? 0);
const write = Socket.prototype.write;
Socket.prototype.write = function (chunk, ...rest) {
  const bytes = Buffer.from(chunk);
  if (left > 0 && bytes.toString("latin1", 0, 9) === "CONNECT {" && existsSync(marker)) {
    left--;
    appendFileSync(trace, "dial:refused\n");
    return write.call(this, 'CONNECT {"verbose":false,"pedantic":false,"protocol":1}\r\nPING\r\n', ...rest);
  }
  let text = bytes.toString("utf8");
  const command = /"command":"(prepare-preservation|abort-preservation)"/.exec(text)?.[1];
  const attempt = command ? /"args":\{"attemptId":"([^"]+)"/.exec(text)?.[1] : undefined;
  if (command && attempt) {
    appendFileSync(trace, `${command === "prepare-preservation" ? "prepare" : "abort"}:${attempt}\n`);
    if (command === "prepare-preservation") prepared = true;
    if (command === "abort-preservation" && refuseAbort === "1") {
      const last = attempt.at(-1);
      const changed = `${attempt.slice(0, -1)}${last === "x" ? "y" : "x"}`;
      text = text.replace(`"attemptId":"${attempt}"`, `"attemptId":"${changed}"`);
      return write.call(this, Buffer.from(text), ...rest);
    }
    if (command === "abort-preservation" && dropBeforeAbort === "1") {
      const requestId = /"id":"([^"]+)"/.exec(text)?.[1];
      const nonce = /cotal\.[^.]+\.ep\.v1\.one\.manager\.abort-preservation\.[^.]+\.[^.]+\.[^.]+\.([^.\s]+)/.exec(text)?.[1];
      if (requestId && nonce) {
        const nextRequestId = requestId.replace(/.$/, (last) => last === "a" ? "b" : "a");
        const nextNonce = nonce.replace(/.$/, (last) => last === "a" ? "b" : "a");
        text = text.replaceAll(requestId, nextRequestId).replaceAll(nonce, nextNonce);
        write.call(this, Buffer.from(text), ...rest);
      }
    }
  }
  return write.call(this, chunk, ...rest);
};
