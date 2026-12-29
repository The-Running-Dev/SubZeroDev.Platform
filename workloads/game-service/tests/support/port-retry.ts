/**
 * `freePort` releases the port before the child binds it, so another process can take it in between.
 * A spawner that starts its edge through this gets a new port when that happens.
 */
import { freePort } from "./free-port.js";

export const PORT_ATTEMPTS = 3;

/** Calls `start` with a free port, and again with another only when its error carries Kestrel's
 *  report that this port was taken. Any other failure, and the last attempt's, is thrown as it is.
 *  `start` must stop whatever it spawned before it rejects, and put the child's output in the error. */
export async function startOnFreePort<T>(start: (port: number) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    const port = await freePort();
    try {
      return await start(port);
    } catch (thrown) {
      const taken = `Failed to bind to address http://127.0.0.1:${port}: address already in use`;
      if (attempt === PORT_ATTEMPTS || !(thrown instanceof Error) || !thrown.message.includes(taken)) throw thrown;
    }
  }
}
