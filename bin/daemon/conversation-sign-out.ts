import { registry } from "@cotal-ai/core";
import { conversationSignOut } from "@cotal-ai/cli/app-user-identity";

/** CLI dispatch may already have registered the native handler in this process. */
export function registerDaemonConversationSignOut(): void {
  if (!registry.has(conversationSignOut.kind, conversationSignOut.name)) registry.register(conversationSignOut);
}
