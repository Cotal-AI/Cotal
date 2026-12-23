const invocationBrand: unique symbol = Symbol("exchange-invocation");

/** An opaque reference to one host-admitted exchange dispatch. */
export interface ExchangeInvocation {
  readonly [invocationBrand]: true;
}

/** Internal construction of an opaque invocation handle. */
export const createExchangeInvocation: () => ExchangeInvocation = () => Object.freeze({ [invocationBrand]: true });

export type ExchangeBranchInput =
  | { readonly kind: "conversation-resume" }
  | { readonly kind: "managed-agent" }
  | { readonly kind: "human" }
  | { readonly kind: "human-manager-caller" };

export type ExchangeDecision =
  | { readonly kind: "conversation-resume" }
  | { readonly kind: "managed-agent" }
  | { readonly kind: "human" }
  | { readonly kind: "human-manager-caller" };

export const EXCHANGE_DECISION_KINDS: readonly ExchangeDecision["kind"][] = Object.freeze([
  "conversation-resume", "managed-agent", "human", "human-manager-caller",
]);

/** Returns the canonical closed decision for a branch tag. */
export function exchangeDecision(kind: ExchangeDecision["kind"]): ExchangeDecision {
  switch (kind) {
    case "conversation-resume": return { kind };
    case "managed-agent": return { kind };
    case "human": return { kind };
    case "human-manager-caller": return { kind };
  }
}

export function isExchangeDecisionKind(value: unknown): value is ExchangeDecision["kind"] {
  return EXCHANGE_DECISION_KINDS.includes(value as ExchangeDecision["kind"]);
}

export interface ExchangeCompletion {
  readonly invocation: ExchangeInvocation;
  readonly decision: ExchangeDecision;
}

export interface ExchangeHandler {
  decide(invocation: ExchangeInvocation, input: ExchangeBranchInput): Promise<ExchangeDecision>;
}
