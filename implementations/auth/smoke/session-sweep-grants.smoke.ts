/**
 * What the §13.6 expiry sweep's credentials may and may not reach in the SESSIONS store.
 *
 * The sweep enumerates `session.>` with the leader-served `STREAM.MSG.GET` and holds NO consumer on
 * that stream, so this suite pins both halves per profile: the rows the walk and the row writes
 * need, and the absence of `CONSUMER.CREATE` in every spelling a consumer could be asked for. The
 * matcher is checked against known answers first, because a matcher that returns false for
 * everything would report every profile as clean.
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { epAuthBucket, recordsBucket, sessionsBucket, spaceQuiescenceReaderGrants } from "@cotal-ai/core";
import { authorityWriterGrants, calloutReplicaGrants, environmentManagerAdmissionWriterGrants, remoteManagerIssuerGrants } from "../src/authority-client.js";

const { check, finish, passed, failed } = createSuite();
const SPACE = "sweepgrants";
const CONN = "01hqzz9k3m4n5p6q7r8s9t0v";
const sessions = `KV_${sessionsBucket(SPACE)}`;
const sessionsKv = `$KV.${sessionsBucket(SPACE)}`;

/** NATS subject matching: `*` is one token, `>` is one or more remaining tokens. */
function covers(pattern: string, subject: string): boolean {
  const p = pattern.split("."), s = subject.split(".");
  for (let i = 0; i < p.length; i++) {
    if (p[i] === ">") return i < s.length;
    if (i >= s.length) return false;
    if (p[i] === "*") continue;
    if (p[i] !== s[i]) return false;
  }
  return p.length === s.length;
}
const reaches = (rows: string[], subject: string): boolean => rows.some(row => covers(row, subject));

check("the matcher answers a known match and a known miss",
  covers("a.>", "a.b.c") && covers("a.*.c", "a.b.c") && !covers("a.>", "a") && !covers("a.b", "a.b.c"));

const writer = authorityWriterGrants(SPACE, CONN).publish;
// A DERIVED host writer, built on the same shared base: it must not inherit the sweep.
const derived = environmentManagerAdmissionWriterGrants(SPACE, CONN).publish;
const replica = calloutReplicaGrants(SPACE, CONN).publish;
const census = spaceQuiescenceReaderGrants(SPACE, `_INBOX_${CONN}`).pub.allow;

// The sweep's WALK and its `session.>` writes run on the auth MINT WRITER: the walk's two reads,
// and one write family. Its serving-half revoke does not, and the cells at the end of this file
// say where it runs instead and why it cannot run here.
check("the mint writer reads the sessions stream and its position",
  reaches(writer, `$JS.API.STREAM.INFO.${sessions}`) && reaches(writer, `$JS.API.STREAM.MSG.GET.${sessions}`));
check("the mint writer writes a session row at either key shape",
  reaches(writer, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  reaches(writer, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0w.01hqzz9k3m4n5p6q7r8s9t0v`));
check("the mint writer reaches no other key family in the sessions store",
  !reaches(writer, `${sessionsKv}.gate.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  !reaches(writer, `${sessionsKv}.cred.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  !reaches(writer, `${sessionsKv}.stage.session.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  !reaches(writer, sessionsKv));
check("the mint writer reaches no OTHER store through the sessions rows",
  !reaches(writer, `$KV.${sessionsBucket("otherspace")}.session.01hqzz9k3m4n5p6q7r8s9t0v`));

// THE NEGATIVE THE SWEEP RESTS ON: no consumer on that stream, in any spelling.
for (const spelling of [
  `$JS.API.CONSUMER.CREATE.${sessions}`,
  `$JS.API.CONSUMER.CREATE.${sessions}.sweep`,
  `$JS.API.CONSUMER.CREATE.${sessions}.sweep.$KV.${sessionsBucket(SPACE)}.session.>`,
  `$JS.API.CONSUMER.DURABLE.CREATE.${sessions}.sweep`,
  `$JS.API.CONSUMER.MSG.NEXT.${sessions}.sweep`,
  `$JS.API.CONSUMER.LIST.${sessions}`,
  `$JS.API.CONSUMER.INFO.${sessions}.sweep`,
  `$JS.API.CONSUMER.DELETE.${sessions}.sweep`,
])
  check(`no profile asks for ${spelling.replace(sessions, "<sessions>")}`,
    !reaches(writer, spelling) && !reaches(replica, spelling) && !reaches(census, spelling) && !reaches(derived, spelling));

// A KV DELETE is a publish to the row's own subject with a `KV-Operation` header, so the write
// grant above necessarily admits one and NO subject set can exclude it. What excludes it is the
// type: the sweep and the ledger take a handle narrowed to `get`, `create` and `update`, so no
// delete or purge call compiles against the sessions store. This cell records that the grant is the
// same subject either way, so a later reader does not mistake the ACL for the control.
check("a delete marker rides the same subject as the update, so the grant cannot tell them apart",
  reaches(writer, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  writer.filter(row => row.startsWith(`${sessionsKv}.`)).length === 1);

// A stream the sweep must not touch at all, and the follower read it must not have.
check("no profile may create, update or delete the sessions stream",
  !reaches(writer, `$JS.API.STREAM.CREATE.${sessions}`) && !reaches(writer, `$JS.API.STREAM.UPDATE.${sessions}`) &&
  !reaches(writer, `$JS.API.STREAM.DELETE.${sessions}`) && !reaches(writer, `$JS.API.STREAM.PURGE.${sessions}`));
check("no profile reads the sessions store through a follower Direct Get",
  !reaches(writer, `$JS.API.DIRECT.GET.${sessions}`) && !reaches(replica, `$JS.API.DIRECT.GET.${sessions}`) &&
  !reaches(census, `$JS.API.DIRECT.GET.${sessions}`));

// The derived host writers do NOT inherit the sweep: only the mint writer revokes.
check("a derived host writer holds no sessions-store row at all",
  !reaches(derived, `$JS.API.STREAM.MSG.GET.${sessions}`) && !reaches(derived, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0v`));

// A callout replica READS these rows to answer a connect and must never write one: it holds no
// credential-ledger write, so a row it marked revoked would name a credential still live.
check("a callout replica reads a session row and writes none",
  reaches(replica, `$JS.API.STREAM.MSG.GET.${sessions}`) &&
  !reaches(replica, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  !reaches(replica, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0w.01hqzz9k3m4n5p6q7r8s9t0v`));

// The idle-work census reads the same store, and writes nothing anywhere.
check("the census reads the sessions stream and its position",
  reaches(census, `$JS.API.STREAM.INFO.${sessions}`) && reaches(census, `$JS.API.STREAM.MSG.GET.${sessions}`));
check("the census writes no key in any of the three stores",
  !reaches(census, `${sessionsKv}.session.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  !reaches(census, `$KV.${epAuthBucket(SPACE)}.cred.01hqzz9k3m4n5p6q7r8s9t0v`) &&
  !reaches(census, `$KV.${recordsBucket(SPACE)}.lifecycle.local.worker`));

// WHERE THE SERVING-HALF REVOKE RUNS (AGTEC-9302 §3.3). The sweep's reads and its `session.>`
// writes stay on the mint writer, but a serving half's revoke is a publish on the credential key's
// own subject, and the mint writer reaches no `epcred.` key at all. It therefore rides the ISSUER,
// which already holds that family for the manager issuance gate, so the build moves one write
// between two existing connections and adds no grant.
const issuer = remoteManagerIssuerGrants(SPACE, CONN).publish;
const epcred = (endpoint: string, tail: string) => `$KV.${epAuthBucket(SPACE)}.epcred.${endpoint}.${tail}`;
const IID = "01hqzz9k3m4n5p6q7r8s9t0w", SID = "01hqzz9k3m4n5p6q7r8s9t0v";
const DIGEST = `sha256-${"0".repeat(64)}`;
check("the mint writer reaches NO epcred key, so the serving-half revoke cannot run on it",
  !reaches(writer, epcred("manager", `${IID}.${SID}.s`)) && !reaches(writer, epcred("manager", `${IID}.${DIGEST}`)));
check("the issuer reaches the serving half at BOTH id shapes under the manager endpoint",
  reaches(issuer, epcred("manager", `${IID}.${SID}.s`)) && reaches(issuer, epcred("manager", `${IID}.${DIGEST}`)));
check("…and reaches no OTHER endpoint's issuance family, so a row naming one cannot be revoked here",
  !reaches(issuer, epcred("term", `${IID}.${SID}.s`)) && !reaches(issuer, epcred("org.example.sweep", `${IID}.${SID}.s`)));

if (passed() + failed() !== 23) check(`cell count: ran ${passed() + failed()}, expected 23`, false);
finish();
process.exit(process.exitCode ?? 0);
