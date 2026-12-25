#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

# Pre-warm the pnpm store and workspace node_modules when lockfile/manifests/patches change,
# and expose Vite+ (vp/vpr/vpx) on HOTBED_BIN.
bin_dir="${HOTBED_BIN:?HOTBED_BIN must be set}"
state_dir="${XDG_STATE_HOME:?XDG_STATE_HOME must be set}"
mkdir -p "$bin_dir" "$state_dir"

export PATH="$bin_dir:$PATH"

hash_inputs() {
  git ls-files -z \
    'package.json' \
    'pnpm-lock.yaml' \
    'pnpm-workspace.yaml' \
    '.pnpmfile.cjs' \
    '.npmrc' \
    'patches' \
    'apps/*/deps' \
    ':(glob)**/package.json' \
    ':(exclude).repos/**' \
    ':(exclude)examples/**' \
    | node -e '
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const hash = crypto.createHash("sha256");
      hash.update(`${process.version}\0${process.env.PNPM_VER}\0${process.platform}\0${process.arch}\0`);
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
}

export PNPM_VER="$(pnpm -v)"
stamp_file="$state_dir/d7-pnpm-install.sha256"
current_hash="$(hash_inputs)"
installed_hash=""
if [ -f "$stamp_file" ]; then
  installed_hash="$(cat "$stamp_file")"
fi

if [ "$current_hash" != "$installed_hash" ] || [ ! -f node_modules/.modules.yaml ] || [ ! -x node_modules/.bin/vp ]; then
  pnpm install --frozen-lockfile --prefer-offline
  printf '%s\n' "$current_hash" > "$stamp_file"
fi

repo_root="$(pwd -P)"
for tool in vp vpr vpx; do
  if [ -x "$repo_root/node_modules/.bin/$tool" ]; then
    ln -sf "$repo_root/node_modules/.bin/$tool" "$bin_dir/$tool"
  fi
done

vp --version
