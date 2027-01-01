# MobiVibe server: the gateway, the web client and the coding agents (omp, opencode) in one
# image. Deploy it as a normal app on any platform that builds a Dockerfile (containers or
# microVMs: port 8787, a volume at /home/mobivibe), or with Docker:
#
#   docker build -t mobivibe .
#   docker run -d -p 8787:8787 -p 8788:8788 -v mobivibe-home:/home/mobivibe \
#     -e ANTHROPIC_API_KEY=... mobivibe
#
# No settings needed: the first start creates the access token and prints the link to the
# log / console. Everything that should last (projects, sessions, agent logins, the token,
# SSH keys) lives in /home/mobivibe: put a volume there.
#
# Optional environment: ANTHROPIC_API_KEY, OPENAI_API_KEY, GH_TOKEN, ... (for the agents),
# MOBIVIBE_TOKEN (your own token), MOBIVIBE_GIT_NAME / MOBIVIBE_GIT_EMAIL (commit identity).

ARG NODE_IMAGE=node:26-trixie

# ---- build: dependencies (node-pty compiles here) and the web client ----
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY gateway/package.json gateway/
COPY web/package.json web/
COPY mobile/package.json mobile/
RUN npm ci --workspace gateway --workspace web --include-workspace-root --no-audit --no-fund
COPY shared shared
COPY gateway gateway
COPY web web
RUN npm run build -w web \
 && npm prune --omit=dev --workspace gateway --no-audit --no-fund

# ---- runtime: a full development machine for the agents ----
FROM ${NODE_IMAGE}
ARG OMP_REF=
ARG OPENCODE=1
ARG DEBIAN_FRONTEND=noninteractive

# iproute2: microVM platforms configure the guest network with `ip`.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget openssl git git-lfs openssh-client gnupg \
      build-essential python3 python3-venv python3-pip pkg-config \
      ripgrep fd-find jq less nano vim-tiny tmux procps psmisc lsof iproute2 iputils-ping \
      dnsutils unzip zip xz-utils sudo locales tzdata \
      # the agents' browser tools: screenshots and videos of the apps they build
      chromium ffmpeg fonts-liberation fonts-noto-color-emoji \
 && ln -s /usr/bin/fdfind /usr/local/bin/fd \
 && sed -i 's/^# *en_US.UTF-8/en_US.UTF-8/' /etc/locale.gen && locale-gen \
 # GitHub CLI, for `gh auth login` and pull requests from the agents
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
 && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
# Tailscale: the gateway runs its own tailscaled in userspace mode (Settings → Tailscale)
 && curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.noarmor.gpg -o /usr/share/keyrings/tailscale-archive-keyring.gpg \
 && curl -fsSL https://pkgs.tailscale.com/stable/debian/trixie.tailscale-keyring.list -o /etc/apt/sources.list.d/tailscale.list \
 && apt-get update && apt-get install -y --no-install-recommends gh tailscale \
 && rm -rf /var/lib/apt/lists/*

# Coding agents. omp's installer checks the binary's signed checksum.
RUN curl -fsSL https://omp.sh/install | PI_INSTALL_DIR=/usr/local/bin sh -s -- --binary ${OMP_REF:+--ref "$OMP_REF"} \
 && omp --version
# opencode's npm package carries a binary for every CPU variant: keep the one its install picked.
RUN if [ "$OPENCODE" = 1 ]; then \
      npm install -g --allow-scripts=@opencode/cli @opencode/cli --no-audit --no-fund \
   && cp "$(readlink -f /usr/local/bin/opencode)" /usr/local/lib/opencode.bin \
   && npm uninstall -g @opencode/cli && npm cache clean --force \
   && install -m 0755 /usr/local/lib/opencode.bin /usr/local/bin/opencode && rm /usr/local/lib/opencode.bin \
   && opencode --version; \
    fi

# The user the gateway and the agents run as. Inside the VM it may use sudo (to install
# packages): the VM is the boundary, not this user.
RUN userdel -r node 2>/dev/null; \
    useradd --create-home --uid 1000 --shell /bin/bash mobivibe \
 && echo "mobivibe ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/mobivibe && chmod 0440 /etc/sudoers.d/mobivibe \
 && cp -a /home/mobivibe /etc/skel-mobivibe

COPY --from=build /app /opt/mobivibe
COPY deploy/mobivibe-start.sh /usr/local/bin/mobivibe-start
RUN chmod 0755 /usr/local/bin/mobivibe-start

# Opened on a domain, previews are on a sibling name (code.example.com → code-preview.example.com): give the
# app both domains. Otherwise they're on port 8788.
ENV LANG=en_US.UTF-8 \
    MOBIVIBE_HOST=0.0.0.0 \
    MOBIVIBE_PORT=8787 \
    MOBIVIBE_PREVIEW_PORT=8788 \
    MOBIVIBE_PREVIEW_HOST=auto
EXPOSE 8787 8788
WORKDIR /home/mobivibe
# Starts as root to prepare the home volume, then runs the gateway as mobivibe.
CMD ["/usr/local/bin/mobivibe-start"]
