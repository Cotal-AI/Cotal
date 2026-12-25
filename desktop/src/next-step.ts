import type { NextStep } from "./failures";
import type { App } from "./state/app";

/** What a button for `step` does. `answered` clears what offered it, where the person is asked first. `space` is the space that was being
 *  added, so that a move to Applications goes on with it. */
export function takeStep(app: App, step: NextStep, { again, answered, provider, space }: { again: () => void; answered?: () => void; provider?: string; space?: string }): (() => void) | undefined {
  switch (step) {
    case "retry": case "check": return again;
    case "sign-in": return provider === undefined ? () => app.open("home") : () => app.signIn(provider);
    case "apps": return () => app.open("apps");
    case "start": return () => void app.service.start();
    case "restart": return () => app.ask("restart", answered);
    case "installer": return () => void app.updates.openInstaller();
    case "move": return () => void app.presence.move(space === undefined ? {} : { forSetup: space });
    case "open": return () => void app.presence.openInstalled();
    case "clear-service": return () => app.ask("remove", answered);
    case "take-over": return () => app.takeOver();
    case "none": return undefined;
  }
}
