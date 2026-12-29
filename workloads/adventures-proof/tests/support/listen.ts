import type { AddressInfo, Server } from "node:net";

/** Listens on a loopback port the OS picks and the server keeps, so nothing can take it in between.
 *  Resolves with that port. */
export function listenOnLoopback(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}
