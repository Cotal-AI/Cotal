import { SpawnRefused, type AgentHandle, type AttachSession, type Runtime, type RuntimeReference } from "@cotal-ai/core";
import { ExecutorError } from "./executor-channel.js";
import { createRuntime, isCustodialRuntime, materializeSeatRuntime, type ExecutionRuntime, type RuntimeReapEvidence } from "./runtime/index.js";
import { observeSeat } from "./runtime/seat-observation.js";

const runtimeFlags = ["streamsTerminal", "supportsRelease", "supportsWorkClosure", "reportsStartupOutcome", "sleepPolicy"] as const;
type RuntimeFacts = Pick<Runtime, "kind" | typeof runtimeFlags[number]> & { methods: string[] };

function observe(handle: AgentHandle) {
  return { ...observeSeat(handle), exit: handle.exitInfo?.(), startup: handle.startupOutcome?.() };
}

function runtimeFacts(runtime: Runtime): RuntimeFacts {
  return {
    kind: runtime.kind, streamsTerminal: runtime.streamsTerminal,
    supportsRelease: runtime.supportsRelease, supportsWorkClosure: runtime.supportsWorkClosure,
    reportsStartupOutcome: runtime.reportsStartupOutcome, sleepPolicy: runtime.sleepPolicy,
    methods: ["adopt", "reap", "reapWork", "reserve", "spawnDelegated"].filter(method => typeof Reflect.get(runtime, method) === "function"),
  };
}

type HandleFacts = Pick<AgentHandle, "name" | "kind" | "reference" | "headless"> & {
  id: number;
  state: ReturnType<typeof observe>;
  methods: string[];
  terminal: { cols: number; rows: number } | { error: string };
};

type HandleEvent = { id: number; state?: HandleFacts["state"]; data?: Buffer; geometry?: { cols: number; rows: number } };
type Call = (method: string, ...args: unknown[]) => Promise<unknown>;

export function executorRuntimes(space: string, version: string, runtime: Runtime, publish: (event: HandleEvent) => void) {
  const runtimes = new Map([[runtime.kind, runtime]]);
  const seats = new Map<number, { handle: AgentHandle; terminal?: AttachSession; unsubscribe?: () => void; exit?: () => void; last?: string; endedAt?: number }>();
  let next = 0;
  const timer = setInterval(() => {
    for (const [id, row] of seats) {
      try {
        const state = observe(row.handle);
        const current = JSON.stringify(state);
        if (row.last !== current) { row.last = current; publish({ id, state }); }
        if (state.status !== "exited" || (row.handle.waitForWorkExit && row.endedAt === undefined)) continue;
        row.endedAt ??= Date.now();
        if (Date.now() - row.endedAt >= 120_000) { row.unsubscribe?.(); row.exit?.(); seats.delete(id); }
      } catch { /* An unreadable handle remains held. */ }
    }
  }, 250).unref();
  const add = (handle: AgentHandle): HandleFacts => {
    const id = ++next;
    let terminal: AttachSession | undefined;
    let attachError: string | undefined;
    try { terminal = handle.attach(); }
    catch (error) { attachError = error instanceof Error ? error.message : String(error); }
    const exit = terminal?.onExit(() => publish({ id, state: observe(handle) }));
    seats.set(id, { handle, terminal, exit });
    return {
      id, name: handle.name, kind: handle.kind, reference: handle.reference, headless: handle.headless,
      methods: ["waitForExit", "waitForWorkExit", "write", "release", "exitInfo", "startupOutcome"].filter(method => typeof Reflect.get(handle, method) === "function"),
      state: observe(handle), terminal: terminal ? { cols: terminal.cols, rows: terminal.rows } : { error: attachError! },
    };
  };
  async function load(kind: string) {
    if (kind !== "pty") await materializeSeatRuntime(kind, version);
    const backend = runtimes.get(kind) ?? createRuntime(kind, `cotal-${space}`);
    runtimes.set(kind, backend);
    return runtimeFacts(backend);
  }
  function runtimeCall(method: string, args: unknown[]) {
    if (method === "load-runtime") return load(args[0] as string);
    const backend = runtimes.get(args[0] as string);
    if (!backend) throw new Error("Manager executor runtime is not loaded");
    const [, ...params] = args;
    switch (method) {
      case "spawn": return add(backend.spawn(...params as Parameters<Runtime["spawn"]>));
      case "spawn-delegated": return add(backend.spawnDelegated!(...params as Parameters<NonNullable<Runtime["spawnDelegated"]>>));
      case "adopt": return add(backend.adopt!(params[0] as RuntimeReference));
      case "reap": return (backend as Runtime & { reap: (ref: RuntimeReference) => Promise<RuntimeReapEvidence> }).reap(params[0] as RuntimeReference);
      case "reap-work": return backend.reapWork!(params[0] as RuntimeReference);
      case "reserve":
        if (isCustodialRuntime(backend)) return backend.reserve();
        break;
    }
    throw new Error("Unknown Manager executor runtime request");
  }
  function seatCall(method: string, args: unknown[]) {
    const [id, a, b] = args as [number, never, never];
    const row = seats.get(id);
    if (!row) throw new Error("Manager executor seat is not held");
    const { handle, terminal } = row;
    switch (method) {
      case "seat-stop":
        handle.stop(a);
        publish({ id, state: observe(handle) });
        return;
      case "seat-wait": return handle.waitForExit!().then(() => {
        publish({ id, state: observe(handle) });
      });
      case "seat-wait-work": return handle.waitForWorkExit!().then(() => {
        row.endedAt = Date.now();
      });
      case "seat-interrupt": return handle.interrupt();
      case "seat-write": return handle.write!(a);
      case "seat-release":
        handle.release!();
        row.unsubscribe?.();
        row.exit?.();
        seats.delete(id);
        return;
      case "seat-backlog": return terminal!.backlog();
      case "seat-stream":
        row.unsubscribe ??= terminal!.onData(data => publish({ id, data, geometry: { cols: terminal!.cols, rows: terminal!.rows } }));
        return;
      case "seat-unstream":
        row.unsubscribe?.();
        row.unsubscribe = undefined;
        return;
      case "seat-input": return terminal!.write(a);
      case "seat-resize": return terminal!.resize(a, b);
      default: throw new Error("Unknown Manager executor seat request");
    }
  }
  return {
    facts: runtimeFacts(runtime),
    async invoke(method: string, args: unknown[]) {
      try { return await (method.startsWith("seat-") ? seatCall(method, args) : runtimeCall(method, args)); }
      catch (error) {
        if (error instanceof SpawnRefused) throw new ExecutorError("spawn-refused", error.message);
        throw error;
      }
    },
    stop() {
      clearInterval(timer);
      for (const { handle, unsubscribe } of seats.values()) {
        unsubscribe?.();
        if (handle.release) handle.release();
        else handle.stop({ graceful: false });
      }
    },
  };
}

export function executorRuntimeClient(call: Call, failed: (error: unknown) => void) {
  const events = new Map<number, (event: HandleEvent) => void>();
  const send = (method: string, ...args: unknown[]) => { void call(method, ...args).catch(failed); };
  function handle(facts: HandleFacts): AgentHandle {
    const { id, methods } = facts;
    let state = facts.state;
    const terminal = facts.terminal;
    let geometry = "error" in terminal ? undefined : terminal;
    let stopping: Promise<unknown> | undefined;
    const data = new Set<(chunk: Buffer) => void>(), exit = new Set<() => void>();
    events.set(id, event => {
      if (event.geometry) geometry = event.geometry;
      if (event.data) for (const callback of data) callback(event.data);
      if (!event.state) return;
      const ended = state.status !== "exited" && event.state.status === "exited";
      state = event.state;
      if (ended) {
        for (const callback of [...exit]) callback();
        data.clear();
        exit.clear();
        events.delete(id);
      }
    });
    const proxy: AgentHandle = {
      name: facts.name, kind: facts.kind, reference: facts.reference, headless: facts.headless,
      get pid() { return state.pid; },
      status: () => state.status,
      ...(methods.includes("exitInfo") ? { exitInfo: () => state.exit } : {}),
      ...(methods.includes("startupOutcome") ? { startupOutcome: () => state.startup! } : {}),
      ...(methods.includes("waitForExit") ? { waitForExit: async () => { await stopping; if (state.status !== "exited") await call("seat-wait", id); } } : {}),
      ...(methods.includes("waitForWorkExit") ? { waitForWorkExit: async () => { await call("seat-wait-work", id); } } : {}),
      ...(methods.includes("release") ? { release: () => { send("seat-release", id); events.delete(id); } } : {}),
      ...(methods.includes("write") ? { write: msg => call("seat-write", id, msg) as Promise<number> } : {}),
      stop: opts => {
        stopping = call("seat-stop", id, opts);
        void stopping.catch(failed);
      },
      interrupt: () => send("seat-interrupt", id),
      attach: () => {
        if ("error" in terminal) throw new Error(terminal.error);
        return {
          get cols() { return geometry!.cols; },
          get rows() { return geometry!.rows; },
          backlog: () => call("seat-backlog", id) as Promise<Buffer>,
          onData: callback => {
            if (!data.size) send("seat-stream", id);
            data.add(callback);
            return () => { if (data.delete(callback) && !data.size) send("seat-unstream", id); };
          },
          onExit: callback => {
            if (state.status === "exited") queueMicrotask(callback);
            else exit.add(callback);
            return () => { exit.delete(callback); };
          },
          write: msg => send("seat-input", id, msg),
          resize: (cols, rows) => {
            if (cols <= 0 || rows <= 0) return;
            geometry = { cols, rows };
            send("seat-resize", id, cols, rows);
          },
        };
      },
    };
    if (state.status === "exited") events.delete(id);
    return proxy;
  }
  function runtime(facts: RuntimeFacts): ExecutionRuntime {
    const { kind, methods } = facts;
    const open = async (method: string, ...args: unknown[]) => {
      try { return handle(await call(method, kind, ...args) as HandleFacts); }
      catch (error) {
        if (error instanceof ExecutorError && error.code === "spawn-refused") throw new SpawnRefused(error.message);
        throw error;
      }
    };
    return {
      ...facts,
      spawn: (...args) => open("spawn", ...args),
      ...(methods.includes("adopt") ? { adopt: (ref: RuntimeReference) => open("adopt", ref) } : {}),
      ...(methods.includes("spawnDelegated") ? { spawnDelegated: (...args: Parameters<NonNullable<Runtime["spawnDelegated"]>>) => open("spawn-delegated", ...args) } : {}),
      ...(methods.includes("reapWork") ? { reapWork: async (ref: RuntimeReference) => { await call("reap-work", kind, ref); } } : {}),
      ...(methods.includes("reserve") ? { reserve: () => call("reserve", kind) as Promise<RuntimeReference> } : {}),
      ...(methods.includes("reap") ? { reap: (ref: RuntimeReference) => call("reap", kind, ref) } : {}),
    };
  }
  return {
    runtime,
    async loadRuntime(kind: string) { return runtime(await call("load-runtime", kind) as RuntimeFacts); },
    receive(event: HandleEvent) { events.get(event.id)?.(event); },
  };
}
