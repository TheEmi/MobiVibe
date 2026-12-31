# MobiVibe

Vibe code from your phone or any computer, with coding agents running on your own server.

```
 Phone (PWA) / Browser / PC          one Solid 2 web client
            │  HTTPS + WebSocket (behind Tailscale; never expose it publicly)
            ▼
 ┌──────────── your server ────────────┐
 │  gateway (Node)                     │
 │   ├─ token auth                     │
 │   ├─ sessions survive disconnects;  │
 │   │  clients resume where they left │
 │   └─ ACP over stdio ──► omp acp     │  ◄── runs in your project folder,
 │                      ├► opencode acp│      with the server's tools
 │                      └► (any ACP agent)
 └─────────────────────────────────────┘
```

The gateway speaks the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) to the
harnesses, so any agent with ACP support plugs in: oh-my-pi (`omp acp`), opencode
(`opencode acp`), Gemini CLI, and Claude Code or Codex through their ACP adapters.

## Run it

Requires Node 24 or newer (the gateway runs TypeScript directly, with no build step).

```bash
npm install
npm run build      # build the web client into web/dist
npm start          # start the gateway on 127.0.0.1:8787
```

The gateway prints a link like `http://127.0.0.1:8787/#token=…`. Opening it signs you in.
The token is saved in `~/.config/mobivibe/token`.

Your harness needs a model first, for example `omp login`.

### From your phone

The gateway listens only on localhost by default. The simplest safe way to reach it is
[Tailscale](https://tailscale.com):

```bash
tailscale serve --bg 8787
```

This serves the gateway over HTTPS at `https://<machine>.<tailnet>.ts.net` to your own devices
only. Open that address on your phone, sign in with the token, and use **Add to Home Screen** to
install it as an app.

> **Security:** whoever holds the token can run any command on the server as your user,
> because the agents can. Keep the gateway behind Tailscale or WireGuard, don't put it on the
> public internet, and consider running it as a separate user or in a container.

### Develop

```bash
MOBIVIBE_MOCK=1 npm run dev
```

This starts the gateway with watch mode and the Vite dev server with hot reload; open the Vite
URL it prints. `MOBIVIBE_MOCK=1` adds a **Mock agent** harness that streams text, edits a file
with a diff, asks for permission and keeps a plan, so you can work on the UI without a model or
tokens. Solid 2's dev build prints reactivity diagnostics in the browser console: keep it clean.

```bash
npm run typecheck
```

## Configure

Environment variables: `MOBIVIBE_HOST`, `MOBIVIBE_PORT`, `MOBIVIBE_TOKEN`, `MOBIVIBE_CONFIG_DIR`.

`~/.config/mobivibe/config.json` (all optional):

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "defaultCwd": "/home/me/Projects",
  "harnesses": [
    { "id": "omp", "name": "oh-my-pi", "command": "omp", "args": ["acp"] },
    { "id": "opencode", "name": "opencode", "command": "opencode", "args": ["acp"] }
  ]
}
```

Any command that speaks ACP over stdio works as a harness. A harness entry can also set `env`
for its process.

## Layout

| Path | What |
|---|---|
| `shared/protocol.ts` | Wire protocol between the gateway and clients |
| `gateway/src/harness.ts` | Starts an ACP agent process and talks to it |
| `gateway/src/hub.ts` | Sessions, event logs, permission requests, fan-out to clients |
| `gateway/src/server.ts` | REST API, WebSocket, static files, auth |
| `gateway/dev/mock-agent.ts` | Fake ACP agent for UI work |
| `web/src/lib/` | API client, WebSocket store, transcript reducer |
| `web/src/components/` | UI |

## What works

- Start sessions with any installed harness in any folder; resume saved sessions
- Streaming replies (Markdown), thinking, tool calls with status and diffs, plans, context usage
- Permission requests answered from any device; Stop cancels the turn
- Slash-command suggestions from the agent
- Several devices on one session at once; reconnects and catches up after the phone sleeps
- Installable PWA; mobile and desktop layouts

## Next

- File browser and git diff/commit view
- A real terminal (xterm.js over the WebSocket)
- Image and file attachments in prompts
- Model and mode switching (ACP config options)
- Native wrappers: Capacitor for Android and iOS, Tauri for desktop
- Push notifications when the agent finishes or needs permission
