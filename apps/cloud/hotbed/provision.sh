#!/usr/bin/env bash
# Root provisioning script for running Dockyard 7 thread sandboxes on a Hotbed VM fleet.
# Mirrors apps/cloud/Dockerfile (Debian trixie-slim) and is idempotent so incremental
# refreshes (e.g. updating /opt/t3-server) complete in seconds.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

ARCH="$(dpkg --print-architecture)"
case "$ARCH" in
  amd64) AGY_ARCH="linux_amd64"; NODE_ARCH="x64" ;;
  arm64) AGY_ARCH="linux_arm64"; NODE_ARCH="arm64" ;;
  *) echo "Unsupported architecture: $ARCH" >&2; exit 1 ;;
esac

# Core tools, ripgrep, sqlite3, tmux, and headless Chromium runtime libraries
if ! command -v rg >/dev/null 2>&1 || ! command -v sqlite3 >/dev/null 2>&1 || ! command -v tmux >/dev/null 2>&1 || ! dpkg -s libgbm1 >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends \
    bash ca-certificates curl git jq procps ripgrep sqlite3 tmux xz-utils \
    libnss3 libglib2.0-0t64 libatk1.0-0t64 libatk-bridge2.0-0t64 libatspi2.0-0t64 \
    libdbus-1-3 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 \
    libxrandr2 libxkbcommon0 libgbm1 libasound2t64 libexpat1
  rm -rf /var/lib/apt/lists/*
fi

# Install Node.js 24 LTS if missing or older than v24
if ! command -v node >/dev/null 2>&1 || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 24 ]; then
  NODE_VER="$(curl -fsSL https://nodejs.org/dist/index.json | jq -r '[.[] | select(.version | startswith("v24."))][0].version')"
  curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-linux-${NODE_ARCH}.tar.xz" \
    | tar -xJ --strip-components=1 -C /usr/local
fi

# Coding agent CLIs
if [ "${FORCE_CLI_UPGRADE:-0}" = "1" ] || ! command -v claude >/dev/null 2>&1; then
  npm install -g --no-audit --no-fund --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code
fi
if [ "${FORCE_CLI_UPGRADE:-0}" = "1" ] || ! command -v codex >/dev/null 2>&1; then
  npm install -g --no-audit --no-fund --allow-scripts=@openai/codex @openai/codex
fi
if [ "${FORCE_CLI_UPGRADE:-0}" = "1" ] || ! command -v opencode >/dev/null 2>&1; then
  npm install -g --no-audit --no-fund --allow-scripts=opencode-ai opencode-ai
fi
rm -rf /root/.npm

# Official Google Antigravity CLI
if [ "${FORCE_CLI_UPGRADE:-0}" = "1" ] || ! command -v antigravity >/dev/null 2>&1; then
  AGY_URL="$(curl -fsSL "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${AGY_ARCH}.json" | jq -r '.url')"
  curl -fsSL "$AGY_URL" | tar -xz -C /usr/local/bin
  chmod +x /usr/local/bin/antigravity
  ln -sf /usr/local/bin/antigravity /usr/local/bin/agy
fi

# Headless T3 Code server staged from local tarball (/tmp/dockyard-t3-server.tar.gz)
# or remote URL (DOCKYARD_T3_TARBALL_URL).
T3_TARBALL=""
if [ -f /tmp/dockyard-t3-server.tar.gz ]; then
  T3_TARBALL="/tmp/dockyard-t3-server.tar.gz"
elif [ -n "${DOCKYARD_T3_TARBALL_URL:-}" ]; then
  T3_TARBALL="/tmp/dockyard-t3-server-download.tar.gz"
  curl -fsSL "$DOCKYARD_T3_TARBALL_URL" -o "$T3_TARBALL"
fi

if [ -n "$T3_TARBALL" ]; then
  mkdir -p /opt/t3-server
  OLD_PKG_HASH=""
  if [ -f /opt/t3-server/package.json ]; then
    OLD_PKG_HASH="$(sha256sum /opt/t3-server/package.json | awk '{print $1}')"
  fi
  rm -rf /opt/t3-server/dist
  tar -xzf "$T3_TARBALL" -C /opt/t3-server
  NEW_PKG_HASH="$(sha256sum /opt/t3-server/package.json | awk '{print $1}')"
  if [ ! -d /opt/t3-server/node_modules ] || [ "$OLD_PKG_HASH" != "$NEW_PKG_HASH" ]; then
    printf 'allow-scripts=node-pty\n' > /opt/t3-server/.npmrc
    (cd /opt/t3-server && npm install --omit=dev --no-audit --no-fund)
    rm -rf /root/.npm
  fi
  chmod +x /opt/t3-server/dist/bin.mjs
  ln -sf /opt/t3-server/dist/bin.mjs /usr/local/bin/t3
  (cd /opt/t3-server && node -e "import('node-pty').then(() => console.log('node-pty ok')); import('@ff-labs/fff-node').then(() => console.log('fff-node ok')); import('playwright-core').then(() => console.log('playwright-core ok'));")
  node /opt/t3-server/dist/bin.mjs --version
fi

# Dockyard zero-disk-secret bridge shims (preserve Hotbed's native /usr/bin/gh if present)
if [ -f /tmp/git-credential-dockyard.sh ]; then
  install -m 0755 /tmp/git-credential-dockyard.sh /usr/local/bin/git-credential-dockyard
fi
if [ -f /tmp/gh-shim.mjs ] && [ ! -x /usr/bin/gh ]; then
  install -m 0755 /tmp/gh-shim.mjs /usr/local/bin/gh
fi

# Dockyard zero-disk-secret git credential helper config (don't clobber Hotbed's own helper)
if [ ! -f /etc/gitconfig ] || ! grep -q "helper" /etc/gitconfig 2>/dev/null; then
  cat >/etc/gitconfig <<'EOF'
[credential]
	helper =
[credential "https://github.com"]
	helper = /usr/local/bin/git-credential-dockyard
	useHttpPath = true
[safe]
	directory = *
EOF
elif ! grep -q "directory = \*" /etc/gitconfig 2>/dev/null; then
  printf '\n[safe]\n\tdirectory = *\n' >>/etc/gitconfig
fi

# Workspace & Dockyard state dirs owned by the Hotbed build user
HOTBED_USER="${HOTBED_USER:-hotbed}"
mkdir -p /workspace /var/lib/dockyard
if id "$HOTBED_USER" >/dev/null 2>&1; then
  chown -R "${HOTBED_USER}:${HOTBED_USER}" /workspace /var/lib/dockyard
fi

# Clean staging temp files before base capture
rm -f /tmp/dockyard-t3-server.tar.gz /tmp/dockyard-t3-server-download.tar.gz \
  /tmp/git-credential-dockyard.sh /tmp/gh-shim.mjs /tmp/dockyard-provision.sh

echo "dockyard7 provision complete: node=$(node -v) t3=$(node /opt/t3-server/dist/bin.mjs --version) claude=$(claude --version 2>&1 | head -n1) codex=$(codex --version 2>&1 | head -n1) opencode=$(opencode --version 2>&1 | head -n1) agy=$(agy --version 2>&1 | head -n1)"
