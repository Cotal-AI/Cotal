/**
 * Preloaded into one `cotal down --preserve-state` child with `--import`, to refuse one step of its
 * connection or sign-in. Every sign-in exchange appends "<view>:ok" or "<view>:refused" to the file
 * named by SMOKE_TRACE, where the exchange without a view is "base". One that names a manager
 * instance appends "instance:<id>" first.
 *
 * SMOKE_REFUSE_VIEW=<view>:<n>    the stock auth provider answers the first n exchanges for that view.
 *                                 Every later one fails as when the auth service does not answer. A
 *                                 comma separates several.
 * SMOKE_REFUSE_DIALS=<n>:<path>   while the file at path exists, the first n connections to the
 *                                 broker send no credential, so the broker refuses them.
 * SMOKE_REFUSE_ABORT=1            changes the abort's attempt id by one same-size byte, so the real
 *                                 manager refuses it while retaining the attempt the command holds.
 * SMOKE_DROP_BEFORE_ABORT=1       sends a valid abort before the command's abort, so the second real
 *                                 manager answer proves that it does not hold the attempt.
 * SMOKE_REFUSE_COMMIT=1           changes the commit's attempt id in the same way as the abort's, so
 *                                 the real manager refuses it before it stops anything.
 *
 * Each prepare, commit and abort sent appends "prepare:<attempt>" and so on, and an answer that
 * the manager does not hold the attempt appends "answer:not-held".
 */
import { appendFileSync, existsSync } from "node:fs";
import { Socket } from "node:net";
import { cotalAuthProvider } from "@cotal-ai/auth";

const { SMOKE_TRACE: trace, SMOKE_REFUSE_VIEW: views = "", SMOKE_REFUSE_DIALS: dials = "", SMOKE_REFUSE_ABORT: refuseAbort, SMOKE_DROP_BEFORE_ABORT: dropBeforeAbort, SMOKE_REFUSE_COMMIT: refuseCommit } = process.env;
// A daemon this command starts loads the preload too, and must connect as it normally does.
delete process.env.SMOKE_REFUSE_VIEW;
delete process.env.SMOKE_REFUSE_DIALS;
delete process.env.SMOKE_REFUSE_ABORT;
delete process.env.SMOKE_DROP_BEFORE_ABORT;
delete process.env.SMOKE_REFUSE_COMMIT;
/** The exchanges each refused view still gets. */
const answered = new Map(views.split(",").filter(Boolean).map((entry) => entry.split(":")).map(([view, n]) => [view, Number(n)]));
const stock = cotalAuthProvider.userCredentials;

cotalAuthProvider.userCredentials = async (request) => {
  const view = request.view ?? "base";
  const left = answered.get(view);
  if (left !== undefined) answered.set(view, left - 1);
  const refused = left !== undefined && left <= 0;
  appendFileSync(trace, `${request.managerInstanceId ? `instance:${request.managerInstanceId}\n` : ""}${view}:${refused ? "refused" : "ok"}\n`);
  if (refused) throw Object.assign(new Error(`the user-auth service for space "${request.space}" did not answer the exchange`), { code: "unavailable" });
  return stock.call(cotalAuthProvider, request);
};

const push = Socket.prototype.push;
Socket.prototype.push = function (chunk, ...rest) {
  if (chunk && Buffer.from(chunk).includes("is not the active manager attempt")) appendFileSync(trace, "answer:not-held\n");
  return push.call(this, chunk, ...rest);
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
  const command = /"command":"((?:prepare|commit|abort)-preservation)"/.exec(text)?.[1];
  const attempt = command ? /"args":\{"attemptId":"([^"]+)"/.exec(text)?.[1] : undefined;
  if (command && attempt) {
    appendFileSync(trace, `${command.replace("-preservation", "")}:${attempt}\n`);
    if ((command === "abort-preservation" && refuseAbort === "1") || (command === "commit-preservation" && refuseCommit === "1")) {
      const last = attempt.at(-1);
      const changed = `${attempt.slice(0, -1)}${last === "x" ? "y" : "x"}`;
      text = text.replace(`"attemptId":"${attempt}"`, `"attemptId":"${changed}"`);
      return write.call(this, Buffer.from(text), ...rest);
    }
    if (command === "abort-preservation" && dropBeforeAbort === "1") {
      // The same request again under another id and nonce, which the nonce ends the subject of. Only
      // the publish is repeated, so the command's own subscription stays as it is.
      const publish = /H?PUB cotal\.\S+\.abort-preservation\.\S+\.([^.\s]+) [\s\S]*/.exec(text);
      const requestId = /"id":"([^"]+)"/.exec(text)?.[1];
      if (publish && requestId) {
        const other = (value) => value.replace(/.$/, (last) => last === "a" ? "b" : "a");
        appendFileSync(trace, `abort:${attempt}\n`);
        write.call(this, Buffer.from(publish[0].replaceAll(requestId, other(requestId)).replaceAll(publish[1], other(publish[1]))));
      }
    }
  }
  return write.call(this, chunk, ...rest);
};
