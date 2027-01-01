import { join } from "node:path";
import { Checkpoints } from "./checkpoints.ts";
import { loadConfig, setAgentEnv } from "./config.ts";
import { Secrets } from "./secrets.ts";
import { Tailscale } from "./tailscale.ts";
import { GitAccountsService } from "./git-accounts.ts";
import { Captures } from "./captures.ts";
import { AgentAccountsService } from "./agent-accounts.ts";
import { Settings } from "./settings.ts";
import { History } from "./history.ts";
import { Hub } from "./hub.ts";
import { Preview } from "./preview.ts";
import { Push } from "./push.ts";
import { startServer } from "./server.ts";
import { Terminals } from "./terminals.ts";
import { Voice } from "./voice.ts";

const config = loadConfig();
const hub = new Hub(config.harnesses, new History(config.configDir), new Checkpoints(config.configDir), [config.configDir]);
const terminals = new Terminals();
const secrets = new Secrets(config.configDir);
setAgentEnv(() => secrets.env());
const tailscale = new Tailscale(config.configDir, config.port, config.previewPort || null);
const gitAccounts = new GitAccountsService();
const captures = new Captures(config.configDir, (key, capture) => hub.onCapture(key, capture));
hub.captures = captures;
const settings = new Settings(config.configDir);
hub.browserTools = () => settings.get().browserTools;
hub.defaults = () => settings.get();
hub.worktreesDir = join(config.configDir, "worktrees");
const agentAccounts = new AgentAccountsService();
void tailscale.init().catch((error) => console.error(`[tailscale] ${(error as Error).message}`));
const push = new Push(config.configDir, config.pushSubject);
const preview = config.previewPort ? new Preview(config.host, config.previewPort, config.port, config.configDir) : null;
const voice = config.voice ? new Voice(config.configDir, config.voice) : null;
hub.onAttention = ({ sessionId, kind, title, body }) => {
  void push.notify({ title, body, sessionId, tag: `${sessionId}:${kind}` });
};
const server = startServer(config, { hub, terminals, push, preview, voice, secrets, tailscale, gitAccounts, captures, agentAccounts, settings });

server.on("listening", () => {
  const base = `http://${config.host.includes(":") ? `[${config.host}]` : config.host}:${config.port}`;
  console.log(`MobiVibe gateway listening on ${base}`);
  for (const h of hub.harnessInfo()) {
    console.log(`  harness ${h.id.padEnd(10)} ${h.available ? "ready" : "not found on PATH"}`);
  }
  if (preview) console.log(`  live preview proxy on port ${preview.port}`);
  if (config.tokenSource === "generated") console.log(`  new access token saved to ${config.configDir}/token`);
  // The token goes in the URL fragment, which browsers never send to servers.
  console.log(`  open: ${base}/#token=${config.token}`);
  if (config.host === "127.0.0.1" || config.host === "localhost") {
    console.log(`  only this machine can connect. For your phone, run: tailscale serve --bg ${config.port}`);
    if (preview) console.log(`  and for previews: tailscale serve --bg --https=${preview.port} http://127.0.0.1:${preview.port}`);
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
  voice?.shutdown();
  tailscale.shutdown();
  gitAccounts.shutdown();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
