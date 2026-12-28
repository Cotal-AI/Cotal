import type { ManagerResumeAgent } from "./manager.js";

export type RetainedAccess = Pick<ManagerResumeAgent["launch"], "subscribe" | "allowSubscribe" | "allowPublish" | "capabilities">;

export function retainedAccess({ subscribe, allowSubscribe, allowPublish, capabilities }: RetainedAccess): RetainedAccess {
  return { subscribe, allowSubscribe, allowPublish, capabilities };
}
