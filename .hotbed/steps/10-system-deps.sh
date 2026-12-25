#!/usr/bin/env bash
set -euo pipefail

# e2fsprogs makes the disk that d7mini runs the server from; the others build the browser secret
# helper (matches .github/workflows/ci.yml).
if [ "$(uname -s)" != "Linux" ] || ! command -v apt-get >/dev/null 2>&1; then
  exit 0
fi

missing=()
for pkg in e2fsprogs libsecret-1-dev pkg-config; do
  if ! dpkg -s "$pkg" >/dev/null 2>&1; then
    missing+=("$pkg")
  fi
done

if [ "${#missing[@]}" -gt 0 ]; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${missing[@]}"
fi
