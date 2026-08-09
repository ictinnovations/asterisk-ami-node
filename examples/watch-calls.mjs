// Print a line whenever a call starts or ends, and survive an Asterisk restart.
//
//   AMI_HOST=127.0.0.1 AMI_USER=admin AMI_PASS=secret node examples/watch-calls.mjs

import { AmiClient } from "asterisk-ami-node";

const ami = new AmiClient({
  host: process.env.AMI_HOST ?? "127.0.0.1",
  username: process.env.AMI_USER ?? "admin",
  password: process.env.AMI_PASS ?? "secret",
  keepAliveMs: 30_000,
  reconnect: true,
});

ami.on("Newchannel", (e) => console.log(`up   ${e.Channel} from ${e.CallerIDNum} to ${e.Exten}`));
ami.on("Hangup", (e) => console.log(`down ${e.Channel} cause ${e.Cause} ${e["Cause-txt"] ?? ""}`));
ami.on("reconnecting", (attempt, delay) => console.warn(`lost the switch, retry ${attempt} in ${delay}ms`));
ami.on("reconnected", () => console.warn("reconnected"));
ami.on("error", (err) => console.error(err.message));

await ami.connect();
console.log(`connected to ${ami.serverGreeting}`);

process.on("SIGINT", () => {
  ami.close();
  process.exit(0);
});
