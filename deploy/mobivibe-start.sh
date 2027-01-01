#!/bin/sh
# Prepares /home/mobivibe (a persistent volume) and starts the MobiVibe gateway as mobivibe.
# Runs as root. Settings come from the environment, all optional:
#   MOBIVIBE_TOKEN       access token (default: created on the first start, kept in the volume)
#   MOBIVIBE_TOKEN_HASH  or only its hash, sha256:<hex> (node gateway/src/hash-token.ts makes one)
#   MOBIVIBE_GIT_NAME    name and email for the agents' commits (optional)
#   MOBIVIBE_GIT_EMAIL
#   MOBIVIBE_PREVIEW_HOST / MOBIVIBE_PREVIEW_URL   where previews are reached (optional)
#   anything else (ANTHROPIC_API_KEY, OPENAI_API_KEY, GH_TOKEN, ...) reaches the agents.
set -eu

USER_NAME=mobivibe
HOME_DIR=/home/$USER_NAME
UID_GID=$(id -u $USER_NAME):$(id -g $USER_NAME)

mkdir -p "$HOME_DIR"
# A fresh volume belongs to root and is empty: give it to the user and add the usual dotfiles.
[ "$(stat -c %u "$HOME_DIR")" = "$(id -u $USER_NAME)" ] || chown "$UID_GID" "$HOME_DIR"
[ -e "$HOME_DIR/.bashrc" ] || cp -a /etc/skel-mobivibe/. "$HOME_DIR/"

as_user() { setpriv --reuid=$USER_NAME --regid=$USER_NAME --init-groups env HOME="$HOME_DIR" USER=$USER_NAME LOGNAME=$USER_NAME "$@"; }

as_user mkdir -p "$HOME_DIR/projects" "$HOME_DIR/.config/mobivibe" "$HOME_DIR/.ssh"
chmod 700 "$HOME_DIR/.ssh"

config="$HOME_DIR/.config/mobivibe/config.json"
[ -e "$config" ] || as_user sh -c "printf '{\n  \"defaultCwd\": \"%s\"\n}\n' '$HOME_DIR/projects' > '$config'"

# An SSH key for git: add the public key printed below to GitHub (or your git host).
if [ ! -e "$HOME_DIR/.ssh/id_ed25519" ]; then
  as_user ssh-keygen -q -t ed25519 -N "" -C "mobivibe@$(hostname)" -f "$HOME_DIR/.ssh/id_ed25519"
fi
echo "mobivibe-start: SSH public key for git: $(cat "$HOME_DIR/.ssh/id_ed25519.pub")"

if [ -n "${MOBIVIBE_GIT_NAME:-}" ]; then as_user git config --global user.name "$MOBIVIBE_GIT_NAME"; fi
if [ -n "${MOBIVIBE_GIT_EMAIL:-}" ]; then as_user git config --global user.email "$MOBIVIBE_GIT_EMAIL"; fi
as_user git config --global init.defaultBranch main >/dev/null 2>&1 || true

token_file="$HOME_DIR/.config/mobivibe/token"
# The link with the token is printed once, when the token is created: platforms keep logs where
# others may read them, so later starts don't repeat it.
if [ -n "${MOBIVIBE_TOKEN_HASH:-}" ]; then
  echo "mobivibe-start: open https://<your domain>/ and sign in with your token (MOBIVIBE_TOKEN_HASH is set)"
elif [ -z "${MOBIVIBE_TOKEN:-}" ] && [ ! -s "$token_file" ]; then
  as_user sh -c "umask 077 && head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > '$token_file' && echo >> '$token_file'"
  echo "mobivibe-start: open https://<your domain>/#token=$(cat "$token_file")"
  echo "mobivibe-start: (shown only this once; the token is in $token_file)"
else
  echo "mobivibe-start: open https://<your domain>/ and sign in with the token in $token_file (or MOBIVIBE_TOKEN)"
fi

# Previews of sites that bind to localhost only need a loopback interface.
ip link set lo up 2>/dev/null || true

cd "$HOME_DIR"
exec setpriv --reuid=$USER_NAME --regid=$USER_NAME --init-groups \
  env HOME="$HOME_DIR" USER=$USER_NAME LOGNAME=$USER_NAME SHELL=/bin/bash \
  PATH="$HOME_DIR/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  node /opt/mobivibe/gateway/src/index.ts
