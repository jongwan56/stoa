/**
 * Runs a test step, then lets the promise jobs it started run, as they would before the next input
 * reaches the app. Views draw their changes at once, so nothing else is waited for.
 */
export async function act<T>(step: () => T | Promise<T>): Promise<T> {
  const result = await step();
  for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  return result;
}
