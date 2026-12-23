/**
 * The request account: how an endpoint learns from the broker who published a request (SPEC 13.2).
 *
 * A space that serves such an endpoint has a second NATS account beside its data account. The request
 * account exports the endpoint's request subjects as a service, and only the data account may import
 * them. The import has `share` set, so the broker writes `Nats-Request-Info` on each request it carries
 * over: the account, the user and the kind of the connection that published it. It replaces a header of
 * that name that the publisher sent. The serving process takes requests from the request account alone,
 * so {@link statedPublisher} can hold every one of them against its subject's caller. Callers publish on
 * the subjects they always used, with the credentials they have.
 *
 * The header can be trusted from nats-server 2.12.6 on ({@link requestAccountBrokerFault}).
 */
import type { MsgHdrs } from "@nats-io/transport-node";
import { encodeAccount, encodeActivation, encodeUser, fmtCreds, type Account, type Activation, type Import } from "@nats-io/jwt";
import { createAccount, fromPublic, fromSeed } from "@nats-io/nkeys";
import { epServeSubscribeRows } from "./endpoint-grants.js";
import { EP_RAIL_V1, endpointToken } from "./endpoint-subjects.js";
import { isAccountNkey, type Identity } from "./identity.js";
import { decodeNatsJwt, nativeNkeySigner } from "./nkey-signer.js";
import { STANDING_RENEWABLE_TTL_SEC, type BrokerAuth, type SpaceAccountAuth } from "./provision-jwt.js";
import { PRINCIPAL_TAG_PREFIX, principalFromName, principalFromTags, spacePrefix, token } from "./subjects.js";

/** The header in which the broker states who published a message that crossed an account import. */
export const REQUEST_INFO_HEADER = "Nats-Request-Info";

/** One space's request account and the endpoints whose requests it takes. The `signingSeed` mints its only
 *  user, the serving process's request reader. */
export interface RequestAccountAuth extends SpaceAccountAuth {
  endpoints: string[];
}

interface AccountClaims { sub?: string; iss?: string; iat?: number; name?: string; nats?: Partial<Account> }

/** Every request subject of `endpoint`: the class, scatter and instance rails, legacy and issued. No reply
 *  subject matches, because `reply` stands where the mode does. */
export function requestAccountSubjects(space: string, endpoint: string): string[] {
  return ["ep", `ep.${EP_RAIL_V1}`].flatMap((rail) => ["one", "all", "inst"].map((mode) => `${spacePrefix(space)}.${rail}.${mode}.${endpointToken(endpoint)}.>`));
}

const operatorSigner = (broker: Pick<BrokerAuth, "operator">, who: string) => {
  if (!broker.operator.seed) throw new Error(`${who}: the broker operator seed is required - a stripped broker cannot sign an account`);
  return nativeNkeySigner(new TextEncoder().encode(broker.operator.seed));
};

const REQUEST_ACCOUNT_LIMITS = {
  subs: -1, conn: -1, leaf: 0, imports: 0, exports: -1, data: -1, payload: -1, wildcards: true, mem_storage: 0, disk_storage: 0,
} as const;

/** How long the broker keeps the way back for a request, in nanoseconds. Replies never take it: the serving
 *  process publishes them in the data account. The broker's default of two minutes would hold an entry for
 *  every request of that time. */
const RESPONSE_THRESHOLD_NS = 1_000_000_000;

/** The account's claim: private service exports of the request subjects, and no JetStream, leaf node or import. */
const requestAccountClaim = (space: string, endpoints: readonly string[], signingPub: string): Partial<Account> => ({
  signing_keys: [signingPub],
  limits: { ...REQUEST_ACCOUNT_LIMITS } as Account["limits"],
  exports: endpoints.flatMap((endpoint) => requestAccountSubjects(space, endpoint)).map((subject) => ({ name: subject, subject, type: "service" as const, token_req: true, response_threshold: RESPONSE_THRESHOLD_NS })),
});

/** Make the request account of `space` for `endpoints`, signed by the broker's operator. */
export async function createRequestAccount(broker: Pick<BrokerAuth, "operator">, space: string, endpoints: readonly string[]): Promise<RequestAccountAuth> {
  if (endpoints.length === 0) throw new Error("createRequestAccount: name at least one endpoint");
  const signer = operatorSigner(broker, "createRequestAccount");
  const account = nativeNkeySigner(createAccount().getSeed()), signing = nativeNkeySigner(createAccount().getSeed());
  const jwt = await encodeAccount(`REQ_${token(space)}`, account, requestAccountClaim(space, endpoints, signing.getPublicKey()), { signer });
  const dec = (u: Uint8Array) => new TextDecoder().decode(u);
  return {
    space, endpoints: [...endpoints],
    account: { pub: account.getPublicKey(), seed: dec(account.getSeed()), jwt, signingSeed: dec(signing.getSeed()), signingPub: signing.getPublicKey() },
  };
}

/** The request account with its claim signed again, so that no reader minted at or before `at` (Unix seconds)
 *  connects or stays connected. A reader minted after this has to carry a later issue second. */
export async function retireRequestReaders(broker: Pick<BrokerAuth, "operator">, auth: RequestAccountAuth, at: number): Promise<RequestAccountAuth> {
  if (!Number.isSafeInteger(at) || at <= 0) throw new Error("retireRequestReaders: at must be a positive whole number of Unix seconds");
  const signer = operatorSigner(broker, "retireRequestReaders");
  const claims = decodeNatsJwt<AccountClaims>(auth.account.jwt);
  if (claims.iss !== signer.getPublicKey() || claims.sub !== auth.account.pub)
    throw new Error("retireRequestReaders: the request account was not signed by this broker's operator - refusing to re-sign it");
  const jwt = await encodeAccount(claims.name ?? `REQ_${token(auth.space)}`, fromPublic(auth.account.pub),
    { ...requestAccountClaim(auth.space, auth.endpoints, auth.account.signingPub), revocations: { "*": at } }, { signer });
  return { ...auth, account: { ...auth.account, jwt } };
}

const wantedSubjects = (auth: RequestAccountAuth): string[] => auth.endpoints.flatMap((endpoint) => requestAccountSubjects(auth.space, endpoint));

/** What differs between the data account's service imports and the ones `auth` needs, or `undefined` when
 *  they are these and no other. A second service import in the data account is a fault: the broker keeps the
 *  header of a message that came through an earlier import. */
export function requestImportsFault(dataAccountJwt: string, auth: RequestAccountAuth): string | undefined {
  const claims = decodeNatsJwt<AccountClaims>(dataAccountJwt), wanted = wantedSubjects(auth);
  const services = (claims.nats?.imports ?? []).filter((i) => i.type !== "stream");
  const foreign = services.find((i) => !wanted.includes(i.subject));
  if (foreign) return `it imports another service, ${foreign.subject}`;
  const missing = wanted.find((subject) => {
    const imports = services.filter((i) => i.subject === subject);
    return imports.length !== 1 || !isSharedImport(imports[0]!, auth, claims.sub);
  });
  return missing === undefined ? undefined : `it does not import ${missing} from the request account`;
}

/** An import that keeps the subject, shares the publisher and holds the request account's activation. */
function isSharedImport(i: Import, auth: RequestAccountAuth, dataAccount: string | undefined): boolean {
  if (i.account !== auth.account.pub || i.share !== true || i.to || (i.local_subject && i.local_subject !== i.subject) || !i.token) return false;
  try {
    const activation = decodeNatsJwt<{ sub?: string; iss?: string; exp?: number; nats?: { subject?: string } }>(i.token);
    return activation.sub === dataAccount && activation.iss === auth.account.pub && activation.exp === undefined && activation.nats?.subject === i.subject;
  } catch { return false; }
}

/** The data account's claim with the imports `auth` needs. The same claim when it has them; every other claim
 *  field is kept. An import of these subjects from an earlier request account, whose record is lost, is
 *  replaced. Refuses a data account that imports another service. */
export async function importRequestAccount(broker: Pick<BrokerAuth, "operator">, dataAccountJwt: string, auth: RequestAccountAuth): Promise<string> {
  const fault = requestImportsFault(dataAccountJwt, auth);
  if (fault === undefined) return dataAccountJwt;
  const signer = operatorSigner(broker, "importRequestAccount");
  const claims = decodeNatsJwt<AccountClaims>(dataAccountJwt);
  if (claims.iss !== signer.getPublicKey() || !isAccountNkey(claims.sub ?? ""))
    throw new Error("importRequestAccount: the data account was not signed by this broker's operator - refusing to re-sign it");
  const present = claims.nats?.imports ?? [], wanted = wantedSubjects(auth);
  const other = present.find((i) => i.type !== "stream" && !wanted.includes(i.subject));
  if (other) throw new Error(`importRequestAccount: the data account of "${auth.space}" imports another service, ${other.subject}; the broker would not state the publisher of a request that came through it`);
  const requestAccount = fromSeed(new TextEncoder().encode(auth.account.seed));
  const imports = await Promise.all(wanted.map(async (subject): Promise<Import> => ({
    name: subject, subject, type: "service", account: auth.account.pub, share: true,
    token: await encodeActivation(subject, fromPublic(claims.sub!), requestAccount, "service", { subject } as Partial<Activation>),
  })));
  return encodeAccount(claims.name ?? token(auth.space), fromPublic(claims.sub!), { ...claims.nats, imports: [...present.filter((i) => i.type === "stream"), ...imports] }, { signer });
}

/** The commands of one endpoint instance that a request reader takes. */
export interface RequestReader { endpoint: string; instanceId: string; commands: readonly string[] }

/** The subscriptions a request reader holds: the ones a serve credential has in the data account. */
export const requestReaderRows = (space: string, reader: RequestReader): string[] =>
  [...reader.commands, "describe"].flatMap((command) => epServeSubscribeRows(space, reader.endpoint, reader.instanceId, command));

/** Mint the request account's one kind of user: it reads the requests of one endpoint instance and
 *  publishes nothing. */
export async function mintRequestReaderCreds(auth: RequestAccountAuth, reader: RequestReader, identity: Identity, expiresInSeconds = STANDING_RENEWABLE_TTL_SEC): Promise<string> {
  if (!auth.endpoints.includes(reader.endpoint)) throw new Error(`mintRequestReaderCreds: the request account of "${auth.space}" does not take requests for ${reader.endpoint}`);
  if (!Number.isSafeInteger(expiresInSeconds) || expiresInSeconds <= 0) throw new Error("mintRequestReaderCreds: expiresInSeconds must be a positive integer");
  const user = fromSeed(new TextEncoder().encode(identity.seed));
  const jwt = await encodeUser("request-reader", fromPublic(identity.id), fromPublic(auth.account.pub),
    { sub: { allow: requestReaderRows(auth.space, reader) }, pub: { deny: [">"] } },
    { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + expiresInSeconds });
  return new TextDecoder().decode(fmtCreds(jwt, user));
}

/** The publisher the broker states, or why the message states none that may be served. */
export type StatedPublisher = { principal: string } | { refused: string };

/** Read who published a message that came over the import from the data account `dataAccount`.
 *
 *  Only a client connection of that account that published the message itself counts. A message the server
 *  made has another kind or no header, one that came through an earlier import names it in `svc`, and each
 *  is refused. The principal is the one the space's signer put into the user's JWT: the `principal:` tag of a
 *  credential it minted, or the user name of one the sign-in service issued, which the broker shows without
 *  tags. Two that disagree are refused. */
export function statedPublisher(headers: MsgHdrs | undefined, dataAccount: string): StatedPublisher {
  const names = [...(headers?.keys() ?? [])].filter((name) => name.toLowerCase() === REQUEST_INFO_HEADER.toLowerCase());
  const values = names.length === 1 && names[0] === REQUEST_INFO_HEADER ? headers!.values(REQUEST_INFO_HEADER) : [];
  if (values.length !== 1) return { refused: "the broker states no publisher" };
  let info: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(values[0]!);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    info = parsed as Record<string, unknown>;
  } catch { return { refused: "the publisher does not parse" }; }
  if (info.kind !== "Client") return { refused: `a connection of kind ${typeof info.kind === "string" ? JSON.stringify(info.kind.slice(0, 20)) : "unknown"} published it` };
  if (info.svc !== undefined) return { refused: "it came through another import" };
  if (info.acc !== dataAccount) return { refused: "it comes from another account" };
  const tags = info.tags === undefined ? [] : info.tags;
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== "string")) return { refused: "the publisher's tags do not parse" };
  const tagged = (tags as string[]).filter((tag) => tag.startsWith(PRINCIPAL_TAG_PREFIX));
  const byTag = principalFromTags(tagged, { allowPlatform: true }), byName = principalFromName(typeof info.user === "string" ? info.user : undefined, { allowPlatform: true });
  if (tagged.length > 1 || (tagged.length === 1 && byTag === null) || (byTag !== null && byName !== null && byTag !== byName))
    return { refused: "the publisher's principal is not clear" };
  const principal = byTag ?? byName;
  return principal === null ? { refused: "the publisher is no principal of the space" } : { principal };
}

/** Why a broker of this version cannot state a request's publisher, or `undefined` when it can. Before 2.12.6
 *  a client could keep a `Nats-Request-Info` header of its own. */
export function requestAccountBrokerFault(version: string | undefined): string | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec((version ?? "").split("-")[0]!);
  const [major, minor, patch] = m ? m.slice(1).map(Number) as [number, number, number] : [0, 0, 0];
  const ok = major > 2 || (major === 2 && (minor > 12 || (minor === 12 && (patch > 6 || (patch === 6 && !version!.includes("-"))))));
  return ok ? undefined : `nats-server ${version || "of an unknown version"} cannot state who published a request; it needs 2.12.6 or later`;
}
