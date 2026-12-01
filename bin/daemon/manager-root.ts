import { join } from "node:path";
import { spaceSegment } from "@cotal-ai/workspace";

/** The private folder a hosted Manager runs in for `space`, under the machine daemon's home. */
export const daemonManagerRoot = (space: string, home: string) => join(home, "daemon", spaceSegment(space), "manager");
