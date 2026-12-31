/** A refusal of the local Manager census that keeps its cause apart from its advice. A route that stops
 *  prints `message`. A route that goes on past it prints `what` alone, since its advice is for a person
 *  whose update has stopped. */
export class UpdateCensusRefusal extends Error {
  constructor(readonly what: string, message: string) { super(message); }
}
