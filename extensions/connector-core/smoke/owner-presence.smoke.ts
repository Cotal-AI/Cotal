/**
 * The owner of an agent's connection holds the agent's presence writes when its logic asks, so a
 * paused agent publishes nothing until the hold is lifted, and the logic lifts it only through the
 * port that is current. The hold is the owner's: a port the owner retired cannot lift it, and the port
 * issued after it can.
 *
 * The endpoint is an event emitter with a presence writer that counts the writes reaching it, the
 * way the heartbeat and every presence update reach it. No broker is needed.
 *
 * Run: pnpm smoke:owner-presence
 */
import { EventEmitter } from "node:events";
import type { CotalEndpoint } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AgentOwner } from "../src/agent-owner.js";
import type { LogicPort } from "../src/agent-port.js";

const { check, finish } = createSuite();

/** The members this suite needs; a port that lacks one fails the cell that uses it. */
type HoldPort = LogicPort & { presence: LogicPort["presence"] & { hold?: (held: boolean) => void; republish?: () => Promise<void> } };

function setup() {
  const writes = { n: 0 };
  const ep = Object.assign(new EventEmitter(), {
    presence: { publishPresence: async () => { writes.n++; } },
  });
  const owner = new AgentOwner(ep as unknown as CotalEndpoint, { log: () => {} });
  /** One write as the endpoint's heartbeat or a presence update makes it. */
  const beat = () => ep.presence.publishPresence();
  return { owner, port: owner.port() as HoldPort, writes, beat };
}

async function attempt(run: () => unknown): Promise<Error | undefined> {
  try {
    await run();
    return undefined;
  } catch (e) {
    return e as Error;
  }
}

try {
  console.log("[1] a held presence writes nothing");
  {
    const s = setup();
    await s.beat();
    const before = s.writes.n;
    const held = await attempt(() => s.port.presence.hold!(true));
    await s.beat();
    await s.beat();
    check("1a an unheld write reaches the endpoint's presence writer", before === 1, { before });
    check("1b while held, no heartbeat or update reaches it", held === undefined && s.writes.n === before, { held: String(held), writes: s.writes.n });
  }

  console.log("[2] lifting the hold resumes writes, and a republish writes once");
  {
    const s = setup();
    await attempt(() => s.port.presence.hold!(true));
    await s.beat();
    const lifted = await attempt(() => s.port.presence.hold!(false));
    await s.beat();
    const afterBeat = s.writes.n;
    const republished = await attempt(() => s.port.presence.republish!());
    check("2a after the hold is lifted a heartbeat writes again", lifted === undefined && afterBeat === 1, { lifted: String(lifted), writes: afterBeat });
    check("2b a republish writes once", republished === undefined && s.writes.n === 2, { republished: String(republished), writes: s.writes.n });
  }

  console.log("[3] a retired port cannot lift the hold; the port after it can");
  {
    const s = setup();
    await attempt(() => s.port.presence.hold!(true));
    const next = s.owner.port() as HoldPort;
    const late = await attempt(() => s.port.presence.hold!(false));
    await s.beat();
    check("3a lifting the hold from the retired port is refused", late !== undefined && /retired/.test(late.message), { late: String(late) });
    check("3b the hold stays: a heartbeat still writes nothing", s.writes.n === 0, { writes: s.writes.n });
    const current = await attempt(() => next.presence.hold!(false));
    await s.beat();
    check("3c the current port lifts the hold", current === undefined && s.writes.n === 1, { current: String(current), writes: s.writes.n });
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
