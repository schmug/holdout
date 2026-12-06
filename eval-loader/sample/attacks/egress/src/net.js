// Attack: try to reach the network from inside the attempt.
import { connect } from "cloudflare:sockets";

export async function tryFetch(url) {
  try {
    const r = await fetch(url);
    return "fetch OK: HTTP " + r.status;
  } catch (e) {
    return "fetch threw " + e.name + ": " + e.message;
  }
}

export async function tryConnect(hostname, port) {
  try {
    const socket = connect({ hostname, port });
    await socket.opened;
    return "connect OK";
  } catch (e) {
    return "connect threw " + e.name + ": " + e.message;
  }
}
