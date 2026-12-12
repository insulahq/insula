/**
 * A time limit on opening the connection of a request to a file manager.
 *
 * The API reaches a file manager through its Service name. Once another API
 * replica has stopped it (its Service deleted), the cluster DNS can still
 * hand out the old ClusterIP for a few seconds, and nothing answers or
 * rejects a connection to an address no Service holds: connect() waits out
 * the kernel's SYN retries, over two minutes (measured on lab staging, with
 * the request hanging all that time). Inside the cluster a connection opens
 * in milliseconds; one that has not opened in CONNECT_TIMEOUT_MS never will.
 *
 * The limit covers the name lookup and the TCP handshake only, never the
 * request or its answer, and a kept-alive socket handed out already open is
 * not timed at all. A connection that never opened carried nothing, so the
 * caller may send the request again whatever its method.
 */
import type { ClientRequest } from 'node:http';
import type { Socket } from 'node:net';

export const CONNECT_TIMEOUT_MS = 5_000;
/** The `code` of the error a request fails with when its connection did not open in time. */
export const CONNECT_TIMEOUT_CODE = 'FM_CONNECT_TIMEOUT';

export function limitConnectTime(req: ClientRequest, timeoutMs: number = CONNECT_TIMEOUT_MS): void {
  req.once('socket', (socket: Socket) => {
    if (!socket.connecting) return;
    const timer = setTimeout(() => {
      req.destroy(Object.assign(
        new Error(`the connection did not open within ${timeoutMs} ms`),
        { code: CONNECT_TIMEOUT_CODE },
      ));
    }, timeoutMs);
    timer.unref?.();
    const clear = (): void => clearTimeout(timer);
    socket.once('connect', clear);
    socket.once('close', clear);
  });
}
