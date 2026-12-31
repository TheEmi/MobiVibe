import { loadConfig } from "./config.ts";
import { Hub } from "./hub.ts";
import { Push } from "./push.ts";
import { startServer } from "./server.ts";
import { Terminals } from "./terminals.ts";

const config = loadConfig();
const hub = new Hub(config.harnesses);
const terminals = new Terminals();
const push = new Push(config.configDir, config.pushSubject);
hub.onAttention = ({ sessionId, kind, title, body }) => {
  void push.notify({ title, body, sessionId, tag: `${sessionId}:${kind}` });
};
const server = startServer(config, hub, terminals, push);

server.on("listening", () => {
  const base = `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}`;
  console.log(`MobiVibe gateway listening on ${base}`);
  for (const h of hub.harnessInfo()) {
    console.log(`  harness ${h.id.padEnd(10)} ${h.available ? "ready" : "not found on PATH"}`);
  }
  if (config.tokenSource === "generated") console.log(`  new access token saved to ${config.configDir}/token`);
  // The token goes in the URL fragment, which browsers never send to servers.
  console.log(`  open: ${base}/#token=${config.token}`);
  if (config.host === "127.0.0.1" || config.host === "localhost") {
    console.log(`  only this machine can connect. For your phone, run: tailscale serve --bg ${config.port}`);
  }
});

server.on("error", (error) => {
  console.error(error.message);
  process.exit(1);
});

let stopping = false;
function shutdown() {
  if (stopping) process.exit(1);
  stopping = true;
  hub.shutdown();
  terminals.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
