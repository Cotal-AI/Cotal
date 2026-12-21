/**
 * LIVE counterpart to the console cursor smoke (`console-cursor.smoke.tsx`, broker-free, runs in
 * the package's own `test` script). This is the one scenario that needs a real mesh: `SpacePicker`
 * gets its rows through the real `listSpaces` API, not a replaced module or hook.
 *
 * Run: pnpm smoke:console-cursor:live
 */
import assertBase from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import React, { act, StrictMode } from "react";
import { render } from "ink";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { chatSubject, chatWildcard, openChannelRegistry, presenceBucket, writeChannelConfig, writeChannelDefaults, type Presence } from "@cotal-ai/core";
import { awaitBrokerReady, countedAssert, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { SpacePicker } from "../dist/console/ui/SpacePicker.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert as typeof assertBase;
const cells = counted.cells;
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 40));
async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 4000;
  while (!check() && Date.now() < deadline) await pause();
  assert.ok(check(), label);
}
async function terminal(element: React.ReactElement) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  let frame = "";
  const stdout = new Writable({ write(bytes, _encoding, done) {
    const text = String(bytes).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "");
    if (text.trim()) frame = text;
    done();
  } }) as unknown as NodeJS.WriteStream;
  stdout.columns = 120; stdout.rows = 36; stdout.isTTY = true;
  let app!: ReturnType<typeof render>;
  await act(async () => {
    app = render(<StrictMode>{element}</StrictMode>,
      { stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false });
  });
  return {
    key: async (value: string) => { await act(async () => { stdin.write(value); }); await pause(); },
    screen: (marker: string | RegExp) => until(
      () => typeof marker === "string" ? frame.includes(marker) : marker.test(frame), `Expected ${marker}; saw: ${frame}`),
    rerender: async (next: React.ReactElement) => {
      frame = "";
      await act(async () => { app.rerender(<StrictMode>{next}</StrictMode>); });
    },
    close: async () => {
      await act(async () => { app.unmount(); });
      app.cleanup(); stdin.destroy(); stdout.destroy();
    },
  };
}

const peers: Presence[] = ["alice", "bob", "carol"].map((name) => ({
  card: { id: `local.${name}`, name, kind: "agent" }, status: "waiting", ts: Date.now(),
}));

// SpacePicker gets its rows through the real listSpaces API, not a replaced module or hook.
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const store = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}cursor-live-`));
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], { stdio: "ignore" });
const release = teardownOnSignal(broker, store);
let nc: NatsConnection | undefined;
try {
  await awaitBrokerReady(async () => {
    try { const probe = await connect({ servers, reconnect: false }); await probe.close(); return true; }
    catch { return false; }
  }, { servers, attempts: 50, delayMs: 100 });
  nc = await connect({ servers, reconnect: false });
  const jsm = await jetstreamManager(nc);
  let selected: string | undefined;
  const term = await terminal(<SpacePicker server={servers} onSelect={(space) => { selected = space; }} />);
  try {
    await term.screen(/no spaces found on this server\. For a local mesh, run `(?:pnpm )?cotal up` and connect to the address it reports\. *(?:│)?$/m);
    await term.key("j"); await term.key("\x1b[B");
    for (const space of ["alpha", "beta", "gamma"]) {
      await jsm.streams.add({ name: `CHAT_${space}`, subjects: [chatWildcard(space)] });
    }
    const presence = await new Kvm(nc).create(presenceBucket("alpha"));
    await presence.put("local.manager", JSON.stringify({
      card: { id: "local.manager", name: "manager", kind: "endpoint" }, status: "idle", ts: Date.now(),
    } satisfies Presence));
    await term.key("r"); await term.screen("▸ alpha   0 agents · 0 ch · 0 msgs");
    await act(async () => { await pause(); });
    await term.key("\r"); assert.equal(selected, "alpha", "Picker refills with its first space selected");
    await term.key("j"); await term.key("\r"); assert.equal(selected, "beta");
    await term.key("\x1b[A"); await term.key("\r"); assert.equal(selected, "alpha");
    console.log("PASS space picker native listSpaces refresh after empty-list navigation");

    await presence.put(peers[0].card.id, JSON.stringify(peers[0]));
    await term.key("r"); await term.screen("▸ alpha   1 agents · 0 ch · 0 msgs");
    console.log("PASS space picker counts agents and excludes endpoints");

    const registry = await openChannelRegistry(nc, "alpha", { create: true });
    await writeChannelDefaults(registry, { replay: false });
    for (const channel of ["all", "empty", "quiet", "removed", "events.local.alice"])
      await writeChannelConfig(registry, channel, { description: channel });
    await registry.delete("removed");
    await registry.put("invalid", "null");
    const js = jetstream(nc);
    for (const channel of ["all", "traffic-only", "events.local.alice"])
      await js.publish(chatSubject("alpha", "local", "alice", channel), new Uint8Array());
    await term.key("r"); await term.screen("▸ alpha   1 agents · 4 ch · 3 msgs");
    await js.publish(chatSubject("alpha", "local", "alice", "empty"), new Uint8Array());
    await term.key("r"); await term.screen("▸ alpha   1 agents · 4 ch · 4 msgs");
    console.log("PASS space picker counts configured and retained channels once, excluding event channels");
  } finally { await term.close(); }
} finally {
  await nc?.close();
  await killAndAwaitExit(broker);
  release();
  assert.ok(broker.exitCode !== null || broker.signalCode !== null, "Owned broker has exited");
  console.log(`Retained cursor broker evidence: ${store}`);
}
console.log("CONSOLE CURSOR LIVE SMOKE OK");
emitSentinel({ passed: cells(), failed: 0 });
