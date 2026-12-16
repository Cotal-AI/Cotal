/** The event plane's view of the agent's endpoint, handed out by its owner through the logic port. It
 *  carries exactly the members the event emitter uses. Each one passes through to the endpoint when it
 *  is used, after `admit` lets that use through, and none of them returns the endpoint itself. */
import type { CotalEndpoint } from "@cotal-ai/core";
import type { EmitterEndpoint } from "./emitter-endpoint.js";

/** The part of the agent's port a connector's event plane uses. */
export interface EventPlanePort {
  principal(): { owner: string; actor: string };
  events(): EmitterEndpoint;
}

/** Build the emitter surface over `ep`, gating every member read and call with `admit(use)`. An
 *  admitted async call is handed to `track`, so the owner records it like any other port call. */
export function emitterSurface(
  ep: () => CotalEndpoint,
  admit: (use: string) => void,
  track: <T>(use: string, started: Promise<T>) => Promise<T>,
): EmitterEndpoint {
  const gated = <T>(use: string, read: () => T): T => {
    admit(`events.${use}`);
    return read();
  };
  const gatedAsync = <T>(use: string, run: () => Promise<T>): Promise<T> => {
    try {
      admit(`events.${use}`);
    } catch (e) {
      return Promise.reject(e);
    }
    return track(`events.${use}`, run());
  };
  return Object.freeze({
    get principal() { return gated("principal", () => ep().principal); },
    get actorIsEphemeral() { return gated("actorIsEphemeral", () => ep().actorIsEphemeral); },
    get maxPayload() { return gated("maxPayload", () => ep().maxPayload); },
    assertExpectationSemantics: () => gatedAsync("assertExpectationSemantics", () => ep().assertExpectationSemantics()),
    encodedSize: (o: Parameters<EmitterEndpoint["encodedSize"]>[0]) => gated("encodedSize", () => ep().encodedSize(o)),
    multicastExpecting: (o: Parameters<EmitterEndpoint["multicastExpecting"]>[0]) => gatedAsync("multicastExpecting", () => ep().multicastExpecting(o)),
    eventPayloadLimit: () => gatedAsync("eventPayloadLimit", () => ep().eventPayloadLimit()),
    publishEventPayload: (o: Parameters<NonNullable<EmitterEndpoint["publishEventPayload"]>>[0], retry?: boolean) =>
      gatedAsync("publishEventPayload", () => ep().publishEventPayload(o, retry)),
    channelHistoryPage: (channel: string, o: { limit: number }) => gatedAsync("channelHistoryPage", () => ep().channelHistoryPage(channel, o)),
  });
}
