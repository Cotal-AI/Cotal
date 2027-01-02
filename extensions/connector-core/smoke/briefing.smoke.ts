/**
 * Smoke for the shared briefing. Each harness renders guidance from its tool catalog.
 * Run: `pnpm smoke:briefing`.
 */
import assert from "node:assert/strict";
import { emitSentinel } from "@cotal-ai/smoke-kit";
// RELATIVE, not the package specifier, so the bytes mutated are the bytes graded (see orientation.smoke.ts).
import {
  ATTENTION_GUIDANCE,
  BRIEFING_HARNESSES,
  briefing,
  CLAUDE_INSTRUCTIONS_LIMIT,
  claudeLaunchInstructions,
  claudeServerInstructions,
  CHANNEL_GUIDANCE,
  cotalToolSpecs,
  feedbackLine,
  GATEWAY_TOOLS,
  MESH_FIRST_STEER,
  ORIENTATION_BOOTSTRAP,
  REPLY_ETIQUETTE,
  REPLY_GUIDANCE,
  TOOL_STEER,
  WORKFLOW_STEER,
  NATIVE_GATEWAY_TOOLS,
  type AgentConfig,
  type BriefingHarness,
} from "../src/index.js";

let passed = 0;
let failed = 0;
function cell(name: string, run: () => void): void {
  try {
    run();
    passed++;
    console.log(`✓ ${name}`);
  } catch (e) {
    failed++;
    console.log(`✗ ${name}\n  ${(e as Error).message}`);
  }
}

const cfg: AgentConfig = {
  name: "alice", role: "reviewer", space: "demo", servers: "nats://127.0.0.1:4222", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};
const native = BRIEFING_HARNESSES.filter((h) => h !== "gateway");
const all = BRIEFING_HARNESSES.map((h) => [h, briefing(cfg, h, h === "gateway" ? GATEWAY_TOOLS : undefined)] as const);

cell("every harness opens with the identity line", () => {
  for (const [h, text] of all)
    assert.ok(text.startsWith('You are connected to the Cotal mesh as "alice" (role: reviewer) in space "demo".'), `${h}: ${text.slice(0, 90)}`);
});

cell("the identity line omits the role when there is none", () => {
  const text = briefing({ ...cfg, name: "bob", role: undefined }, "codex");
  assert.ok(text.startsWith('You are connected to the Cotal mesh as "bob" in space "demo".'), text.slice(0, 90));
  assert.ok(!text.includes("(role:"));
});

cell("every harness carries the shared paragraphs", () => {
  for (const [h, text] of all)
    for (const p of [ORIENTATION_BOOTSTRAP, TOOL_STEER, CHANNEL_GUIDANCE, REPLY_GUIDANCE, ATTENTION_GUIDANCE])
      assert.ok(text.includes(p), `${h} lacks: ${p.slice(0, 50)}`);
});

cell("each connector's briefing names only tools its connection can call", () => {
  const subsets = [GATEWAY_TOOLS, NATIVE_GATEWAY_TOOLS, new Set(["cotal_orientation"])];
  const auth = { ...cfg, creds: "CREDS" };
  for (const config of [cfg, auth, { ...auth, capabilities: ["spawn"] }, { ...auth, capabilities: ["run"] }, { ...auth, capabilities: ["spawn", "run"] }]) {
    for (const [harness, offered] of [
      ...native.map((h) => [h, undefined] as const),
      ...subsets.map((tools) => ["gateway", tools] as const),
    ]) {
      const served = new Set(cotalToolSpecs(config, harness, undefined, offered).map((spec) => spec.name));
      const text = briefing(config, harness, offered);
      const names = new Set(text.match(/\bcotal_[a-z][a-z_]*\b/g));
      assert.deepEqual([...names].filter((name) => !served.has(name)), [], harness);
      for (const name of ["cotal_feedback", "cotal_run", "cotal_spawn"]) {
        assert.equal(names.has(name), served.has(name), `${harness}: ${name}`);
      }
    }
  }
});

cell("every harness tells agents to use their tools and not the cotal command line", () => {
  for (const [h, text] of all) {
    assert.ok(text.includes(TOOL_STEER), `${h}: missing TOOL_STEER`);
    assert.ok(text.includes("Use your cotal_* tools for work on the mesh."), `${h}: missing tool guidance`);
    assert.ok(text.includes("Don't run the `cotal` command line unless the user says you may."), `${h}: missing CLI guidance`);
    assert.ok(text.includes("If no tool gives you what you need, tell the user what's missing."), `${h}: missing tell-user guidance`);
  }
});

cell("the workflow steer points agents at cotal_run and not cotal run start", () => {
  assert.ok(WORKFLOW_STEER.includes("driven with `cotal_run`"), WORKFLOW_STEER);
  assert.ok(!WORKFLOW_STEER.includes("cotal run start"), WORKFLOW_STEER);
  for (const [h, text] of all) {
    assert.ok(text.includes(h === "gateway" ? "Durable workflow runs are not available through this connection." : WORKFLOW_STEER), h);
    assert.ok(!text.includes("cotal run start"), `${h}: still contains cotal run start`);
  }
});

// Claude Code loads a tool's description only after picking the tool by name, so this is what an agent
// reads before it chooses between a post and a DM. The rule a person chose stands before the default.
cell("the channel guidance puts a chosen way of working first and sends shared work to the channel otherwise", () => {
  const order = [
    "If your task, your persona, your Operating Model or the person you work for says who reports what, and where, follow that.",
    "Otherwise: subscribe to the channel where what you need is published",
    "When you are asked to tell a peer about shared work, such as a status or a result, post it on the channel you share and mention that peer there.",
    "Use cotal_dm only for something one peer alone needs",
  ].map((sentence) => CHANNEL_GUIDANCE.indexOf(sentence));
  assert.ok(order.every((at, n) => at >= 0 && (n === 0 || at > order[n - 1]!)), `${order} in ${CHANNEL_GUIDANCE}`);
});

// The manager refuses once for a connector that cannot take it, so the briefing keeps no harness list.
cell("the briefing says a live post misses an agent that is away, and offers once without a harness list", () => {
  assert.ok(CHANNEL_GUIDANCE.includes("on a live channel, one that is disconnected or busy then misses it, unless the post mentions it by a name only it has and it may read the channel."), CHANNEL_GUIDANCE);
  assert.ok(MESH_FIRST_STEER.includes("A helper started by cotal_spawn with once: true is stopped when its one task ends."), MESH_FIRST_STEER);
  for (const [h, text] of all) assert.ok(!text.includes("Claude Code, jcode, OpenCode or pi"), `${h}: still names the once harnesses`);
});

cell("every harness states channel retention defaults and operator control", () => {
  for (const [h, text] of all) {
    assert.ok(text.includes("no age limit and 1000 posts per sender per channel"), `${h}: missing retention defaults`);
    assert.ok(text.includes("an operator can change those limits with cotal history limit"), `${h}: missing operator control`);
    assert.ok(text.includes("older posts may no longer be available"), `${h}: missing history limitation`);
  }
});

// How a team works differs. Apart from the default above, the briefing states what a tool does.
cell("no harness is told to prefer peers, leave channels or stay silent", () => {
  const advice = [/Keep multi-agent work/i, /Prefer it to your harness/i, /Leave a channel with/i, /silent acknowledgement/i, /lateral peers/i];
  for (const [h, text] of all) for (const re of advice) assert.doesNotMatch(text, re, h);
  for (const [h, text] of all)
    assert.ok(text.includes("A post wakes an idle agent unless it set dnd or focus or made the channel quiet. A mention wakes the agent even in dnd"), h);
});

cell("every harness says what a reply costs", () => {
  for (const [h, text] of all)
    for (const fact of ["Every message can wake its receiver.", "a message that needs no answer can stay unanswered", "can keep waking each other"])
      assert.ok(text.includes(fact), `${h}: ${fact}`);
});

cell("the feedback paragraph follows the key: keyless names the public intake, keyed does not", () => {
  const keyless = feedbackLine({}).trim();
  for (const [h, text] of all) assert.ok(text.includes(h === "gateway" ? "Feedback is not available through this connection." : keyless), h);
  const keyed = briefing({ ...cfg, feedbackKey: "k" }, "codex");
  assert.ok(keyed.includes(feedbackLine({ feedbackKey: "k" }).trim()) && !keyed.includes("public cotal.ai intake"), keyed);
});

cell("each launched harness says how a peer message arrives, in its own shape", () => {
  const arrival: Record<Exclude<BriefingHarness, "gateway">, RegExp> = {
    "claude-code": /<channel source="cotal"[^\n]*📨/,
    codex: /blocks marked 📨/,
    jcode: /blocks marked 📨/,
    opencode: /blocks marked 📨/,
    hermes: /blocks marked 📨/,
    pi: /user messages tagged 📨/,
  };
  for (const [h, re] of Object.entries(arrival)) assert.match(briefing(cfg, h as BriefingHarness), re, h);
});

cell("Claude Code's server instructions stay below what it keeps, for the longest names", () => {
  const long = "n".repeat(128);
  for (const config of [cfg, { ...cfg, displayName: long, role: long, space: long }, { ...cfg, displayName: long, role: long, space: long, guidance: "rule ".repeat(800) }]) {
    const text = claudeServerInstructions(config);
    assert.ok(text.length <= CLAUDE_INSTRUCTIONS_LIMIT, `${text.length} characters, ${CLAUDE_INSTRUCTIONS_LIMIT} are kept`);
    assert.ok(text.endsWith(REPLY_ETIQUETTE), text.slice(-80));
  }
});

cell("Claude Code's server instructions stay below what it keeps when a role or a space has no such limit", () => {
  const paragraphs = claudeServerInstructions(cfg).split("\n\n").slice(1);
  for (const [role, space] of [["r".repeat(200), "s".repeat(200)], ["r".repeat(650), "main"], ["reviewer", "s".repeat(5_000)]] as const) {
    const text = claudeServerInstructions({ ...cfg, displayName: "n".repeat(128), role, space });
    assert.ok(text.length <= CLAUDE_INSTRUCTIONS_LIMIT, `${text.length} characters, ${CLAUDE_INSTRUCTIONS_LIMIT} are kept`);
    assert.deepEqual(text.split("\n\n").slice(1), paragraphs, "every rule is still there");
    assert.ok(!text.includes("rrr") && !text.includes("sss"), "no address is cut in half");
    assert.match(text, /^You are connected to the Cotal mesh\. cotal_orientation shows your name, your role and your space\.\n/);
  }
});

cell("Claude Code's server instructions say how to answer before the channel rules", () => {
  const text = claudeServerInstructions(cfg), reply = text.indexOf(REPLY_GUIDANCE), channels = text.indexOf(CHANNEL_GUIDANCE);
  assert.ok(reply > 0 && channels > reply, `${reply} ${channels}`);
});

cell("Claude Code's two parts hold the whole briefing once, and the owner's rules only in the launch's part", () => {
  const rules = "Ask Ada before you publish.";
  const granted = [undefined, ["spawn"], ["run"], ["spawn", "run"]].map((capabilities) => ({ ...cfg, creds: "CREDS", capabilities, guidance: rules }));
  for (const config of [{ ...cfg, guidance: rules }, ...granted]) {
    const server = claudeServerInstructions(config), launch = claudeLaunchInstructions(config);
    assert.deepEqual([...server.split("\n\n"), ...launch.split("\n\n")].sort(), briefing(config, "claude-code").split("\n\n").sort());
    assert.ok(launch.endsWith(`\n\n${rules}`) && !server.includes(rules), launch.slice(-60));
  }
  assert.ok(!claudeLaunchInstructions(cfg).includes("undefined"));
});

cell("the gateway briefing leaves the arrival sentence out", () => {
  const text = briefing(cfg, "gateway", GATEWAY_TOOLS);
  assert.ok(!text.includes("📨") && !text.includes("<channel"), text);
  assert.ok(text.includes(`Other agents here can message you. ${REPLY_GUIDANCE}`), text);
});

cell("the paragraphs split cleanly on blank lines, so a harness that takes a list gets whole paragraphs", () => {
  for (const [h, text] of all) {
    const parts = text.split("\n\n");
    assert.equal(parts.length, 10, h);
    assert.ok(parts.every((p) => p.length > 0 && p.trim() === p), h);
  }
});

const DELEGATION = [
  "Others can see, steer and pick up the work of a Cotal peer, but not the work of a private subagent that your harness runs inside your own turn.",
  "When you start a peer with cotal_spawn, persona.description is what others read about it: one or two lines about what the agent owns, what to send it and who supervises it if applicable.",
  "A workflow started with cotal_run keeps its handoffs, waits and approval steps, and resumes where it stopped.",
] as const;
const delegationAuth = { ...cfg, creds: "CREDS" };

cell("the briefing carries the delegation paragraph, and a session lacking spawn or run reads only the sentences that name tools it holds", () => {
  const cases: [string, AgentConfig, readonly number[]][] = [
    ["spawn and run held", { ...delegationAuth, capabilities: ["spawn", "run"] }, [0, 1, 2]],
    ["open mesh", cfg, [0, 1, 2]],
    ["spawn only", { ...delegationAuth, capabilities: ["spawn"] }, [0, 1]],
    ["run only", { ...delegationAuth, capabilities: ["run"] }, [0, 2]],
    ["neither held", { ...delegationAuth, capabilities: [] }, [0]],
  ];
  for (const [label, config, kept] of cases) {
    for (const harness of native) {
      const text = briefing(config, harness);
      assert.ok(text.includes(kept.map((i) => DELEGATION[i]).join(" ")), `${label} / ${harness}: the surviving sentences are not in the briefing in order`);
      for (const i of [0, 1, 2].filter((n) => !kept.includes(n)))
        assert.ok(!text.includes(DELEGATION[i]), `${label} / ${harness}: sentence ${i + 1} should be dropped`);
    }
  }
});

cell("no briefing still calls shared work a self-contained job", () => {
  for (const [h, text] of all) assert.ok(!text.includes("self-contained job"), `${h}: still says self-contained job`);
  for (const config of [cfg, { ...delegationAuth, capabilities: [] }])
    assert.ok(!briefing(config, "codex").includes("self-contained job"));
});

cell("the cotal_spawn description carries the delegation paragraph and no longer calls shared work a self-contained job", () => {
  const spawn = cotalToolSpecs(cfg, "codex").find((spec) => spec.name === "cotal_spawn");
  assert.ok(spawn, "cotal_spawn is served on an open mesh");
  assert.ok(spawn.description.includes(DELEGATION.join(" ")), spawn.description.slice(0, 400));
  assert.ok(!spawn.description.includes("self-contained job"), "still says self-contained job");
  assert.ok(!spawn.description.includes("Prefer cotal_spawn."), "still carries the old preference sentence");
});

console.log(`\nBRIEFING SMOKE ${failed === 0 ? "OK ✅" : "FAILED ❌"} — ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
