import { appendFileSync } from "node:fs";
import { cotalAuthProvider } from "@cotal-ai/auth";
import { epcStreamName, parseEpSubject } from "@cotal-ai/core";
import { NatsConnectionImpl } from "@nats-io/transport-node";

const { SMOKE_TAGS_CASE: fault, SMOKE_TAGS_SPACE: space, SMOKE_TAGS_TRACE: trace } = process.env;
const note = event => appendFileSync(trace, `${event}\n`);
const credentials = cotalAuthProvider.userCredentials;
cotalAuthProvider.userCredentials = async function (...args) {
  const result = await credentials.apply(this, args);
  note("exchange");
  if (fault === "broker-auth") {
    const [header, claims, signature] = result.bearer.split(".");
    return { ...result, bearer: `${header}.${claims}.${signature[0] === "A" ? "B" : "A"}${signature.slice(1)}` };
  }
  return result;
};

const connection = NatsConnectionImpl.prototype;
const publish = connection.publish;
connection.publish = function (subject, ...args) {
  const request = parseEpSubject(subject);
  if (request?.plane === "request" && request.endpoint === "auth") note(request.command);
  return publish.call(this, subject, ...args);
};

const request = connection.request;
connection.request = function (subject, ...args) {
  if (fault === "contract-read" && subject.startsWith(`$JS.API.DIRECT.GET.${epcStreamName(space)}.`)) {
    note("contract-read");
    return Promise.reject(new Error("fixture failed the contract read"));
  }
  return request.call(this, subject, ...args);
};
