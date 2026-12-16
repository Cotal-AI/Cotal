/**
 * The seat's session binding (SPEC 13.22 `session-resume`), on its own: no broker, no harness.
 *
 * Cells: a runtime starts at epoch 0; a busy agent, the bound session and a second open swap are
 * refused and move nothing; an applied swap moves the binding up one epoch and tells each follower
 * once; a harness that kept its session settles `refused` with the epoch unchanged; a swap settled
 * twice is stale and moves nothing; a resume typed at the seat's terminal while a swap is open moves
 * the epoch, and the swap then settles `refused`; a derived copy takes only a higher epoch, so a late
 * or replayed binding never moves it back.
 *
 * Run: pnpm smoke:session-binding
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { DerivedBinding, SessionBinding, type SessionBindingState } from "../src/session-binding.js";

const { check, finish } = createSuite();
const same = (a: SessionBindingState, sessionId: string, epoch: number) => a.sessionId === sessionId && a.epoch === epoch;

{
  const b = new SessionBinding("s0");
  const seen: SessionBindingState[] = [];
  b.follow((x) => seen.push(x));
  check("a runtime starts at epoch 0 on its launch session", same(b.current, "s0", 0) && !b.swapping);
  const busy = b.begin("s1", "a turn is running");
  check("a busy agent is refused failed-precondition and nothing moves",
    !busy.ok && busy.code === "failed-precondition" && same(b.current, "s0", 0) && !b.swapping && seen.length === 0, busy);
  const bound = b.begin("s0", undefined);
  check("the bound session is refused failed-precondition", !bound.ok && bound.code === "failed-precondition" && !b.swapping, bound);
  const first = b.begin("s1", undefined);
  const second = b.begin("s2", undefined);
  check("one swap is open at a time: a second is refused unavailable", first.ok && b.swapping && !second.ok && second.code === "unavailable", second);
  if (!first.ok) throw new Error("unreachable");
  const applied = b.settle(first.swap, "s1");
  check("an applied swap moves the binding up one epoch and tells the follower once",
    applied.status === "applied" && same(b.current, "s1", 1) && !b.swapping && seen.length === 1 && same(seen[0]!, "s1", 1), applied);
  const again = b.settle(first.swap, "s1");
  check("a swap settled twice is stale: refused, and the epoch does not move",
    again.status === "refused" && again.code === "failed-precondition" && same(b.current, "s1", 1) && seen.length === 1, again);
}

{
  const b = new SessionBinding("s0");
  const open = b.begin("s1", undefined);
  if (!open.ok) throw new Error("unreachable");
  const kept = b.settle(open.swap, "s0");
  check("a harness that kept its session settles refused with the epoch unchanged",
    kept.status === "refused" && same(kept.binding, "s0", 0) && !b.swapping, kept);
}

{
  const b = new SessionBinding("s0");
  const open = b.begin("s1", undefined);
  if (!open.ok) throw new Error("unreachable");
  const typed = b.observe("s2");
  const late = b.settle(open.swap, "s2");
  check("a resume typed at the terminal during a swap moves the epoch; the swap then settles refused on what the harness holds",
    same(typed, "s2", 1) && late.status === "refused" && same(b.current, "s2", 1) && !b.swapping, late);
  check("observing the bound session again moves nothing", same(b.observe("s2"), "s2", 1));
  check("an empty session id is refused", (() => { try { b.begin("", undefined); return false; } catch { return true; } })());
}

{
  const pin = new DerivedBinding({ sessionId: "s0", epoch: 0 });
  check("a derived copy takes a higher epoch", pin.accept({ sessionId: "s1", epoch: 1 }) && same(pin.current!, "s1", 1));
  check("a derived copy refuses an equal or lower epoch: a late or replayed binding never moves it back",
    !pin.accept({ sessionId: "s0", epoch: 0 }) && !pin.accept({ sessionId: "s9", epoch: 1 }) && same(pin.current!, "s1", 1));
  check("a derived copy refuses an epoch that is not a non-negative integer",
    !pin.accept({ sessionId: "s2", epoch: 1.5 }) && !pin.accept({ sessionId: "s2", epoch: -1 }) && same(pin.current!, "s1", 1));
}

finish();
