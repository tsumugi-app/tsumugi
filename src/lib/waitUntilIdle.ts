/**
 * Resolves "idle" the moment `isIdle()` is true (checked immediately, no fixed delay), otherwise polls every `pollMs` until `maxWaitMs` has passed.
 * "cancelled" when `isCancelled()` becomes true; "timeout" when the work never settled (the caller reports that instead of guessing).
 */
export async function waitUntilIdle(
  isIdle: () => boolean,
  isCancelled: () => boolean,
  options: { pollMs?: number; maxWaitMs?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<"idle" | "cancelled" | "timeout"> {
  const pollMs = options.pollMs ?? 250;
  const maxWaitMs = options.maxWaitMs ?? 60_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let waited = 0; ; waited += pollMs) {
    if (isCancelled()) return "cancelled";
    if (isIdle()) return "idle";
    if (waited >= maxWaitMs) return "timeout";
    await sleep(pollMs);
  }
}

/**
 * Join an in-flight run instead of starting a competing one: while `slot`
 * holds a promise, every caller gets that same promise (the operation the
 * first caller asked for is the one that runs, and later presses are not
 * silently dropped or duplicated). Once it settles, the slot is cleared so
 * the next call starts fresh. A rejected run also clears the slot.
 */
export function joinInFlight<T>(
  slot: { current: Promise<T> | null },
  run: () => Promise<T>
): Promise<T> {
  if (slot.current) return slot.current;
  const promise = run();
  slot.current = promise;
  const clear = () => { if (slot.current === promise) slot.current = null; };
  void promise.then(clear, clear);
  return promise;
}

/**
 * Like `waitUntilIdle`, but cancellation is derived from a generation counter:
 * the generation is captured HERE, when the wait starts, and the wait is
 * "cancelled" as soon as `currentGeneration()` returns a different value.
 * Capturing inside this helper makes it impossible for a caller to build a
 * predicate that can never fire (e.g. one that compares the counter to
 * itself, which silently disables cancellation — the N-1 defect).
 */
export async function waitUntilIdleOrGenerationChange(
  isIdle: () => boolean,
  currentGeneration: () => number,
  options: { pollMs?: number; maxWaitMs?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<"idle" | "cancelled" | "timeout"> {
  const generation = currentGeneration();
  return waitUntilIdle(isIdle, () => currentGeneration() !== generation, options);
}
