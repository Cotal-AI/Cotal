/** D10 broker-floor gate proofs: version parsing, floor comparison, and loud refusals. */
import { PermissionViolationError } from "@nats-io/transport-node";
import { brokerAckSubjects, meetsBrokerFloor, parseServerVersion, requireBrokerFloor } from "../src/broker-floor.js";
import { refusedAcknowledgement } from "../src/endpoint-dial.js";

let pass = 0;
const ok = (name: string, cond: boolean, extra?: unknown) => {
  if (!cond) throw new Error(`FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const throws = (name: string, fn: () => unknown, needle: string) => {
  try {
    fn();
  } catch (e) {
    ok(name, String((e as Error).message).includes(needle), (e as Error).message);
    return;
  }
  throw new Error(`FAIL: ${name} — expected a loud throw`);
};

ok("parses release", JSON.stringify(parseServerVersion("2.12.3")) === '{"major":2,"minor":12,"patch":3}');
ok("parses prerelease", parseServerVersion("2.12.0-beta.1")?.minor === 12);
ok("garbage is null", parseServerVersion("devel") === null);

ok("2.12.0 meets floor", meetsBrokerFloor("2.12.0"));
ok("2.14.1 meets floor", meetsBrokerFloor("2.14.1"));
ok("3.0.0 meets floor", meetsBrokerFloor("3.0.0"));
ok("2.11.9 below floor", !meetsBrokerFloor("2.11.9"));
ok("1.99.0 below floor", !meetsBrokerFloor("1.99.0"));
ok("unparseable below floor", !meetsBrokerFloor("nightly"));

for (const [version, want] of [
  ["2.12.0", "default"], ["2.15.9", "default"], ["2.16.0-RC.1", "setting"], ["2.16.0-dev", "setting"], ["2.16.4", "setting"],
  ["2.17.0", "unavailable"], ["3.0.0", "unavailable"], ["nightly", null],
] as const) ok(`acknowledgement subjects of ${version}: ${want}`, brokerAckSubjects(version) === want);

const LONG_ACK = "$JS.ACK._.ACCOUNT.CHAT_lab.reader.1.7.7.1.0";
const refusal = (subject: string, operation: "publish" | "subscription" = "publish") => new PermissionViolationError("refused", operation, subject);
ok("a refused long acknowledgement names the line for 2.16", refusedAcknowledgement(refusal(LONG_ACK), "2.16.0")?.includes("add `feature_flags { js_ack_fc_v2: false }`") === true);
ok("from 2.17 on it names the newest supported version", refusedAcknowledgement(refusal(LONG_ACK), "2.17.0")?.endsWith("Cotal supports nats-server up to 2.16") === true);
ok("any other refusal stays an ordinary one", [refusal("$JS.ACK.CHAT_lab.reader.1.7.7.1.0"), refusal(LONG_ACK, "subscription"), refusal("a.b.c.d.e.f.g.h.i.j.k"), new Error(LONG_ACK)]
  .every((error) => refusedAcknowledgement(error, "2.16.0") === undefined));

requireBrokerFloor({ info: { version: "2.12.0" } });
ok("gate passes at the floor", true);
throws("gate refuses below floor", () => requireBrokerFloor({ info: { version: "2.11.5" } }), "below the required floor");
throws("gate refuses missing version (no fallback)", () => requireBrokerFloor({}), "no server version");

console.log(`broker-floor.smoke: ${pass} checks passed`);
