---
name: cstack-build-feature
description: "Implement a scoped Cotal coding feature from a user outcome and explicit acceptance checks, without expanding the product or access scope."
---

# Build feature

**Use by:** Builder, after the required design and scope are agreed.

## Workflow

1. Read the task and decision record. Translate the goal into observable outcomes and name the non-goals. Check which pieces already exist before adding another service, workflow or view.
2. Give the new state one owner and define the data shape and boundaries before wiring UI. Keep tool and permission decisions at the service that owns them. Exclude unrelated capability, credential or publishing changes.
3. Deliver a thin slice through the entry point users actually use. Preserve valid behavior around it and handle unsupported, denied or unknown states truthfully. Separate what can work independently from what still depends on another component.
4. Run the stated acceptance check on the exact candidate. If the real provider or supported surface is unavailable, name the stand-in and the missing proof. Do not call the feature done based only on routing, mocks, a saved switch or a merged PR.

## After finishing, clean up

Save your results and any work that must survive. Delete your temporary files and worktrees, stop temporary processes, and check nothing is left behind. Leave shared files and live work alone. On failure or cancellation, clean up anything no longer needed.

If you delegated work, make sure your direct reports cleaned up. Once a report has stopped and saved its work, remove any disposable leftovers it missed. Each lead does the same for its own reports.

## Return

Small diff and acceptance receipt: scope, working user action, negative case where relevant, evidence and remaining gap.
