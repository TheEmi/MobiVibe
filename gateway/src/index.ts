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
// Old screenshots and videos go after Settings → Agents → "Keep screenshots and videos" days.
const sweepCaptures = () => {
  try {
    const removed = captures.sweep(settings.get().captureDays);
    if (removed) console.log(`captures: deleted ${removed} older than ${settings.get().captureDays} days`);
  } catch (error) {
    console.error(`captures: ${(error as Error).message}`);
  }
};
sweepCaptures();
setInterval(sweepCaptures, 6 * 3600_000).unref();
hub.browserTools = () => settings.get().browserTools;
hub.browserSites = () => settings.get().browserSites;
hub.defaults = () => settings.get();
hub.worktreesDir = join(config.dataDir, "worktrees");
hub.onGone = ({ sessionId, cwd, deleted }) => {
  terminals.close(sessionId);
  if (deleted) preview?.revokeSharesIn(cwd);
};
// Worktrees used to live in the config folder, where "allow editing" never applied.
void hub.moveWorktrees(join(config.configDir, "worktrees")).catch((error) => console.error(`worktrees: ${(error as Error).message}`));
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
  // The token goes in the URL fragment, which browsers never send to servers. Only to a terminal:
  // logs (a service manager's, an app platform's) keep it where others may read it.
  // (Once, when it's created, it's printed anyway: there may be no other way to see it.)
  if (config.token && (process.stdout.isTTY || config.tokenSource === "generated")) console.log(`  open: ${base}/#token=${config.token}`);
  else if (config.tokenSource === "env-hash" || config.tokenSource === "file-hash") console.log(`  open ${base} and sign in with your token (only its hash is configured)`);
  else console.log(`  open ${base} and sign in with the token in ${config.tokenSource === "env" ? "MOBIVIBE_TOKEN" : `${config.configDir}/token`}`);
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
