/**
 * Night lane egress proxy. Runs in its own container, attached to both the default bridge and
 * the --internal `nightlane-int` network. Agent containers sit on nightlane-int only, so the one
 * route out is this forwarder, and it only forwards to the lane's model servers.
 *
 * usage (inside the container): bun proxy.ts <upstream-host> <port> [<port>...]
 * Each port listens on 0.0.0.0:<port> and forwards bytes to <upstream-host>:<port>.
 */

const [host, ...ports] = process.argv.slice(2);
if (!host || ports.length === 0) { console.error("usage: bun proxy.ts <upstream-host> <port>..."); process.exit(2); }

/** One direction of a connection: bytes waiting for the target socket to accept them. */
class Pipe {
  target?: Bun.Socket<any>;
  pending: Uint8Array[] = [];
  ended = false;
  push(chunk: Uint8Array) {
    this.pending.push(new Uint8Array(chunk)); // copy: Bun reuses the read buffer
    this.flush();
  }
  /** socket.write may take only part of a chunk; keep the rest until the socket drains. */
  flush() {
    if (!this.target) return;
    while (this.pending.length) {
      const head = this.pending[0];
      const n = this.target.write(head);
      if (n < head.length) { this.pending[0] = head.subarray(Math.max(n, 0)); return; }
      this.pending.shift();
    }
    if (this.ended) this.target.end();
  }
  end() { this.ended = true; this.flush(); }
}

interface Conn { up: Pipe; down: Pipe }

for (const port of ports.map(Number)) {
  Bun.listen<Conn>({
    hostname: "0.0.0.0",
    port,
    socket: {
      open(client) {
        const conn: Conn = { up: new Pipe(), down: new Pipe() };
        conn.down.target = client;
        client.data = conn;
        Bun.connect<Conn>({
          hostname: host,
          port,
          data: conn,
          socket: {
            open(upstream) { conn.up.target = upstream; conn.up.flush(); },
            data(_u, chunk) { conn.down.push(chunk); },
            drain() { conn.up.flush(); },
            close() { conn.down.end(); },
            error() { conn.down.end(); },
          },
        }).catch(() => client.end());
      },
      data(client, chunk) { client.data.up.push(chunk); },
      drain(client) { client.data.down.flush(); },
      close(client) { client.data.up.end(); },
      error(client) { client.data.up.end(); },
    },
  });
  console.log(`forwarding :${port} -> ${host}:${port}`);
}
