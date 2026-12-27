import { rejectionText, SpawnRefused, type AgentHandle, type LaunchSpec, type Runtime, type RuntimeReference } from "@cotal-ai/core";
import { hasWorkScope, prepareWorkScope, probeWorkScopes, reapWorkScope, reserveWorkScope, seatId, type WorkScopeRunner } from "@cotal-ai/seat";
import * as mac from "@cotal-ai/workspace/darwin-work-closure";
import * as windows from "@cotal-ai/workspace/win32-work-closure";
import { custodyRoot } from "./custodial-pty.js";

type WorkLocation = { root: string; id: string };
type WorkCommand = WorkLocation & { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; terminal?: string };
type WorkLaunch = { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; record(pid?: number): void };
type Probe = { supported: true } | { supported: false; reason: string };
export interface WorkClosure {
  probe(): Probe;
  prepare(input: WorkCommand): WorkLaunch;
  close(location: WorkLocation): Promise<void>;
}

export interface PreparedPtyWork extends WorkLaunch { reference: RuntimeReference }

/** Local callback that journals the new run before the command can start. */
export const beforeWorkScopeLaunch = Symbol("beforeWorkScopeLaunch");
export type ScopedLaunchSpec = LaunchSpec & { [beforeWorkScopeLaunch]?: (reference: RuntimeReference, pid?: number) => void };
export const workLaunchReady = Symbol("workLaunchReady");
export type WorkLaunchHandle = AgentHandle & { [workLaunchReady]?: Promise<void> };

type Backend = { closure: WorkClosure; terminal: "direct" | "slave" | "conpty"; linux?: WorkScopeRunner };

function linuxClosure(env: NodeJS.ProcessEnv): Backend {
  const support = probeWorkScopes(env);
  const closure: WorkClosure = {
    probe: () => support.runner ? { supported: true } : { supported: false, reason: support.reason },
    prepare: ({ root, id, ...spec }) => prepareWorkScope(support.runner!, root, id, spec),
    close: ({ root, id }) => reapWorkScope(root, id, support.runner ?? support.recovery),
  };
  return { closure, terminal: "direct" as const, linux: support.runner };
}

export class PtyWorkScopes {
  private readonly backend: Backend;
  private readonly closing = new Map<string, Promise<void>>();
  readonly support: NonNullable<Runtime["workScope"]>;

  constructor(env: NodeJS.ProcessEnv = process.env, private readonly root = custodyRoot(),
    platform: NodeJS.Platform = process.platform,
    modules: Pick<Record<NodeJS.Platform, WorkClosure>, "darwin" | "win32"> = { darwin: mac, win32: windows }) {
    if (platform === "darwin") this.backend = { closure: modules.darwin, terminal: "slave" };
    else if (platform === "win32") this.backend = { closure: modules.win32, terminal: "conpty" };
    else this.backend = linuxClosure(env);
    const probe = this.backend.closure.probe();
    this.support = probe.supported ? { available: true } : { available: false, reason: probe.reason };
  }

  get terminal() { return this.support.available ? this.backend.terminal : "direct"; }
  get closesOnStop(): boolean { return this.backend.terminal !== "direct"; }

  private location(id: string): WorkLocation { return { root: this.root, id }; }

  close(reference: RuntimeReference): Promise<void> {
    if (reference.kind !== "pty") return Promise.reject(new Error(`cannot verify what runtime ${reference.kind} started with pty`));
    if (this.backend.terminal === "direct") return this.backend.closure.close(this.location(reference.id));
    const pending = this.closing.get(reference.id);
    if (pending) return pending;
    const proof = this.backend.closure.close(this.location(reference.id)).finally(() => this.closing.delete(reference.id));
    this.closing.set(reference.id, proof);
    return proof;
  }

  prepare(spec: ScopedLaunchSpec, cwd: string, terminal?: string): PreparedPtyWork | undefined {
    if (!this.support.available) return undefined;
    const reference = { kind: "pty", id: `work-${seatId()}` };
    try {
      const prepared = this.backend.closure.prepare({ ...this.location(reference.id), command: spec.command, args: spec.args, cwd, env: spec.env ?? {}, terminal });
      try { this.journal(spec, reference); }
      catch (error) {
        // No launcher exists yet. Cancel the reservation, including any private command payload.
        void this.close(reference).catch(() => {});
        throw error;
      }
      return {
        ...prepared, reference, record: (pid) => {
          this.journal(spec, reference, pid);
          try { prepared.record(pid); }
          catch (error) {
            throw new SpawnRefused(`could not record what this run starts: ${rejectionText(error)}`);
          }
        },
      };
    } catch (error) {
      throw new SpawnRefused(`could not prepare the run's work record: ${rejectionText(error)}`);
    }
  }

  prepareCustody(spec: ScopedLaunchSpec, custody: RuntimeReference) {
    if (!this.backend.linux) return undefined;
    const reference = { kind: "pty", id: `work-${custody.id}` };
    try { reserveWorkScope(this.root, reference.id); }
    catch (error) { throw new SpawnRefused(`could not prepare the run's work record: ${rejectionText(error)}`); }
    try { this.journal(spec, reference); }
    catch (error) { void this.close(reference).catch(() => {}); throw error; }
    return { reference, runner: this.backend.linux };
  }

  readCustody(custody: RuntimeReference): RuntimeReference | undefined {
    const id = `work-${custody.id}`;
    return hasWorkScope(this.root, id) ? { kind: "pty", id } : undefined;
  }

  private journal(spec: ScopedLaunchSpec, reference: RuntimeReference, pid?: number): void {
    try { spec[beforeWorkScopeLaunch]?.(reference, pid); }
    catch (error) { throw new SpawnRefused(`could not save the run's work record: ${rejectionText(error)}`); }
  }
}
