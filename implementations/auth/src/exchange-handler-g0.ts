import type {
  ExchangeBranchInput,
  ExchangeDecision,
  ExchangeHandler,
  ExchangeInvocation,
} from "./exchange-handler-contract.js";
import { exchangeDecision } from "./exchange-handler-contract.js";

/** Static first-party exchange branch dispatch. */
export class G0ExchangeHandler implements ExchangeHandler {
  async decide(_invocation: ExchangeInvocation, input: ExchangeBranchInput): Promise<ExchangeDecision> {
    return exchangeDecision(input.kind);
  }
}
