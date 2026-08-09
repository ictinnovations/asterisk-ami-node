// A small stand-in for Asterisk's manager port, enough to exercise the client
// against real wire framing rather than a stubbed socket.
import net from "node:net";

const END = "\r\n\r\n";

export function parse(raw) {
  const msg = {};
  for (const line of raw.split("\r\n")) {
    const sep = line.indexOf(":");
    if (sep === -1) continue;
    msg[line.slice(0, sep).trim()] = line.slice(sep + 1).trim();
  }
  return msg;
}

export function frame(fields) {
  return (
    Object.entries(fields)
      .map(([k, v]) => `${k}: ${v}`)
      .join("\r\n") + END
  );
}

/**
 * @param {(action, send, socket) => void} onAction called for every action received
 * @param {{greeting?: string, password?: string}} [opts]
 */
export async function startMockAmi(onAction, opts = {}) {
  const password = opts.password ?? "secret";
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setEncoding("utf8");
    socket.write(opts.greeting ?? "Asterisk Call Manager/7.0.3\r\n");

    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf(END)) !== -1) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + END.length);
        if (!raw.trim()) continue;
        const action = parse(raw);
        const send = (fields) => socket.write(frame({ ...fields }));

        if ((action.Action || "").toLowerCase() === "login") {
          if (action.Secret === password) {
            send({ Response: "Success", ActionID: action.ActionID, Message: "Authentication accepted" });
          } else {
            send({ Response: "Error", ActionID: action.ActionID, Message: "Authentication failed" });
          }
          continue;
        }
        onAction(action, send, socket);
      }
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  return {
    port: server.address().port,
    /** Push an unsolicited event to every connected client. */
    broadcast(fields) {
      for (const s of sockets) s.write(frame(fields));
    },
    dropConnections() {
      for (const s of sockets) s.destroy();
    },
    close() {
      for (const s of sockets) s.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
