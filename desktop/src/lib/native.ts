/** Everything the window asks of the app it runs in. Tests and the browser preview bring their own. */
export interface Native {
  invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** What a command takes to send messages back while it runs. */
  channel<T>(onMessage: (message: T) => void): unknown;
  listen<T>(event: string, handler: (payload: T) => void): Promise<unknown>;
  /** Hands over every connection link opened from now on, and returns the ones that opened the app. */
  links(handler: (urls: string[]) => void): Promise<string[]>;
}
