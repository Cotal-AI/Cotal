import { composeUserBundle } from "../src/service.js";
import { runAuthService } from "../src/service-host.js";
import type { ParsedArgs } from "@cotal-ai/core";
import type { AuthServiceRuntimeOptions } from "../src/service.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import { grantManagedActor, ledgerAclResolver, newActorToken } from "../src/ledger.js";
import { NO_AGENT_LINKS } from "../src/agent-link-reader.js";
import { calloutPermissions } from "../src/permissions.js";
import type { ValidatedUserToken } from "../src/token.js";
const bundleArgs = { space: "payload", server: "wss://broker.example", idp: { url: "https://idp.example", issuer: "issuer", audience: "audience" }, sentinelCreds: "fixture" };
assert.deepEqual(composeUserBundle({ ...bundleArgs, eventPayloadsWithheld: true }).policy, { eventPayloads: "withheld" });
assert.equal(composeUserBundle(bundleArgs).policy, undefined);
const dir = mkdtempSync(join(tmpdir(), "payload-policy-"));
for (const eventPayloadsWithheld of ["false", null, 0]) {
  let touched = false;
  const args = { get values(): ParsedArgs["values"] { touched = true; throw new Error("unexpected argument effect"); }, positionals: [], raw: [] } as ParsedArgs;
  await assert.rejects(() => runAuthService(args, undefined, { eventPayloadsWithheld } as unknown as AuthServiceRuntimeOptions), /eventPayloadsWithheld must be a boolean/);
  assert.equal(touched, false);
}
try {
  const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const lifecycleUid = mintLifecycleUid();
  grantManagedActor(dir, { owner, actor: "seat", scope: [], allowSubscribe: [], allowPublish: [], eventPayloads: false,
    custody: { kind: "foreground" }, tokenHash: newActorToken().tokenHash, lifecycleUid });
  const token: ValidatedUserToken = { owner, space: "payload", scope: [], act: { owner, actor: "seat", scope: [], lifecycleUid }, ver: 1, exp: Math.floor(Date.now() / 1000) + 60 };
  for (let n = 0; n < 2; n++) {
    const acl = await ledgerAclResolver(dir, NO_AGENT_LINKS)(token);
    assert.equal(acl.eventPayloads, false);
    const permissions = await calloutPermissions(ledgerAclResolver(dir, NO_AGENT_LINKS))(token, `payloadprobe${n}`, `payloadreader${n}`) as { pub: { allow: string[] } };
    assert.equal(permissions.pub.allow.includes(`cotal.payload.evp.${owner}.seat`), false);
  }
  console.log("PASS durable ledger withholding reaches fresh callout mints");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
