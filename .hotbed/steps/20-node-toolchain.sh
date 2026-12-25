#!/usr/bin/env bash
# hotbed: every-pull
set -euo pipefail

# Install the Node.js and pnpm versions pinned in package.json into workspace-local
# XDG_DATA_HOME / HOTBED_BIN so every hotbed run has them on PATH.
node_v="$(jq -r '.engines.node // empty' package.json)"
node_v="${node_v#v}"
if [ -z "$node_v" ]; then
  echo "package.json is missing engines.node" >&2
  exit 1
fi

pm="$(jq -r '.packageManager // empty' package.json)"
case "$pm" in
  pnpm@*)
    pnpm_v="${pm#pnpm@}"
    pnpm_v="${pnpm_v%%+*}"
    ;;
  *)
    echo "expected pnpm@<version> in package.json packageManager, got: $pm" >&2
    exit 1
    ;;
esac

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  *)
    echo "unsupported os: $(uname -s)" >&2
    exit 1
    ;;
esac

case "$(uname -m)" in
  x86_64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *)
    echo "unsupported arch: $(uname -m)" >&2
    exit 1
    ;;
esac

data_home="${XDG_DATA_HOME:?XDG_DATA_HOME must be set}"
bin_dir="${HOTBED_BIN:?HOTBED_BIN must be set}"
mkdir -p "$data_home" "$bin_dir"

node_dir="$data_home/node-v${node_v}-${os}-${arch}"
if [ ! -x "$node_dir/bin/node" ]; then
  rm -rf "${node_dir}.part"
  mkdir -p "${node_dir}.part"
  curl -fsSL --retry 3 "https://nodejs.org/dist/v${node_v}/node-v${node_v}-${os}-${arch}.tar.xz" \
    | tar -xJ -C "${node_dir}.part" --strip-components=1
  rm -rf "$node_dir"
  mv "${node_dir}.part" "$node_dir"
fi

for stale in "$data_home"/node-v*-"${os}-${arch}"; do
  if [ "$stale" != "$node_dir" ] && [ -e "$stale" ]; then
    rm -rf "$stale"
  fi
done

for tool in node npm npx; do
  if [ -x "$node_dir/bin/$tool" ]; then
    ln -sf "$node_dir/bin/$tool" "$bin_dir/$tool"
  fi
done

export PATH="$bin_dir:$PATH"

pnpm_dir="$data_home/pnpm-v${pnpm_v}"
if [ ! -x "$pnpm_dir/node_modules/.bin/pnpm" ]; then
  rm -rf "${pnpm_dir}.part"
  mkdir -p "${pnpm_dir}.part"
  npm install --no-audit --no-fund --silent --prefix "${pnpm_dir}.part" "pnpm@${pnpm_v}"
  rm -rf "$pnpm_dir"
  mv "${pnpm_dir}.part" "$pnpm_dir"
fi

for stale in "$data_home"/pnpm-v*; do
  if [ "$stale" != "$pnpm_dir" ] && [ -e "$stale" ]; then
    rm -rf "$stale"
  fi
done

for tool in pnpm pnpx; do
  if [ -x "$pnpm_dir/node_modules/.bin/$tool" ]; then
    ln -sf "$pnpm_dir/node_modules/.bin/$tool" "$bin_dir/$tool"
  fi
done

node --version
pnpm --version
