// Show which PJSIP endpoints are registered, falling back to chan_sip on older boxes.
//
//   AMI_HOST=127.0.0.1 AMI_USER=admin AMI_PASS=secret node examples/list-endpoints.mjs

import { AmiClient, listRows } from "asterisk-ami-node";

const ami = new AmiClient({
  host: process.env.AMI_HOST ?? "127.0.0.1",
  username: process.env.AMI_USER ?? "admin",
  password: process.env.AMI_PASS ?? "secret",
  events: "off",
});

await ami.connect();

let rows = listRows(await ami.action({ Action: "PJSIPShowEndpoints" }), "EndpointList");

if (rows.length === 0) {
  // Pre-PJSIP installs answer SIPpeers instead.
  rows = listRows(await ami.action({ Action: "SIPpeers" }), "PeerEntry").map((p) => ({
    ObjectName: p.ObjectName,
    DeviceState: p.Status,
  }));
}

for (const row of rows) {
  console.log(`${row.ObjectName.padEnd(24)} ${row.DeviceState ?? "unknown"}`);
}

ami.close();
