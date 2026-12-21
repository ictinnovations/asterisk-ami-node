import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { AmiClient, AmiError, parseMessage, serializeAction, listRows } from "../dist/esm/index.js";
import { startMockAmi } from "./mock-server.mjs";

const base = { host: "127.0.0.1", username: "admin", password: "secret", timeoutMs: 2000 };

test("logs in and reports the server greeting", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  assert.equal(client.isConnected, true);
  assert.equal(client.serverGreeting, "Asterisk Call Manager/7.0.3");

  client.close();
  await server.close();
});

test("rejects a bad password", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port, password: "wrong" });

  await assert.rejects(() => client.connect(), (err) => {
    assert.ok(err instanceof AmiError);
    assert.match(err.message, /login rejected: Authentication failed/);
    return true;
  });
  assert.equal(client.isConnected, false);

  await server.close();
});

test("collects every row of a list action", async () => {
  const server = await startMockAmi((action, send) => {
    if (action.Action !== "CoreShowChannels") return;
    send({ Response: "Success", ActionID: action.ActionID, EventList: "start" });
    send({ Event: "CoreShowChannel", ActionID: action.ActionID, Channel: "PJSIP/alice-0001" });
    send({ Event: "CoreShowChannel", ActionID: action.ActionID, Channel: "PJSIP/bob-0002" });
    send({ Event: "CoreShowChannelsComplete", ActionID: action.ActionID, ListItems: "2" });
  });

  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  const msgs = await client.action({ Action: "CoreShowChannels" });
  const rows = listRows(msgs, "CoreShowChannel");

  assert.equal(msgs.length, 4);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((r) => r.Channel),
    ["PJSIP/alice-0001", "PJSIP/bob-0002"],
  );

  client.close();
  await server.close();
});

test("resolves a single-shot action without waiting for a Complete event", async () => {
  const server = await startMockAmi((action, send) => {
    send({ Response: "Success", ActionID: action.ActionID, Ping: "Pong" });
  });

  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  const msgs = await client.action({ Action: "Ping" });
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].Ping, "Pong");

  client.close();
  await server.close();
});

test("reassembles a message split across TCP segments", async () => {
  const server = await startMockAmi((action, send, socket) => {
    if (action.Action !== "Command") return;
    const whole =
      `Response: Success\r\nActionID: ${action.ActionID}\r\n` +
      `Output: line one\r\nOutput: line two\r\nOutput: line three\r\n\r\n`;
    // Deliberately split mid-header to prove the buffer is doing its job.
    socket.write(whole.slice(0, 40));
    setTimeout(() => socket.write(whole.slice(40)), 20);
  });

  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  const out = await client.command("core show version");
  assert.equal(out, "line one\nline two\nline three");

  client.close();
  await server.close();
});

test("surfaces an action error as a rejection from command()", async () => {
  const server = await startMockAmi((action, send) => {
    send({ Response: "Error", ActionID: action.ActionID, Message: "Command not permitted" });
  });

  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  await assert.rejects(() => client.command("shutdown now"), /Command not permitted/);

  client.close();
  await server.close();
});

test("emits unsolicited events by name and on the event channel", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  const named = once(client, "Hangup");
  const generic = once(client, "event");
  server.broadcast({ Event: "Hangup", Channel: "PJSIP/alice-0001", Cause: "16" });

  const [byName] = await named;
  const [anyEvent] = await generic;

  assert.equal(byName.Channel, "PJSIP/alice-0001");
  assert.equal(byName.Cause, "16");
  assert.equal(anyEvent.Event, "Hangup");

  client.close();
  await server.close();
});

test("an action reply is not leaked into the event stream", async () => {
  const server = await startMockAmi((action, send) => {
    send({ Response: "Success", ActionID: action.ActionID, EventList: "start" });
    send({ Event: "PeerEntry", ActionID: action.ActionID, ObjectName: "alice" });
    send({ Event: "PeerlistComplete", ActionID: action.ActionID });
  });

  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  const leaked = [];
  client.on("event", (msg) => leaked.push(msg));
  await client.action({ Action: "SIPpeers" });
  await new Promise((r) => setTimeout(r, 50));

  assert.deepEqual(leaked, []);

  client.close();
  await server.close();
});

test("refuses to send a field containing a line break", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  await assert.rejects(
    () => client.action({ Action: "Originate", Channel: "PJSIP/1\r\nAction: Command" }),
    (err) => {
      assert.ok(err instanceof AmiError);
      assert.match(err.message, /line breaks in a value can inject a second action/);
      return true;
    },
  );

  client.close();
  await server.close();
});

test("times out an action the server never answers", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port, timeoutMs: 150 });
  await client.connect();

  await assert.rejects(() => client.action({ Action: "Silence" }), /timed out after 150ms/);

  client.close();
  await server.close();
});

test("reconnects and logs in again after the server drops the socket", async () => {
  const server = await startMockAmi((action, send) => {
    send({ Response: "Success", ActionID: action.ActionID, Ping: "Pong" });
  });

  const client = new AmiClient({
    ...base,
    port: server.port,
    reconnect: { delayMs: 20, maxDelayMs: 50 },
  });
  client.on("error", () => {});
  await client.connect();

  const closed = once(client, "close");
  const back = once(client, "reconnected");
  server.dropConnections();
  await closed;
  await back;

  assert.equal(client.isConnected, true);
  const msgs = await client.action({ Action: "Ping" });
  assert.equal(msgs[0].Ping, "Pong");

  client.close();
  await server.close();
});

test("close() stops the client reconnecting", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port, reconnect: { delayMs: 10 } });
  await client.connect();

  let reconnecting = false;
  client.on("reconnecting", () => (reconnecting = true));
  client.close();
  await new Promise((r) => setTimeout(r, 80));

  assert.equal(reconnecting, false);
  assert.equal(client.isConnected, false);

  await server.close();
});

test("a pending action rejects when the connection drops", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port, timeoutMs: 5000 });
  await client.connect();

  const pending = client.action({ Action: "Ping" });
  server.dropConnections();

  await assert.rejects(() => pending, /connection closed/);

  client.close();
  await server.close();
});

test("an abrupt disconnect does not throw when nothing is listening for errors", async () => {
  const server = await startMockAmi(() => {});
  const client = new AmiClient({ ...base, port: server.port });
  await client.connect();

  const closed = once(client, "close");
  server.dropConnections();
  await closed;

  assert.equal(client.isConnected, false);
  client.close();
  await server.close();
});

test("parseMessage folds repeated keys and serializeAction round-trips", () => {
  const msg = parseMessage("Response: Success\r\nOutput: a\r\nOutput: b");
  assert.equal(msg.Response, "Success");
  assert.equal(msg.Output, "a\nb");

  const wire = serializeAction({ Action: "Ping", ActionID: "1" });
  assert.equal(wire, "Action: Ping\r\nActionID: 1\r\n\r\n");
});

test("serializeAction emits one header per array element (repeated keys)", () => {
  const wire = serializeAction({
    Action: "Originate",
    Channel: "PJSIP/5551234567@ixica",
    Variable: ["vFaxId=1", "vFaxOutgoingId=2"],
    Async: "yes",
  });
  assert.equal(
    wire,
    "Action: Originate\r\nChannel: PJSIP/5551234567@ixica\r\n" +
      "Variable: vFaxId=1\r\nVariable: vFaxOutgoingId=2\r\nAsync: yes\r\n\r\n",
  );
});

test("serializeAction still refuses CR/LF, in scalars and array elements alike", () => {
  assert.throws(() => serializeAction({ Variable: "a=b\r\nEvil: x" }), AmiError);
  assert.throws(() => serializeAction({ Variable: ["a=b", "c=d\r\nEvil: x"] }), AmiError);
});

test("serializeAction skips undefined/null and accepts empty arrays", () => {
  const wire = serializeAction({ Action: "Ping", Drop: undefined, Gone: null, Empty: [] });
  assert.equal(wire, "Action: Ping\r\n\r\n");
});

test("connect() fails cleanly when nothing is listening", async () => {
  const server = await startMockAmi(() => {});
  const port = server.port;
  await server.close();

  const client = new AmiClient({ ...base, port, timeoutMs: 500 });
  await assert.rejects(() => client.connect(), /AMI connect failed/);
});
