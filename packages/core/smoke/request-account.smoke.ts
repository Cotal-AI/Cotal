/**
 * The request account's claims and the reading of the broker's statement (SPEC 13.2). Static: it decodes
 * what the core functions sign and needs no broker. The same statement on a real broker is
 * `smoke:artifacts-caller`.
 *
 * Run: pnpm smoke:request-account
 */
import { headers, Match, type MsgHdrs } from "@nats-io/transport-node";
import { encodeAccount, type Account, type Import } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  createBrokerAuth, createRequestAccount, createSpaceAccountAuth, credsClaims, decodeNatsJwt, epServeSubscribeRows, importRequestAccount,
  mintRequestReaderCreds, newIdentity, requestAccountBrokerFault, requestAccountSubjects, requestImportsFault, requestReaderRows,
  retireRequestReaders, statedPublisher, REQUEST_INFO_HEADER, type BrokerAuth,
} from "@cotal-ai/core";

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; console.log(`  ✓ ${n}`); } else { fail++; console.log("  ✗ FAIL:", n, extra !== undefined ? JSON.stringify(extra) : ""); } };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "accepted", (e: Error) => e.message);
type Claims = { sub?: string; iss?: string; name?: string; iat?: number; nats: Partial<Account> };
const claimsOf = (jwt: string) => decodeNatsJwt<Claims>(jwt);

const SPACE = "reqacct", ENDPOINT = "artifacts";
const broker = await createBrokerAuth("request-account");
const data = await createSpaceAccountAuth(broker, SPACE);
const requests = await createRequestAccount(broker, SPACE, [ENDPOINT]);
const signer = fromSeed(new TextEncoder().encode(broker.operator.seed!));
/** The data account's claim, signed again with these changes. */
const dataWith = (change: Partial<Account>) => encodeAccount(claimsOf(data.account.jwt).name!, fromPublic(data.account.pub), { ...claimsOf(data.account.jwt).nats, ...change }, { signer });

console.log("1. the request account exports the endpoint's request subjects and holds nothing else");
{
  // Written out, so a builder that drifts is caught.
  const literal = ["ep.one", "ep.all", "ep.inst", "ep.v1.one", "ep.v1.all", "ep.v1.inst"].map((rail) => `cotal.${SPACE}.${rail}.${ENDPOINT}.>`);
  c("the subjects are the six request rails", same(requestAccountSubjects(SPACE, ENDPOINT), literal), requestAccountSubjects(SPACE, ENDPOINT));
  const { nats, iss, sub } = claimsOf(requests.account.jwt);
  c("each is a private service export", same(nats.exports?.map((e) => [e.subject, e.type, e.token_req]), literal.map((s) => [s, "service", true])), nats.exports);
  c("the broker keeps the unused way back of a request for one second", nats.exports?.every((e) => e.response_threshold === 1e9) === true, nats.exports);
  c("the operator signed it, and it is another account than the data account", iss === signer.getPublicKey() && sub === requests.account.pub && sub !== data.account.pub);
  c("it has no JetStream, no leaf node and no import", nats.limits?.mem_storage === 0 && nats.limits.disk_storage === 0 && nats.limits.leaf === 0 && nats.limits.imports === 0 && !nats.imports?.length, nats.limits);
  c("an account for no endpoint is refused", /name at least one endpoint/.test(await refusal(createRequestAccount(broker, SPACE, []))));
  const stripped = { operator: { ...broker.operator, seed: undefined } } as unknown as BrokerAuth;
  c("a broker record without the operator seed is refused", /operator seed is required/.test(await refusal(createRequestAccount(stripped, SPACE, [ENDPOINT]))));
}

console.log("2. the data account imports them and keeps every other field of its claim");
{
  c("a data account without the import is named", /does not import/.test(requestImportsFault(data.account.jwt, requests) ?? ""), requestImportsFault(data.account.jwt, requests));
  const before = claimsOf(await dataWith({ revocations: { "*": 1_700_000_000 }, limits: { ...claimsOf(data.account.jwt).nats.limits!, conn: 77 } }));
  const jwt = await importRequestAccount(broker, await dataWith({ revocations: { "*": 1_700_000_000 }, limits: { ...claimsOf(data.account.jwt).nats.limits!, conn: 77 } }), requests);
  const after = claimsOf(jwt);
  const { imports, ...rest } = after.nats, { imports: _none, ...restBefore } = before.nats;
  c("limits, signing keys and revocations stay", same(rest, restBefore) && after.sub === data.account.pub && after.name === before.name, { rest, restBefore });
  c("six shared service imports of the request account", imports?.length === 6 && imports.every((i) => i.type === "service" && i.share === true && i.account === requests.account.pub && !!i.token), imports);
  c("the claim has no fault, and importing again returns the same claim", requestImportsFault(jwt, requests) === undefined && await importRequestAccount(broker, jwt, requests) === jwt);

  const stream = { name: "events", subject: "events.>", account: requests.account.pub, type: "stream" } as Import;
  const withStream = claimsOf(await importRequestAccount(broker, await dataWith({ imports: [stream] }), requests)).nats.imports!;
  c("a stream import is kept", withStream.length === 7 && withStream[0]!.subject === "events.>", withStream.map((i) => i.subject));

  const foreign = await dataWith({ imports: [{ name: "x", subject: "other.service", account: requests.account.pub, type: "service" } as Import] });
  c("another service import is a fault and is refused by name", /imports another service, other\.service/.test(requestImportsFault(foreign, requests) ?? "") && /imports another service, other\.service/.test(await refusal(importRequestAccount(broker, foreign, requests))));

  const lost = await createRequestAccount(broker, SPACE, [ENDPOINT]);
  const stale = await importRequestAccount(broker, data.account.jwt, lost);
  const renewed = claimsOf(await importRequestAccount(broker, stale, requests)).nats.imports!;
  c("the imports of an earlier request account are a fault and are replaced", requestImportsFault(stale, requests) !== undefined && renewed.length === 6 && renewed.every((i) => i.account === requests.account.pub), renewed.map((i) => i.account));

  for (const [what, change] of [["does not share the publisher", { share: false }], ["has no activation", { token: undefined }], ["maps the subject", { local_subject: "elsewhere.>" }]] as const) {
    const imports = claimsOf(jwt).nats.imports!.map((i, n) => n === 0 ? { ...i, ...change } as Import : i);
    c(`an import that ${what} is a fault`, /does not import/.test(requestImportsFault(await dataWith({ imports }), requests) ?? ""));
  }
  const otherBroker = await createBrokerAuth("another");
  c("a data account of another operator is not signed again", /not signed by this broker's operator/.test(await refusal(importRequestAccount(otherBroker, data.account.jwt, requests))));
}

console.log("3. a request reader reads one instance's requests and publishes nothing");
{
  const reader = { endpoint: ENDPOINT, instanceId: "a".repeat(26), commands: ["put-begin", "fetch-begin"] };
  const id = newIdentity(), creds = await mintRequestReaderCreds(requests, reader, id);
  const claims = credsClaims(creds) as Claims & { nats: { issuer_account?: string; sub?: { allow?: string[]; deny?: string[] }; pub?: { allow?: string[]; deny?: string[] } }; exp?: number };
  const rows = [...reader.commands, "describe"].flatMap((command) => epServeSubscribeRows(SPACE, ENDPOINT, reader.instanceId, command));
  c("its subscriptions are the serve rows of its commands and describe", same(claims.nats.sub?.allow, rows) && same(requestReaderRows(SPACE, reader), rows), claims.nats.sub);
  c("it may publish nothing", same(claims.nats.pub?.deny, [">"]) && !claims.nats.pub?.allow?.length, claims.nats.pub);
  c("it is a user of the request account and it expires", claims.nats.issuer_account === requests.account.pub && claims.sub === id.id && typeof claims.exp === "number", claims);
  c("an endpoint the account does not serve is refused", /does not take requests for manager/.test(await refusal(mintRequestReaderCreds(requests, { ...reader, endpoint: "manager" }, id))));

  const at = Math.floor(Date.now() / 1000), retired = await retireRequestReaders(broker, requests, at);
  c("retiring its readers signs the account again with every key and export kept",
    same(claimsOf(retired.account.jwt).nats.revocations, { "*": at }) && same(claimsOf(retired.account.jwt).nats.exports, claimsOf(requests.account.jwt).nats.exports)
    && same(claimsOf(retired.account.jwt).nats.signing_keys, claimsOf(requests.account.jwt).nats.signing_keys) && retired.account.pub === requests.account.pub);
  c("a time that is none is refused", /whole number of Unix seconds/.test(await refusal(retireRequestReaders(broker, requests, 0))));
  c("another operator cannot retire them", /not signed by this broker's operator/.test(await refusal(retireRequestReaders(await createBrokerAuth("another"), requests, at))));
}

console.log("4. who the broker states as the publisher");
{
  const acc = data.account.pub, key = "U" + "A".repeat(55);
  const header = (value: unknown, name = REQUEST_INFO_HEADER): MsgHdrs => { const h = headers(); h.append(name, typeof value === "string" ? value : JSON.stringify(value), Match.Exact); return h; };
  const minted = { acc, user: key, kind: "Client", id: 7, server: "s", tags: ["principal:local.alice", "other:x"] };
  const owner = `u_${"a".repeat(26)}`;
  const signedIn = { acc, user: `${owner}-worker`, kind: "Client", id: 8, server: "s" };
  const read = (value: unknown, account = acc) => statedPublisher(header(value), account);
  c("a minted credential is named by its tag", same(read(minted), { principal: "local.alice" }), read(minted));
  c("a signed-in credential is named by its user name", same(read(signedIn), { principal: `${owner}.worker` }), read(signedIn));
  c("a tag and a user name that agree are one principal", same(read({ ...minted, user: "local-alice" }), { principal: "local.alice" }), read({ ...minted, user: "local-alice" }));

  const twice = header(minted); twice.append(REQUEST_INFO_HEADER, JSON.stringify(minted), Match.Exact);
  const spelledTwice = header(minted); spelledTwice.append("nats-request-info", JSON.stringify(minted), Match.Exact);
  const refused: [string, ReturnType<typeof statedPublisher>][] = [
    ["no headers", statedPublisher(undefined, acc)],
    ["other headers only", statedPublisher(header("1", "Nats-Msg-Id"), acc)],
    ["the header twice", statedPublisher(twice, acc)],
    ["the header in two spellings", statedPublisher(spelledTwice, acc)],
    ["the header in another spelling", statedPublisher(header(minted, "nats-request-info"), acc)],
    ["an empty value", read("")],
    ["a value that is no JSON", read("{")],
    ["a value that is a list", read([minted])],
    ["a value that is null", read("null")],
    ["no kind", read({ ...minted, kind: undefined })],
    ...["JetStream", "Account", "System", "Leafnode", "Router", "client", 1].map((kind): [string, ReturnType<typeof statedPublisher>] => [`the kind ${kind}`, read({ ...minted, kind })]),
    ["an earlier import", read({ ...minted, svc: "OTHER" })],
    ["another account", read({ ...minted, acc: requests.account.pub })],
    ["no account", read({ ...minted, acc: undefined })],
    ["tags that are no list", read({ ...minted, tags: "principal:local.alice" })],
    ["a tag that is no text", read({ ...minted, tags: [1] })],
    ["two principal tags", read({ ...minted, tags: ["principal:local.alice", "principal:local.bob"] })],
    ["a principal tag that names none", read({ ...minted, tags: ["principal:"], user: "local-alice" })],
    ["a tag and a user name that disagree", read({ ...minted, user: "local-bob" })],
    ["neither a tag nor a principal's name", read({ ...minted, tags: [] })],
  ];
  for (const [what, got] of refused) c(`${what}: refused`, "refused" in got && got.refused.length > 0, got);
}

console.log("5. the broker versions that state it");
{
  for (const v of ["2.12.6", "2.12.10", "2.14.0", "2.15.1", "2.15.1-RC.1", "3.0.0"]) c(`${v} can`, requestAccountBrokerFault(v) === undefined, requestAccountBrokerFault(v));
  for (const v of ["2.12.5", "2.12.6-RC.1", "2.11.15", "2.10.29", "1.4.1", "", "latest", undefined]) c(`${v ?? "no version"} cannot`, /needs 2\.12\.6 or later/.test(requestAccountBrokerFault(v) ?? ""), requestAccountBrokerFault(v));
}

console.log(`\nrequest-account: ${ok} passed, ${fail} failed`);
if (fail) process.exit(1);
