#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

# Pre-install test runtimes (Playwright Chromium shell + Electron) and native/resource-monitor
# so tests run without downloading or compiling from scratch.
bin_dir="${HOTBED_BIN:?HOTBED_BIN must be set}"
state_dir="${XDG_STATE_HOME:?XDG_STATE_HOME must be set}"
mkdir -p "$bin_dir" "$state_dir"
export PATH="$bin_dir:$PATH"

# Playwright Chromium headless shell for apps/web browser tests and apps/server Playwright tests.
pw_stamp="$state_dir/d7-playwright-chromium.version"
pw_versions="$(
  node -e '
    const fs = require("node:fs");
    const out = [];
    for (const p of [
      "apps/web/node_modules/playwright/package.json",
      "apps/server/node_modules/playwright-core/package.json",
    ]) {
      if (fs.existsSync(p)) out.push(`${p}=${JSON.parse(fs.readFileSync(p, "utf8")).version}`);
    }
    process.stdout.write(out.join("\n"));
  '
)"
pw_cached=""
if [ -f "$pw_stamp" ]; then
  pw_cached="$(cat "$pw_stamp")"
fi
if [ -n "${PLAYWRIGHT_BROWSERS_PATH:-}" ]; then
  pw_cache_dir="$PLAYWRIGHT_BROWSERS_PATH"
elif [ "$(uname -s)" = "Darwin" ]; then
  pw_cache_dir="$HOME/Library/Caches/ms-playwright"
else
  pw_cache_dir="${XDG_CACHE_HOME:?XDG_CACHE_HOME must be set}/ms-playwright"
fi
has_shell=0
if [ -d "$pw_cache_dir" ] && compgen -G "$pw_cache_dir/chromium_headless_shell-*" >/dev/null; then
  has_shell=1
fi

pw_deps_stamp="$state_dir/d7-playwright-deps"
if [ "$(uname -s)" = "Linux" ] && command -v sudo >/dev/null 2>&1 && [ ! -f "$pw_deps_stamp" ] && [ -f apps/web/node_modules/playwright/cli.js ]; then
  sudo env PATH="$PATH" node apps/web/node_modules/playwright/cli.js install-deps chromium
  touch "$pw_deps_stamp"
fi

if [ "$pw_versions" != "$pw_cached" ] || [ "$has_shell" -eq 0 ]; then
  if [ -f apps/web/node_modules/playwright/cli.js ]; then
    node apps/web/node_modules/playwright/cli.js install --only-shell chromium
  fi
  if [ -f apps/server/node_modules/playwright-core/cli.js ]; then
    web_ver="$(node -p "require('./apps/web/node_modules/playwright/package.json').version" 2>/dev/null || true)"
    srv_ver="$(node -p "require('./apps/server/node_modules/playwright-core/package.json').version" 2>/dev/null || true)"
    if [ "$srv_ver" != "$web_ver" ]; then
      node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium
    fi
  fi
  printf '%s\n' "$pw_versions" > "$pw_stamp"
fi

# Electron runtime for apps/desktop tests (ensure-electron-runtime skips when already installed).
if [ -f apps/desktop/scripts/ensure-electron-runtime.mjs ]; then
  node apps/desktop/scripts/ensure-electron-runtime.mjs
fi

# Native resource monitor binary (Cargo is pre-installed in the Hotbed VM image).
if command -v cargo >/dev/null 2>&1 && [ -f native/resource-monitor/Cargo.toml ]; then
  rm_stamp="$state_dir/d7-resource-monitor.sha256"
  rm_hash="$(
    git ls-files -z '.cargo/config.toml' 'native/resource-monitor' \
      | RUSTC_VER="$(rustc --version)" node -e '
        const crypto = require("node:crypto");
        const fs = require("node:fs");
        const hash = crypto.createHash("sha256");
        hash.update(`${process.env.RUSTC_VER}\0${process.platform}\0${process.arch}\0`);
        const files = [...new Set(fs.readFileSync(0, "utf8").split("\0").filter(Boolean))].sort();
        for (const file of files) {
          hash.update(`${file}\0`);
          if (fs.existsSync(file) && fs.statSync(file).isFile()) {
            hash.update(fs.readFileSync(file));
          }
          hash.update("\0");
        }
        process.stdout.write(hash.digest("hex"));
      '
  )"
  rm_cached=""
  if [ -f "$rm_stamp" ]; then
    rm_cached="$(cat "$rm_stamp")"
  fi
  if [ "$rm_hash" != "$rm_cached" ] || [ ! -x native/resource-monitor/target/release/t3-resource-monitor ]; then
    cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml
    printf '%s\n' "$rm_hash" > "$rm_stamp"
  fi
fi
