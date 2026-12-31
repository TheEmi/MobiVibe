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
npm 11 asks before running install scripts; `node-pty` (the terminal) ships prebuilt
binaries, so it works without them.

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

### Notifications

Turn on **Notify me** at the bottom of the session list. The gateway then sends a Web Push
when an agent finishes, fails or needs permission, unless one of your devices has that
session on screen. Web Push needs HTTPS (Tailscale serve gives you that); on iPhone it works
only for the app added to the Home Screen. Push keys live in `~/.config/mobivibe/vapid.json`.

## Desktop app (TinyJS)

`desktop/` wraps the same client in a [TinyJS](https://tinyjs.app) app: a ~12 MB native
window (WebKitGTK on Linux, WebView2 on Windows, WebKit on macOS) with

- a tray icon showing how many sessions wait for you, and close-to-tray
- **Ctrl+Alt+M** (Cmd+Alt+M on macOS) to bring it up from anywhere
- native notifications, with **Allow / Reject** buttons right on permission requests

```bash
curl -fsSL https://tinyjs.app/install | sh   # once
cd desktop
tinyjs dev       # run with hot reload
tinyjs build     # dist/mobivibe (Linux), .exe on Windows, .app on macOS: build on each OS
tinyjs test      # drives the real app; needs a gateway with the mock agent on port 8799
```

Enter your gateway's URL and token on first start. TinyJS builds for the OS it runs on, so
build the Windows and macOS versions on those systems or in CI.

## Android app (Capacitor)

`mobile/` packages the same client as an Android app (`dev.mobivibe.app`).

```bash
npm run build:android    # → mobile/android/app/build/outputs/apk/debug/app-debug.apk
npm run run:android -w mobile   # build and start it on a connected phone or emulator
```

Needs the Android SDK (`ANDROID_HOME`, or `~/Android/Sdk`). Gradle downloads the JDK 21
toolchain it needs into `~/.gradle/jdks` if you don't have one. Regenerate icons with
`mobile/scripts/make-icons.sh`.

The app may connect to `http://` gateways, for addresses on Tailscale or WireGuard, which
encrypt traffic themselves. Use `https://` anywhere else.

Notifications arrive while Android keeps the app running in the background. Notifications
with the app fully closed would need Firebase Cloud Messaging, which isn't set up.
iOS needs a Mac with Xcode: `npx cap add ios` in `mobile/`.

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
| `gateway/src/workspace.ts` | Files and git inside a session's folder |
| `gateway/src/terminals.ts` | One shell per session (node-pty), with replay on reconnect |
| `gateway/src/push.ts` | Web Push keys, subscriptions, sending |
| `gateway/dev/mock-agent.ts` | Fake ACP agent for UI work |
| `web/src/lib/` | API client, WebSocket store, transcript reducer, platform layer (web / desktop / Android) |
| `web/src/components/` | UI |
| `desktop/` | TinyJS desktop app |
| `mobile/` | Capacitor Android app |

## What works

- Start sessions with any installed harness in any folder; resume saved sessions
- Streaming replies (Markdown), thinking, tool calls with status and diffs, plans, context usage
- Permission requests answered from any device; Stop cancels the turn
- Model, thinking level and mode switching, from whatever the harness offers
- Attach images and text files to prompts (picker or paste)
- Files tab: browse and read the session's folder, Markdown rendered
- Git tab: changes, diffs, stage/unstage, commit, push
- Terminal tab: a real shell in the session's folder that keeps running when you leave,
  with Esc/Tab/Ctrl/arrow keys on phones
- Notifications: Web Push, native on desktop with action buttons, local on Android
- Several devices on one session at once; reconnects and catches up after the phone sleeps
- Installable PWA, desktop app, Android app

## Next

- Firebase Cloud Messaging, for Android notifications with the app closed
- iOS build (needs a Mac)
- Desktop and Android release signing and auto-update
