# Cloudflare Containers (and sandbox-shim) run linux/amd64; OrbStack/Docker Desktop run it via Rosetta locally.
FROM --platform=linux/amd64 node:24-trixie-slim

USER root

# Copy @cloudflare/sandbox 1.0.3 helper binary (must match installed package version)
COPY --from=docker.io/cloudflare/sandbox:1.0.3 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

# Core developer tools, git, ripgrep, sqlite3 (WAL checkpointing), tmux, and Chromium headless-shell runtime libs
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git jq procps ripgrep sqlite3 tmux \
    libnss3 libglib2.0-0t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 \
    libdbus-1-3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
    libxrandr2 libxkbcommon0 libgbm1 libasound2t64 libexpat1 \
  && rm -rf /var/lib/apt/lists/*

# Install coding agent CLIs in separate cache-cleaned layers for fast Cloudflare registry pushes
RUN npm install -g --no-audit --no-fund --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code \
  && rm -rf /root/.npm /tmp/*
RUN npm install -g --no-audit --no-fund --allow-scripts=@openai/codex @openai/codex \
  && rm -rf /root/.npm /tmp/*
RUN npm install -g --no-audit --no-fund --allow-scripts=opencode-ai opencode-ai \
  && rm -rf /root/.npm /tmp/*

# Install official Google Antigravity CLI (linux_amd64 matches container platform)
RUN URL="$(curl -fsSL "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json" | jq -r '.url')" \
  && curl -fsSL "$URL" | tar -xz -C /usr/local/bin \
  && chmod +x /usr/local/bin/antigravity \
  && ln -sf /usr/local/bin/antigravity /usr/local/bin/agy

# Install headless T3 Code server runtime externals (node-pty + fff-node prebuilds for linux-x64)
WORKDIR /opt/t3-server
COPY .t3-server-stage/package.json /opt/t3-server/package.json
RUN printf 'allow-scripts=node-pty\n' > /opt/t3-server/.npmrc \
  && npm install --omit=dev --no-audit --no-fund \
  && node -e "import('node-pty').then(() => console.log('node-pty ok')); import('@ff-labs/fff-node').then(() => console.log('fff-node ok')); import('playwright-core').then(() => console.log('playwright-core ok'));" \
  && rm -rf /root/.npm /tmp/*

# Copy bundled headless T3 Code server (apps/server/dist/*.mjs)
COPY .t3-server-stage/dist /opt/t3-server/dist
RUN chmod +x /opt/t3-server/dist/bin.mjs \
  && ln -sf /opt/t3-server/dist/bin.mjs /usr/local/bin/t3 \
  && node /opt/t3-server/dist/bin.mjs --version

# Hotbed-style zero-disk-secret git credential helper & gh CLI shim
COPY sandbox-bridge/git-credential-dockyard.sh /usr/local/bin/git-credential-dockyard
COPY sandbox-bridge/gh-shim.mjs /usr/local/bin/gh
RUN chmod +x /usr/local/bin/git-credential-dockyard /usr/local/bin/gh \
  && printf '[credential]\n\thelper =\n[credential "https://github.com"]\n\thelper = /usr/local/bin/git-credential-dockyard\n\tuseHttpPath = true\n[safe]\n\tdirectory = *\n' > /etc/gitconfig

# Parent directories only: child dirs (/workspace/<repo>, /var/lib/dockyard/t3, /var/lib/dockyard/state)
# are created at runtime so DirectoryBackup.restore() can atomically swap them in Docker and Cloudflare VMs.
RUN mkdir -p /workspace /var/lib/dockyard

WORKDIR /workspace
CMD ["sleep", "infinity"]
