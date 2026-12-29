/**
 * `freePort` releases the port before the child binds it, so another process can take it in between.
 * A spawner that starts its child through this gets a new port when that happens.
 */
import { freePort } from "./free-port.js";

export const PORT_ATTEMPTS = 3;

/** Calls `start` with a free port, and again with another only when its error matches `taken`, the
 *  child's own report that this port is in use. Any other failure, and the last attempt's, is thrown
 *  as it is. `start` must stop whatever it spawned before it rejects, with its output in the error. */
export async function startOnFreePort<T>(
  taken: (port: number) => RegExp,
  start: (port: number) => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    try {
      return await start(port);
    } catch (thrown) {
      if (attempt === PORT_ATTEMPTS || !(thrown instanceof Error) || !taken(port).test(thrown.message)) throw thrown;
    }
  }
}
