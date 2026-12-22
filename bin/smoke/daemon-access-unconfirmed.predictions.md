# Hosted space access predictions

Source baseline: `3ba5e268520bd07dee8a32c533d5a20389491c55`. The fixture uses a private exchange and disposable Managers.

| Cell | Input and control | Prediction |
|---|---|---|
| A | An answering child; its next credential exchange receives a text-only 401 instead of the prior successful answer. | The same child stays alive and reports `starting` with the access observation. The account row carries the access reason. A repeat refusal does not log the change again or say the Manager did not start. |
| B | The same exchange receives 503 rather than 401. | The live child stays `starting` with the ordinary diagnostic, without the access observation. |
| C | After A, allow fresh credentials again; a second 401 is the control. | The same child becomes answering and the account row becomes connected again; the repeat 401 did not clear the observation. |
| D | After A, let the next exchange time out instead of returning another 401. | The timeout clears the access observation, but the live child remains `starting` and retries as before. |
| E | Send Stop and Open in Terminal during A; send them against a confirmed Manager as the control. | During A both return the safe action sentence and neither sends an action to the Manager. While answering, terminal selection succeeds and Stop reaches the fixture agent. |
| F | Two spaces, with only one affected, versus both answering. | The unaffected row stays Working. The mixed headline follows the existing rule and reads Reconnecting; both answering reads Working. |
| G | Render the access row and the two action refusals; render the ordinary starting row and refusal as controls. | The row says Cotal could not confirm access and keeps trying; the action shows only the safe sentence. No Sign in or Repair is offered. The ordinary controls keep their existing wording. |
| H | The exchange returns an untyped 429 with only an error sentence, then succeeds. Control: a typed actor `RATE_LIMITED` 429. | The untyped 429 gives the retrying access observation and account reason until a successful check. The typed 429 preserves the prior answering observation, without this reason. |
| I | From answering, an older host returns a 429 with only an error sentence naming `RATE_LIMITED`, then a separate 429 with the Cloud connect-limit wording. H's plain untyped 429 is the control. | Both recognized rate limits make an exchange and preserve the answering view and its timestamp without creating an access observation. |
| J | While the exchange refuses, suspend the fixture Manager so the parent's probe fails, then refresh again past the exchange backoff and send `manager-start`. Continue the Manager while the exchange still refuses. | The new parent observation replaces the access observation. Neither the refresh nor the start restores it while suspended; start reports `starting` with the same PID and both actions use the ordinary not-answering sentence. The access observation returns once the parent channel answers again. |
| K | Read from source: the existing-child start path answers after a refused refresh, then a later parent observation puts it back into `starting`. | The answering timestamp supersedes the earlier refusal; the later observation cannot bring it back. |
| L | Keep the child alive while the exchange times out (D) and let account reconciliation retry; A's access log is the control. | The ordinary status-unconfirmed log appears once, with no did-not-start line. |

The operator's service status keeps the exchange diagnostic in A. The Desktop detail and row use fixed wording and do not display that diagnostic.

Same-millisecond collision is by source only: the four ordinary starting writes clear the marker even if the new timestamp equals the old one.

The provider's 401 becomes a structured `ConnectRefusal` with `PERMISSION_DENIED` (`packages/workspace/src/connect.ts:534–555`).
It reaches `refresh` through the same thrown value (`bin/daemon/manager.ts:706–712,744–760,795–805`). This does not identify a
permanent denial. The observed child matters: a replacement must not inherit the outcome. The existing connection rereads and
backoff stay in place (`manager.ts:460–480,706–708,744–748`). Desktop Stop and Terminal share the early Manager gate
(`manager.ts:202–229`); the row and headline use the existing retrying projection (`desktop/src/model.ts:110–160,233–248`).
