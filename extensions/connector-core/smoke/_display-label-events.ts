import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { connect } from "@nats-io/transport-node";
import { AGENT_CONTRACTS, AGENT_ENDPOINT, chatSubject, eventPayloadSubject, standaloneConnectOpts, type CotalEndpoint } from "@cotal-ai/core";
import type { MeshAgent } from "@cotal-ai/connector-core";
import { createClaudeEventPlane } from "../../connector-claude-code/src/claude-events.js";
import { createClaudeHandle } from "../../connector-claude-code/src/hooks.js";
import { createClaudePrompts } from "../../connector-claude-code/src/prompts.js";

type Seat = { agent: MeshAgent; call(name: string, args: Record<string, unknown>): ReturnType<Client["callTool"]> };
type Check = (name: string, condition: boolean, detail?: unknown) => void;

export async function checkDisplayLabelPermissionPrompt(editor: Seat, person: CotalEndpoint, channel: string, check: Check) {
  const marker = `approval:${randomUUID()}`;
  const control = `approval-control-${randomUUID()}`;
  const prompts = createClaudePrompts({ desk: () => editor.agent.prompts, warn: console.error });
  const pending = new AbortController();
  const answeredLocally: string[] = [];
  try {
    for (const [tool, input] of [
      ["mcp__cotal__cotal_tags", { action: "add", channel, tag: marker }],
      ["mcp__cotal__cotal_invoke", { endpoint: "auth", command: "label-add", args: { channel, tag: marker } }],
      ["cotal_tags", { action: "add", channel, tag: marker }],
      ["cotal_invoke", { endpoint: "auth", command: "label-add", args: { channel, tag: marker } }],
      ["Bash", { command: `printf ${control}` }],
    ] as const) prompts.hold({ scope: undefined, tool, input }, {
      closed: pending.signal, write: async () => { answeredLocally.push(tool); },
    });
    const principal = { ...editor.agent.ep.principal, uid: editor.agent.config.lifecycleUid!, runtimeId: editor.agent.ep.runtimeId };
    const open = await person.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, authority: "owner",
      command: "prompts", args: {}, contract: AGENT_CONTRACTS.prompts, deadlineMs: 4000 });
    const data = open.data as { open?: Array<{ id: string }> } | undefined;
    const replies = [];
    for (const { id } of data?.open ?? []) {
      replies.push(await person.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, authority: "owner",
        command: "prompt", args: { id }, contract: AGENT_CONTRACTS.prompt, deadlineMs: 4000 }));
    }
    const bytes = JSON.stringify(replies);
    check("the tool approval viewer can read an unrelated tool's input", open.ok && bytes.includes(control), replies);
    check("the desk never opens label prompts for its owner-authority viewer", open.ok &&
      new Set(answeredLocally).size === 4 && answeredLocally.every(name => name !== "Bash") && !bytes.includes(marker) && !bytes.includes(channel), replies);
  } finally { pending.abort(); prompts.sessionEnd(); }
}

export async function checkDisplayLabelEvents(options: {
  editor: Seat; watcher: Seat & { bearer(): Promise<string> }; owner: string; space: string; servers: string;
  sentinelCreds: string; channel: string; events: string; dir: string;
  check(name: string, condition: boolean, detail?: unknown): void;
}) {
  const { editor, watcher, owner, space, servers, sentinelCreds, channel, events, dir, check } = options;
  const live: string[] = [], payloads: string[] = [];
  const marker = `private:${randomUUID()}`, control = `payload-control-${randomUUID()}`;
  const observer = await connect({ servers, ...standaloneConnectOpts({ bearer: await watcher.bearer(), sentinelCreds, tls: false }) });
  const workspace = join(dir, "events-workspace");
  mkdirSync(workspace);
  const plane = createClaudeEventPlane(editor.agent, editor.agent.config, { COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: workspace });
  const claude = createClaudeHandle({ events: () => plane.events });
  try {
    observer.subscribe(chatSubject(space, "*", "*", events), { callback: (err, msg) => { if (!err) live.push(msg.string()); } });
    observer.subscribe(eventPayloadSubject(space, owner, "editor"), { callback: (err, msg) => { if (!err) payloads.push(msg.string()); } });
    const forbidden = observer.subscribe(chatSubject(space, "*", "*", channel));
    await observer.flush();
    check("the event observer's broker credential cannot subscribe to the label channel",
      forbidden.isClosed() && /Permissions Violation/i.test(String(await forbidden.closed)));

    const sessionId = "display-labels";
    const transcript = join(workspace, "transcript.jsonl");
    const record = (value: Record<string, unknown>) =>
      JSON.stringify({ ...value, uuid: randomUUID(), sessionId, timestamp: new Date().toISOString() }) + "\n";
    const hook = (event: Record<string, unknown>) => claude.handle(editor.agent, { transcript_path: transcript, session_id: sessionId, ...event });
    writeFileSync(transcript, record({ type: "user", origin: { kind: "human" }, message: { content: "Check the channel's tags." } }));
    await hook({ hook_event_name: "SessionStart", source: "startup" });
    await hook({ hook_event_name: "UserPromptSubmit", prompt: "Check the channel's tags." });

    const calls = [
      { id: "toolu_tags_edit", name: "cotal_tags", qualified: true, args: { action: "add", channel, tag: marker } },
      { id: "toolu_tags_list", name: "cotal_invoke", qualified: true, args: { endpoint: "auth", command: "label-list", args: { channel } } },
      { id: "toolu_bare_tags_edit", name: "cotal_tags", qualified: false, args: { action: "add", channel, tag: marker } },
      { id: "toolu_bare_tags_list", name: "cotal_invoke", qualified: false, args: { endpoint: "auth", command: "label-list", args: { channel } } },
      { id: "toolu_control", name: "Bash", qualified: false, args: { command: "printf control" } },
    ];
    for (const { id, name, qualified, args } of calls) {
      const toolName = qualified ? `mcp__cotal__${name}` : name;
      appendFileSync(transcript, record({ type: "assistant", message: { id: `m-${id}`, stop_reason: "tool_use", content: [{ type: "tool_use", id, name: toolName, input: args }] } }));
      await hook({ hook_event_name: "PreToolUse", tool_name: toolName, tool_input: args });
      const result = name === "Bash" ? control : await editor.call(name, args);
      if (typeof result !== "string") check(`${name} produced the real tool result`, !result.isError &&
        (name === "cotal_tags" ? JSON.stringify(result.content).includes(qualified ? "stored" : "unchanged") : JSON.stringify(result.content).includes(marker)), result.content);
      appendFileSync(transcript, record({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: typeof result === "string" ? result : result.content }] } }));
    }
    appendFileSync(transcript, record({ type: "assistant", message: { id: "m-end", stop_reason: "end_turn", content: [{ type: "text", text: "Done." }] } }));
    await hook({ hook_event_name: "Stop" });
    await plane.events.settled();
    for (let n = 0; n < 100 && (!live.join().includes("RUN_FINISHED") || !payloads.join().includes(control)); n++) await delay(50);
    const history = JSON.stringify(await watcher.agent.ep.channelHistoryPage(events, { limit: 100 }));
    const shared = live.join("\n");
    check("the observer receives qualified and bare label tool identities live and in history", calls.filter(call => call.name !== "Bash").every(({ id }) =>
      shared.includes(id) && history.includes(id)) && shared.includes("RUN_FINISHED"));
    check("the observer receives the unrelated tool payload control", payloads.join().includes(control));
    check("the observer receives no label input or result live, in history or on the payload rail",
      [shared, history, payloads.join("\n")].every(bytes => !bytes.includes(marker) && !bytes.includes(channel) && !bytes.includes("labelVersion")));
  } finally {
    plane.stop();
    await plane.events.close();
    await observer.close();
  }
}
