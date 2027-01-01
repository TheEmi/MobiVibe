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

For live previews (below), serve the preview port too:

```bash
tailscale serve --bg --https=8788 http://127.0.0.1:8788
```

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

### History, checkpoints and approvals

Every session is saved in `~/.config/mobivibe/sessions/`, so conversations survive gateway
restarts. The session list shows open sessions and your **History**, with search. Open any old
conversation to read it; **Reopen** continues it if the harness can reload it (omp can), and
**Continue in a new session** starts a fresh one in the same folder that gets the old
transcript as context.

Before and after every turn the gateway snapshots the session folder. The turn then shows a
card listing the files it changed: tap one for its diff, or **Undo turn** to put the folder
back as it was before. Undoing can itself be undone. Snapshots live in a separate git
repository under `~/.config/mobivibe/checkpoints/`: your own repository, index and branches
are never touched, folders without git work too, and `.gitignore` files apply. The home folder
itself isn't checkpointed (too big).

**Settings** (sidebar → Settings), in three tabs:

*Agents*
- *Agent keys*: API keys and tokens (`ANTHROPIC_API_KEY`, `GH_TOKEN`, ...) for the agents and
  terminals, stored in `~/.config/mobivibe/secrets.json` (readable only by the gateway's user)
  and never sent back to the app. Idle agents restart to pick them up; agents with open
  sessions offer a restart.
- *Sign in*: runs the agent's own sign-in (`omp login`, `opencode auth login`) in a terminal,
  with the provider list as a searchable list, a button for the sign-in page, and a box to paste
  back the address the browser ended on (the provider sends it to the server's `localhost`,
  which your phone can't reach: pasting it finishes the login).

- *Signed in*: what each agent is signed in to and which keys it sees, asked of the agents
  themselves (`omp usage`, `opencode auth list`), with omp's subscription limits (session and
  weekly windows, how much is used, when they reset).
- *Screenshots and videos*: when agents may use their browser tools: only when you ask (the
  default), when the agent thinks it helps, or never.

*Git*, all kept where git itself looks in the gateway user's home, so every agent and
terminal uses it:
- *Commit as*: `user.name` and `user.email` for the agents' commits.
- *GitHub*: signs in with the GitHub CLI's device flow (a code to enter on github.com, or a
  GitHub Enterprise server), then `gh auth setup-git`, so agents can clone private
  repositories, push and open pull requests over HTTPS. Several accounts are fine.
- *SSH key*: makes an ed25519 key on the server and shows its public half to add to GitHub,
  GitLab, Gitea or Forgejo. *Trust a server* adds a server's host key to `known_hosts` (showing
  its fingerprints to check), so a first clone over SSH doesn't stop at a question no one can
  answer.
- *Self-hosted servers*: an HTTPS access token per server, saved with git's `store`
  credential helper (`~/.git-credentials`) and never sent back to the app.

*Network*
- *Tailscale*: signs the server in to your tailnet (a sign-in link, or an auth key) and serves
  MobiVibe on `https://<name>.<tailnet>.ts.net` and previews on port 8788 there, with
  `tailscale serve`. It uses the machine's tailscaled if it has one (MobiVibe's user must be its
  operator: `sudo tailscale set --operator=$USER`); otherwise, as in the Docker image, the
  gateway runs its own in userspace mode, its state in `~/.config/mobivibe/tailscale`.

**Approvals** (in a session's ⚙ menu, or when starting one): *Ask me every time*, *Allow
reading and editing files in this folder*, or *Allow everything*. The middle one approves
reads, searches, edits and moves only when every file involved is inside the session folder,
symlinks followed, counting every path in the tool's input as well as the ones it reports. It
still asks for commands, deletes, web fetches, and files that run code later or hold credentials:
`.git/`, `.envrc`, shell startup files, `.ssh/`, `.env*`, keys, `package.json`, `*.config.js`
and other build and CI files, and the agents' own settings (`.claude/`, `.opencode/`,
`opencode.json`, `.mcp.json`, ...). In a session whose folder is your home folder or `/`, it asks
for everything. It only ever answers "allow once", never "always allow", so the harness doesn't
remember a permission MobiVibe can't see. Auto-approved requests still show in the transcript.

Approvals are a guardrail, not a sandbox, the same as in other coding agents: agents run as your
user, so an agent you let run commands can do anything you can. For real isolation, run the
agents in a VM or container (see below).

### Branches, reviews and pull requests

In a git repository, a session works **on its own branch** by default: the gateway makes a git
worktree for it under `~/.local/share/mobivibe/worktrees/`, on a branch named `mobivibe/<id>`, starting
from whatever branch your project folder has checked out. Your folder isn't touched and several
sessions can work on one repository at once. **Bring my uncommitted changes** (in New session)
copies your uncommitted work into the worktree. Files git ignores (`node_modules`, `.env`, build
output) aren't there, so the agent is told to install dependencies first. To have sessions work
right in the project folder instead, pick that in New session or make it the default in
**Settings → Git**. Folders that aren't git repositories always work in place.

The **Git** tab has these views:

- **Review**: everything the session changed, compared with the branch it started from. Tap a line
  to leave a comment, then **Send comments to the agent**. **Undo this** reverts one change (a
  hunk), and the arrow reverts a whole file. **Ask an agent to review** has a second agent (the same
  harness) read the diff and report bugs and risks. It can't change anything, and its findings show
  on the lines and in the chat. Turn on **Review each turn** in the session's settings, or by default
  in Settings → Git, to have it run after every turn that changes files.
- **Commit**: staging, commit, push.
- **History**: the log; tap a commit for its diff, or **Revert** it.
- **Branches**: branches with ahead/behind counts, pull, fetch, stash, and switching or creating
  branches (in sessions that work in place).
- **Finish…** (sessions on their own branch): **Squash** or **Merge** into the branch they started
  from, **Open a pull request**, **Keep the branch** or **Discard**. Merging only ever moves that
  branch forward: if it changed the same lines meanwhile, nothing happens and you can ask the agent
  to merge and resolve it. A pull request is opened with the GitHub CLI when it's signed in (see
  Settings → Git); its checks and comments show in the **Pull request** view, with buttons that send
  a failing check or a comment to the agent. For other hosts the branch is pushed and you open the
  request on the host's website.

Deleting a session removes its worktree and keeps its work, committed, on its branch. A branch with
nothing new on it is deleted too.

### Usage

The gauge in a session's header shows how full the model's context is; tap it for the tokens
the session's turns used (input, output, cache), the agent's cost estimate at API prices (which
isn't what you pay on a subscription), and the subscription limits the agent reports.

### Live preview

The **Preview** tab lists servers listening on the gateway's machine, those started in the
session's folder first, and shows one: the app the agent is building, on your phone. It goes
through the gateway's preview proxy on port 8788 (`previewPort`), a separate origin, so the
previewed app can't see your MobiVibe token, and dev-server hot reload works. A one-time link
from the gateway logs your browser in. In a browser the preview opens in the tab; the desktop
app opens it in its own window, the Android app in your browser.

**Share** (on a server, or on the open preview) makes a link for someone without MobiVibe: it
shows that one port, and nothing else, for an hour, a day or a week, and survives gateway
restarts. Active links are listed in the Preview tab, where *Turn off* cuts them off at once,
open connections included. A link shows only the program it was made for: if that server stops
and something else takes the port, the link says the app isn't running. Deleting the session
whose folder the server runs in turns its links off. The dev server itself is what they see, so share with people you
trust: a dev server may also serve your project's source files. The link only works where the
preview address is reachable: on a domain, anyone; on Tailscale, people in your tailnet.

### Screenshots, videos and app tests

Every session gives its agent two browser tools (an MCP server the gateway passes to the
harness, `gateway/src/browser-mcp.ts`): `browser_screenshot` and `browser_record`. The agent
opens the app it's building in a headless Chromium on the server (`http://localhost:<port>`),
runs steps (click, type, press, scroll, wait, and `expect` checks that fail the run), and gets
the screenshot back, with each step's result, console errors and failed requests, so it can see
and fix what it built. `browser_record` saves an MP4 of the run, paced to be watchable.

The agent gets a small copy of each screenshot (at most 1024 px, a JPEG: about 600–900 tokens);
the saved files keep full size. By default agents only use the tools when you ask (Settings →
Agents → Screenshots and videos), captures older than 30 days are deleted (the same place sets
how long they're kept, or forever), and the browser only opens pages on this machine (your dev
servers); other websites can be allowed there. Local files (`file://`) and cloud metadata
addresses are never opened.

Each capture shows up in the chat as a card: the screenshot or video, *Passed* or *Failed*, the
failing step, and the steps and console errors. Captures are kept in
`~/.config/mobivibe/captures/` and deleted with their session. Ask for it in your own words:
"check the sign-up form works on a phone and record it". The tools need Chromium and ffmpeg on
the server (the Docker image has both); `MOBIVIBE_CHROMIUM` picks a browser, `0` turns the tools
off.

### Dictation

The 🎤 button dictates a prompt with [TinyASR](https://huggingface.co/TelegramMessenger/TinyASR)
(Apache-2.0), which runs in the gateway: devices stream audio and get text back as you speak.
The first use downloads the engine and the English model (~35 MB, checked against pinned
SHA-256 hashes) into `~/.config/mobivibe/tinyasr/`. Recording needs HTTPS (or localhost).

### Develop

```bash
MOBIVIBE_MOCK=1 npm run dev
```

This starts the gateway with watch mode and the Vite dev server with hot reload; open the Vite
URL it prints. `MOBIVIBE_MOCK=1` adds a **Mock agent** harness that streams text, edits a file
with a diff, asks for permission and keeps a plan, so you can work on the UI without a model or
tokens. With `MOCK_AGENT_WRITES=1` it really writes its edit (for checkpoints), and
`MOCK_AGENT_STATE=<file>` keeps its sessions across restarts (for reopening). Solid 2's dev build prints reactivity diagnostics in the browser console: keep it clean.

```bash
npm run typecheck
```

## Deploying it as an app

The `Dockerfile` at the top of the repository builds the whole server: the gateway, the web
client and the agents (omp and opencode), plus git, the GitHub CLI and build tools for them.
It needs no settings: the first start creates the access token and prints the link.

**On an app platform** that builds Dockerfiles from a git repository (container or microVM
based), add it like any other app:
1. **Source:** this repository, branch `main`. The Dockerfile has the default name.
2. **Resources:** 2 CPUs and 4 GB of memory or more; health check path `/`.
3. **Volume:** one at `/home/mobivibe` (40 GB is plenty). Projects, sessions, agent logins,
   the token and the SSH key live there and survive redeploys.
4. **Networking:** HTTP port `8787`; two domains, `code.example.com` and
   `code-preview.example.com`, both on that port (previews need their own origin: opened on a
   domain, MobiVibe serves them on `<name>-preview.<rest of the domain>` by itself, a name that
   wildcard certificates (`*.example.com`) cover; `MOBIVIBE_PREVIEW_HOST` picks
   another). Or skip the domains and use
   Settings → Tailscale.
5. **Environment** (optional, as secrets): `ANTHROPIC_API_KEY` or other provider keys,
   `GH_TOKEN`, `MOBIVIBE_GIT_NAME` and `MOBIVIBE_GIT_EMAIL` for the agents' commits.
6. **Deploy.** The first start's log shows `open https://<your domain>/#token=...` and the SSH
   public key to add to your git host. Open the link on your phone. The link is shown only that
   once (logs are kept where others may read them); the token stays in
   `~/.config/mobivibe/token` in the volume.

Agents without an API key: sign in from MobiVibe's Terminal tab (`omp`, then `/login`).
Agents run as `mobivibe` with passwordless sudo inside the container or VM; clone projects
into `~/projects`. Packages installed with apt last until the next deploy; the home folder
stays.

**With Docker or Podman:**

```sh
docker build -t mobivibe .
docker run -d --name mobivibe -p 8787:8787 -p 8788:8788 -v mobivibe-home:/home/mobivibe \
  -e ANTHROPIC_API_KEY=... mobivibe
docker logs mobivibe      # the link with the token (first start only)
```

Then put HTTPS in front of it, e.g. `tailscale serve --bg 8787` and
`tailscale serve --bg --https=8788 http://127.0.0.1:8788` on the Docker host.

## Isolating the agents

Agents run as the user who runs the gateway. To contain them, run the whole gateway inside a
VM (a microVM such as Firecracker, Cloud Hypervisor, libkrun or Kata Containers works well):
install Node, git and your harnesses in it, share only your projects folder into it (virtiofs),
keep only the model credentials there, and either run Tailscale inside the VM or forward
ports 8787 and 8788 from it. The gateway, agents, terminal, checkpoints and previews then all
see the same files and processes, inside the VM.

A harness can also be any command that speaks ACP over stdio, such as
`"command": "ssh", "args": ["agent-vm", "omp", "acp"]`. But the Files, Git, Terminal and
Preview tabs would still run on the gateway's machine, so running everything inside the VM is
simpler.

## Configure

Environment variables: `MOBIVIBE_HOST`, `MOBIVIBE_PORT`, `MOBIVIBE_TOKEN`, `MOBIVIBE_TOKEN_HASH`,
`MOBIVIBE_CONFIG_DIR`, `MOBIVIBE_DATA_DIR` (worktrees), `MOBIVIBE_PREVIEW_PORT`, `MOBIVIBE_PREVIEW_URL`.

**Keeping the token off the machine.** Instead of the token, give the gateway only its SHA-256
hash: `MOBIVIBE_TOKEN_HASH=sha256:<hex>`, or a `~/.config/mobivibe/token` file holding that same
line. Then the plain token is in no file or environment on the server, where an agent could read
it; you sign in with the token you keep. `node gateway/src/hash-token.ts` makes a new token and
its hash (or `node gateway/src/hash-token.ts <token>` hashes one you have). Use a long random
token: the hash is quick to check, so it's only as strong as the token.

`~/.config/mobivibe/config.json` (all optional):

```json
{
  "host": "127.0.0.1",
  "port": 8787,
  "defaultCwd": "/home/me/Projects",
  "previewPort": 8788,
  "previewUrl": "https://box.tailnet.ts.net:8788",
  "voice": { "model": "en-ru-uk", "lang": "en" },
  "harnesses": [
    { "id": "omp", "name": "oh-my-pi", "command": "omp", "args": ["acp"] },
    { "id": "opencode", "name": "opencode", "command": "opencode", "args": ["acp"] }
  ]
}
```

Any command that speaks ACP over stdio works as a harness. A harness entry can also set `env`
for its process. `previewPort: 0` turns live preview off and `"voice": false` turns dictation
off. `previewUrl` is only needed when devices reach the preview proxy at an address the client
can't work out (it defaults to the gateway's host on `previewPort`). `voice.lang` can be `en`,
`ru` or `uk` with the default model.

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
| `gateway/src/history.ts` | Sessions and their event logs on disk |
| `gateway/src/versioning.ts` | Worktrees per session, reviews, finishing, pull requests, history and branches |
| `gateway/src/checkpoints.ts` | Folder snapshots around each turn, diffs, rewinds |
| `gateway/src/preview.ts` | Finds local dev servers; the preview proxy |
| `gateway/src/voice.ts` | Dictation: TinyASR download and streams (`voice-worker.ts` runs it) |
| `gateway/dev/mock-agent.ts` | Fake ACP agent for UI work |
| `web/src/lib/` | API client, WebSocket store, transcript reducer, platform layer (web / desktop / Android) |
| `web/src/components/` | UI |
| `desktop/` | TinyJS desktop app |
| `mobile/` | Capacitor Android app |

## What works

- Start sessions with any installed harness in any folder; resume saved sessions
- Every conversation saved and searchable; reopen it, or continue it in a new session
- Streaming replies (Markdown), thinking, tool calls with status and diffs, plans, context usage
- Permission requests answered from any device; Stop cancels the turn
- Model, thinking level and mode switching, from whatever the harness offers
- Attach images and text files to prompts (picker or paste)
- Files tab: browse and read the session's folder, Markdown rendered
- Git tab: review with line comments for the agent, undo per file or hunk, an agent reviewer,
  commit and push, history and revert, branches, pull, fetch, stash
- A branch (git worktree) per session; merge, squash, pull request, keep or discard it when done
- What each turn changed, with diffs, and undo per turn
- Auto-approve rules per session
- Preview tab: the app being built, through the gateway, with hot reload
- Dictation with TinyASR, run on the gateway
- Terminal tab: a real shell in the session's folder that keeps running when you leave,
  with Esc/Tab/Ctrl/arrow keys on phones
- Notifications: Web Push, native on desktop with action buttons, local on Android
- Several devices on one session at once; reconnects and catches up after the phone sleeps
- Installable PWA, desktop app, Android app

## Next

- A New project flow: templates, git init, AGENTS.md, first prompt
- Firebase Cloud Messaging, for Android notifications with the app closed
- iOS build (needs a Mac)
- Desktop and Android release signing and auto-update
