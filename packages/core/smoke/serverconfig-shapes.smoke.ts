import { strict as nodeAssert } from "node:assert";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { createSpaceAuth, serverConfig, openServerConfig, SERVICE_AUTHORITY_MAX_BYTES, SERVICE_CALLER_PAYLOAD_FLOOR, SERVICE_CALLER_PAYLOAD_OVERHEAD } from "../src/index.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

// Every CALL-SITE SHAPE of the broker config renderers, exercised in a GATED suite.
//
// Why this exists, and what it does NOT claim. Making `transport` a required union rewrote 64 call
// sites in four distinct shapes. Three of those shapes appear in suites that `smoke:ci` runs, so a
// broken rewrite in them turns something red. THE FOURTH — `extraAccounts` supplied from a
// VARIABLE rather than an array literal — appears at exactly three sites, and ALL THREE ARE IN
// `:live` SUITES, which the gate does not run. So that shape's only coverage was below the door:
// a break in it would ship without any red appearing anywhere.
//
// This suite closes the SHAPE at a level the gate reaches. It is honest about the limit: rendering
// the shape here proves the shape is renderable and that the transport survives it, NOT that the
// three real call sites are correct. Those remain `:live`-only, a pre-existing condition of those
// suites rather than something this change introduced, and it is called out in the PR body.
//
// No brokers, no build — pure rendering, so this is safe to run outside a build-lock hold.
const auth = await createSpaceAuth("shapes");
const storeDir = "/tmp/shapes-js";
const extra = [{ pub: auth.sys.pub, jwt: auth.sys.jwt }];

/** The four shapes the rewrite touched, named as they appear in the tree. */
const shapes: Array<{ name: string; render: () => string }> = [
  {
    name: "1: { port: PORT, storeDir: join(dir, \"js\") }",
    render: () => serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4301, storeDir }),
  },
  {
    name: "2: { port, storeDir }",
    render: () => serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4302, storeDir }),
  },
  {
    name: "3: { ..., extraAccounts: [ literal ] }",
    render: () => serverConfig(auth, [auth], {
      transport: { kind: "plaintext" }, port: 4303, storeDir,
      extraAccounts: [{ pub: auth.sys.pub, jwt: auth.sys.jwt }],
    }),
  },
  {
    // THE BELOW-THE-DOOR ONE. Structurally identical to shape 3 at the type level, but this is the
    // form whose only real call sites live in ungated `:live` suites.
    name: "4: { ..., extraAccounts: prepared.extraAccounts }  <- :live-only in the tree",
    render: () => serverConfig(auth, [auth], {
      transport: { kind: "plaintext" }, port: 4304, storeDir, extraAccounts: extra,
    }),
  },
];

for (const brokerVersion of ["2.12.0", "2.14.0", "2.15.1", "2.16.0-RC.1", "2.16.2"]) {
  for (const text of [openServerConfig({ brokerVersion, transport: { kind: "plaintext" }, storeDir }), serverConfig(auth, [auth], { brokerVersion, transport: { kind: "plaintext" }, storeDir })]) {
    assert.equal(text.includes("default_max_consumers: -1"), brokerVersion.startsWith("2.15") || brokerVersion.startsWith("2.16"));
    assert.equal(/^feature_flags \{ js_ack_fc_v2: false \}$/m.test(text), brokerVersion.startsWith("2.16"), `${brokerVersion}: only a 2.16 broker is told to keep the acknowledgement subjects`);
  }
}
for (const brokerVersion of ["2.17.0", "3.0.0"]) {
  assert.throws(() => openServerConfig({ brokerVersion, transport: { kind: "plaintext" }, storeDir }), /2\.16 is the newest supported version/);
  assert.throws(() => serverConfig(auth, [auth], { brokerVersion, transport: { kind: "plaintext" }, storeDir }), /2\.16 is the newest supported version/);
}

for (const s of shapes) {
  const conf = s.render();
  assert.match(conf, /^port: 43\d\d$/m, `shape ${s.name}: no port rendered`);
  assert.match(conf, /jetstream \{ store_dir:/, `shape ${s.name}: no jetstream block`);
  assert.doesNotMatch(conf, /^tls \{/m, `shape ${s.name}: plaintext transport must render NO tls block`);
  // The one that would be silent: a rewrite that dropped `transport` at a site would still render
  // a valid-looking plaintext config. There is nothing to assert about its ABSENCE — which is
  // exactly why the union is required at the type level rather than checked here. This suite
  // guards the shapes; the compiler guards the omission.
}

// Native broker file logging and rotation render identically on open and authenticated brokers.
{
  const logFile = "/tmp/shapes-nats.log";
  for (const [name, unset, set] of [
    ["openServerConfig", openServerConfig({ transport: { kind: "plaintext" }, port: 4340, storeDir }), openServerConfig({ transport: { kind: "plaintext" }, port: 4340, storeDir, logFile, logfileSizeLimit: 2048, logfileMaxNum: 3 })],
    ["serverConfig", serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4341, storeDir }), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4341, storeDir, logFile, logfileSizeLimit: 2048, logfileMaxNum: 3 })],
  ] as const) {
    const block = `log_file: ${JSON.stringify(logFile)}\nlogfile_size_limit: 2048\nlogfile_max_num: 3\n`;
    assert.ok(set.includes(`\n${block}`), `${name}: native logging directives render`);
    assert.equal(set.replace(block, ""), unset, `${name}: logging changes only its directive block`);
  }
  assert.throws(() => openServerConfig({ transport: { kind: "plaintext" }, port: 4340, storeDir, logfileSizeLimit: 2048 }), /require logFile/);
  assert.throws(() => serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4341, storeDir, logFile: "/tmp/bad\nlog" }), /without control characters/);
}

// TLS renders on both renderers, and `allow_non_tls` NEVER appears in either. Mixed mode is the
// one configuration that would let a client decline the upgrade and be served in cleartext, so its
// absence is asserted rather than assumed — including on the plaintext path, where a stray emit
// would be just as wrong.
for (const [what, tlsConf, plainConf] of [
  [
    "serverConfig",
    serverConfig(auth, [auth], { transport: { kind: "tls-required", certFile: "/c.crt", keyFile: "/c.key" }, port: 4310, storeDir }),
    serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4311, storeDir }),
  ],
  [
    "openServerConfig",
    openServerConfig({ transport: { kind: "tls-required", certFile: "/c.crt", keyFile: "/c.key" }, port: 4312, storeDir }),
    openServerConfig({ transport: { kind: "plaintext" }, port: 4313, storeDir }),
  ],
] as const) {
  assert.match(tlsConf, /^tls \{$/m, `${what}: tls-required must render a tls block`);
  assert.match(tlsConf, /^\s+cert_file: "\/c\.crt"$/m, `${what}: cert_file missing`);
  assert.match(tlsConf, /^\s+key_file: "\/c\.key"$/m, `${what}: key_file missing`);
  assert.doesNotMatch(tlsConf, /allow_non_tls/, `${what}: allow_non_tls must NEVER be emitted - it is mixed mode, and a client that declines the upgrade is served in cleartext`);
  assert.doesNotMatch(tlsConf, /handshake_first/, `${what}: handshake_first must never be emitted - it breaks the plaintext INFO reachability probe`);
  assert.doesNotMatch(tlsConf, /verify/, `${what}: verify/verify_and_map must never be emitted - mTLS is a deliberate non-goal`);
  assert.doesNotMatch(plainConf, /^tls \{/m, `${what}: plaintext must render no tls block`);
  assert.doesNotMatch(plainConf, /allow_non_tls/, `${what}: allow_non_tls must not appear on the plaintext path either`);
}

// The open renderer must NOT carry auth material. It exists because a no-auth broker has no
// business holding the operator, system account or MEMORY resolver — if it grew them, the two
// renderers would have quietly converged and the reason for the split would be gone.
{
  const openConf = openServerConfig({ transport: { kind: "plaintext" }, port: 4320, storeDir });
  for (const forbidden of ["operator:", "system_account:", "resolver:", "resolver_preload:"]) {
    assert.equal(openConf.includes(forbidden), false, `openServerConfig must not emit ${forbidden} - a no-auth broker carries no trust material`);
  }
}

// The JetStream store cap (`maxFileStore`, #1888). Omitting brokerVersion retains the legacy
// configuration shape. Set must render `max_file_store` inside the same block on both renderers. An invalid cap
// is refused by the renderer rather than clamped or defaulted.
{
  const bare = `jetstream { store_dir: ${JSON.stringify(storeDir)} }`;
  const capped = `jetstream { store_dir: ${JSON.stringify(storeDir)}, max_file_store: 17179869184 }`;
  const openUnset = openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir });
  assert.equal(
    openUnset,
    `# Generated by \`cotal up\` - do not edit by hand.\nhost: 127.0.0.1\nport: 4330\nping_interval: "15s"\nping_max: 2\nmax_control_line: 65536\n${bare}\n`,
    "openServerConfig: unset maxFileStore renders byte-identical config",
  );
  assert.equal(
    openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir, maxFileStore: undefined }),
    openUnset,
    "openServerConfig: an explicit undefined maxFileStore renders byte-identical config",
  );
  const authUnset = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra });
  assert.ok(authUnset.includes('\nport: 4331\nping_interval: "15s"\nping_max: 2\nmax_control_line: 65536\n'), "serverConfig: the broker drops a silent connection after about a minute, as in open mode");
  assert.equal(authUnset.split("\n").filter((l) => l.startsWith("jetstream")).join("\n"), bare, "serverConfig: unset maxFileStore renders byte-identical config");
  for (const [what, unset, set] of [
    ["openServerConfig", openUnset, openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir, maxFileStore: 17179869184 })],
    ["serverConfig", authUnset, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra, maxFileStore: 17179869184 })],
  ] as const) {
    assert.ok(set.includes(`\n${capped}\n`), `${what}: a set maxFileStore renders max_file_store inside the jetstream block`);
    assert.equal(set.replace(capped, bare), unset, `${what}: a set maxFileStore changes only the jetstream line`);
  }
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    assert.throws(() => openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir, maxFileStore: bad }),
      /openServerConfig: maxFileStore must be a positive integer number of bytes/, `openServerConfig: maxFileStore ${bad} is refused naming the option`);
    assert.throws(() => serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, maxFileStore: bad }),
      /serverConfig: maxFileStore must be a positive integer number of bytes/, `serverConfig: maxFileStore ${bad} is refused naming the option`);
  }
}

// The auth callout timeout (`authTimeout`). Unset renders no `authorization` block, so every config
// that never asks for one stays byte-identical. Set renders `authorization { timeout: N }` after the
// control-line limit and changes nothing else. An invalid value is refused by the renderer.
{
  const unset = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra });
  assert.ok(!unset.includes("authorization"), "serverConfig: unset authTimeout renders no authorization block");
  assert.equal(serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra, authTimeout: undefined }), unset,
    "serverConfig: an explicit undefined authTimeout renders byte-identical config");
  const set = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra, authTimeout: 10 });
  assert.ok(set.includes("\nmax_control_line: 65536\nauthorization { timeout: 10 }\n"), "serverConfig: a set authTimeout renders the authorization block after the control-line limit");
  assert.equal(set.replace("authorization { timeout: 10 }\n", ""), unset, "serverConfig: a set authTimeout adds only that line");
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])
    assert.throws(() => serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, authTimeout: bad }),
      /serverConfig: authTimeout must be a positive whole number of seconds/, `serverConfig: authTimeout ${bad} is refused naming the option`);
}

// The broker's payload limit (`maxPayload`), which `cotal up --max-payload` renders and service
// endpoint caller grants need at or above SERVICE_CALLER_PAYLOAD_FLOOR. Unset must stay
// byte-identical, so a broker that never asks for a limit is not restarted into a different config.
{
  const unset = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra });
  assert.ok(!unset.includes("max_payload"), "serverConfig: unset maxPayload renders no max_payload line");
  assert.equal(serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra, maxPayload: undefined }), unset,
    "serverConfig: an explicit undefined maxPayload renders byte-identical config");
  const set = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, wsPort: 4332, extraAccounts: extra, maxPayload: SERVICE_CALLER_PAYLOAD_FLOOR });
  assert.ok(set.includes(`\nmax_control_line: 65536\nmax_payload: ${SERVICE_CALLER_PAYLOAD_FLOOR}\n`), "serverConfig: a set maxPayload renders max_payload after the control-line limit");
  assert.equal(set.replace(`max_payload: ${SERVICE_CALLER_PAYLOAD_FLOOR}\n`, ""), unset, "serverConfig: a set maxPayload adds only that line");
  const openUnset = openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir });
  assert.equal(openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir, maxPayload: undefined }), openUnset,
    "openServerConfig: an explicit undefined maxPayload renders byte-identical config");
  const openSet = openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir, maxPayload: 2097152 });
  assert.ok(openSet.includes("\nmax_control_line: 65536\nmax_payload: 2097152\n"), "openServerConfig: maxPayload renders after the control-line limit");
  assert.equal(openSet.replace("max_payload: 2097152\n", ""), openUnset, "openServerConfig: a set maxPayload adds only that line");
  // The floor is one number, in core, that both the renderer's caller and the auth host read.
  assert.equal(SERVICE_CALLER_PAYLOAD_FLOOR, SERVICE_AUTHORITY_MAX_BYTES + SERVICE_CALLER_PAYLOAD_OVERHEAD,
    "the caller payload floor is the authority envelope limit plus the write's header bound");
  assert.equal(SERVICE_CALLER_PAYLOAD_FLOOR, 2098176, "the caller payload floor is the 2098176 bytes every caller-grants surface names");
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
    assert.throws(() => serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: 4331, storeDir, maxPayload: bad }),
      /serverConfig: maxPayload must be a positive safe integer of bytes/, `serverConfig: maxPayload ${bad} is refused naming the option`);
    assert.throws(() => openServerConfig({ transport: { kind: "plaintext" }, port: 4330, storeDir, maxPayload: bad }),
      /openServerConfig: maxPayload must be a positive safe integer of bytes/, `openServerConfig: maxPayload ${bad} is refused naming the option`);
  }
}

console.log(`serverconfig-shapes smoke: OK - all 4 call-site shapes render (incl. the :live-only extraAccounts-from-variable form), tls renders on both renderers, allow_non_tls/handshake_first/verify never emitted, open renderer carries no auth material, maxFileStore unset is byte-identical and set renders max_file_store, invalid caps refused, authTimeout unset is byte-identical and set renders the authorization block, maxPayload unset is byte-identical and set renders max_payload at the caller floor`);
emitSentinel({ passed: cells(), failed: 0 });
