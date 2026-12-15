/**
 * The rest of the command surface, for a process that started with only the part its command word needs.
 * The published entry gives `runCli` the function that imports every surface, and whatever is about to read
 * or extend the registry beyond that part calls {@link completeSurface} first. A call to `runCli` that gives
 * none, such as any library root, leaves {@link completeSurface} a no-op.
 */
let complete: (() => Promise<void>) | undefined;
let completing: Promise<void> | undefined;

/** Each `runCli` sets its own completer, or none, and forgets the last one's progress. */
export function setSurfaceCompletion(load: (() => Promise<void>) | undefined): void {
  complete = load;
  completing = undefined;
}

/** Import the remaining surfaces, in the order a full start imports them, once per `runCli`. A failed
 *  import is not remembered as done: the next call imports again. */
export function completeSurface(): Promise<void> {
  if (!complete) return Promise.resolve();
  completing ??= complete().catch((error: unknown) => {
    completing = undefined;
    throw error;
  });
  return completing;
}
