/** Setup leaves a space this computer holds as its own to the service when the sign-in provider cannot be reached, and stops for a space the account manages. */
import { createSuite } from "@cotal-ai/smoke-kit";
import { hostsWhileUnreachable } from "../daemon/setup-unreachable.js";

const { check, finish } = createSuite();

check("U1 a user-auth space held by this computer alone is left to the service", hostsWhileUnreachable({ mode: "user" }));
check("U2 a space the account manages (catalog owner) still stops setup", !hostsWhileUnreachable({ mode: "user", catalogOwner: "owner-key" }));
check("U3 a space the account manages (catalog id) still stops setup", !hostsWhileUnreachable({ mode: "user", catalogId: "space-id" }));
check("U4 a space that is not registered still stops setup", !hostsWhileUnreachable(undefined));
check("U5 a space without user auth still stops setup", !hostsWhileUnreachable({ mode: "auth" }));

finish();
