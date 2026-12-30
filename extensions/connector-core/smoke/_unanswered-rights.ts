import type { CotalEndpoint } from "@cotal-ai/core";

/** True once this session has asked the delivery service for its live rights and got no answer. The session asks again and
 *  again, so a call made before this one was open does not matter. */
export async function rightsUnanswered(endpoint: CotalEndpoint, timeoutMs = 20_000): Promise<boolean> {
  const invoke = endpoint.invokeService.bind(endpoint);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise<boolean>(resolve => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      endpoint.invokeService = async (name, command, args, opts) => {
        try { return await invoke(name, command, args, opts); }
        catch (error) {
          // The session takes the failure in before this resolves.
          if (name === "delivery" && command === "list" && args?.rights) setTimeout(() => resolve(true), 100);
          throw error;
        }
      };
    });
  } finally {
    clearTimeout(timer);
    endpoint.invokeService = invoke;
  }
}
