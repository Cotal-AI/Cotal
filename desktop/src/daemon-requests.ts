import { invoke, type Channel } from "@tauri-apps/api/core";

type Operation = { op: string; refresh?: boolean; ownership?: boolean };
export type DeferredRead = { supersede?: () => boolean; superseded?: boolean };
export type RequestOrigin = boolean | DeferredRead;
type Queued = { start: () => Promise<unknown> };

export function daemonRequests(platform: () => string) {
  const active = new Set<Promise<unknown>>();
  let deferred: Queued[] | undefined;
  const replay: Queued[] = [];
  let replaying = false;

  function send<T>(request: Operation, onEvent: Channel<T>, origin: RequestOrigin = false): Promise<T> {
    const start = () => invoke<T>("daemon_request", { request, onEvent });
    // Match the native Windows list of reads that can be cancelled at handoff.
    if (platform() !== "win32" || request.op === "status-watch" ||
        request.op === "about" && request.ownership === true || request.op === "agent-apps" && request.refresh !== true) return start();
    function startCounted(): Promise<T> {
      const pending = start();
      active.add(pending);
      const settled = () => { active.delete(pending); };
      void pending.then(settled, settled);
      return pending;
    }
    const queue = deferred ?? (replaying ? replay : undefined);
    if (origin && queue) return new Promise((resolve, reject) => {
      const item = { start: () => startCounted().then(resolve, reject) };
      queue.push(item);
      if (typeof origin === "object") origin.supersede = () => {
        const pending = deferred ?? replay;
        const index = pending.indexOf(item);
        if (index < 0) return false;
        pending.splice(index, 1);
        origin.superseded = true;
        reject(new Error("Background request superseded"));
        return true;
      };
    });
    return startCounted();
  }

  function holdBackground() {
    if (deferred) throw new Error("An update request wait is already active");
    const outstanding = [...active];
    const queue = replay.splice(0);
    deferred = queue;
    return {
      settled: outstanding.length ? settleWithinWait(outstanding) : undefined,
      release() {
        if (deferred !== queue) return;
        replay.push(...queue);
        deferred = undefined;
        void replayBackground();
      },
    };
  }

  async function replayBackground(): Promise<void> {
    if (replaying) return;
    replaying = true;
    try {
      while (!deferred && replay.length) {
        // Native has four slots; do not make a burst of queued reads compete for them.
        if (active.size) await Promise.allSettled([...active]);
        if (!deferred && !active.size) await replay.shift()?.start();
      }
    } finally { replaying = false; }
  }

  return { send, holdBackground };
}

async function settleWithinWait(outstanding: Promise<unknown>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([Promise.allSettled(outstanding), new Promise<void>(resolve => { timer = setTimeout(resolve, 30_000); })]);
  } finally { clearTimeout(timer); }
}
