import {
  createExchangeInvocation,
  exchangeDecision,
  isExchangeDecisionKind,
  type ExchangeBranchInput,
  type ExchangeCompletion,
  type ExchangeDecision,
  type ExchangeHandler,
  type ExchangeInvocation,
} from "./exchange-handler-contract.js";

type InvocationState = { generation: "G0"; phase: "admitted" | "committed" | "stale" };

/** Owns G0 invocation admission and accepts one closed decision for each live invocation. */
export class ExchangeDispatcher {
  readonly #states = new WeakMap<ExchangeInvocation, InvocationState>();

  constructor(private readonly handler: ExchangeHandler) {}

  admit(): ExchangeInvocation {
    const invocation = createExchangeInvocation();
    this.#states.set(invocation, { generation: "G0", phase: "admitted" });
    return invocation;
  }

  async invoke(invocation: ExchangeInvocation, input: ExchangeBranchInput): Promise<ExchangeCompletion> {
    if (this.#states.get(invocation)?.phase !== "admitted") throw new Error("exchange invocation is stale");
    try {
      const decision = await this.handler.decide(invocation, Object.freeze({ ...input }));
      if (!isExchangeDecisionKind(decision.kind))
        throw new Error("exchange handler returned an unknown branch decision");
      return Object.freeze({ invocation, decision: exchangeDecision(decision.kind) });
    } catch (error) {
      this.#states.set(invocation, { generation: "G0", phase: "stale" });
      throw error;
    }
  }

  commit(completion: ExchangeCompletion): ExchangeDecision {
    const state = this.#states.get(completion.invocation);
    if (state?.phase === "committed") throw new Error("exchange invocation decision was already committed");
    if (state?.generation !== "G0" || state.phase !== "admitted") throw new Error("exchange invocation is stale");
    this.#states.set(completion.invocation, { generation: "G0", phase: "committed" });
    return completion.decision;
  }

  async dispatch(input: ExchangeBranchInput): Promise<ExchangeDecision> {
    const invocation = this.admit();
    return this.commit(await this.invoke(invocation, input));
  }
}
