import { join } from "node:path";
import { spaceSegment } from "@cotal-ai/workspace";

/** The private folder a hosted Manager runs in for `space`, under the machine daemon's home. */
export const daemonManagerRoot = (space: string, home: string) => join(home, "daemon", spaceSegment(space), "manager");

/** Where an agent that hosted Manager launches with no folder gets one of its own: beside the Manager's
 *  root, never inside it, so the agent does not work in the Manager's private state. */
export const daemonAgentFolders = (space: string, home: string) => join(home, "daemon", spaceSegment(space), "agent-folders");
