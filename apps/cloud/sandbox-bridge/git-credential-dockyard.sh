#!/bin/sh
# Hotbed-style zero-disk-secret git-credential helper for Dockyard 7 sandboxes.
# Invoked by git via /etc/gitconfig; reads git key=value attributes on stdin,
# posts them to the Worker sandbox broker, and prints credentials to stdout.
case "${1:-}" in
  get)   path="/_sandbox-broker/git-credential" ;;
  erase) exit 0 ;;
  *)     exit 0 ;;
esac

if [ -f /tmp/dockyard-broker.env ]; then
  # Always load freshest broker lease written by SandboxVmDO
  . /tmp/dockyard-broker.env
fi

if [ -z "${DOCKYARD_BROKER_URL:-}" ] || [ -z "${DOCKYARD_BROKER_TOKEN:-}" ]; then
  exit 1
fi

out=$(curl -sS -w '\n%{http_code}' \
  -H "Authorization: Bearer ${DOCKYARD_BROKER_TOKEN}" \
  -H "Content-Type: text/plain" \
  --data-binary @- \
  "${DOCKYARD_BROKER_URL}${path}") || exit 1

nl='
'
code=${out##*"$nl"}
body=${out%"$nl"*}

if [ "$code" = "200" ]; then
  printf '%s\n' "$body"
  exit 0
fi
if [ "$code" = "204" ]; then
  exit 0
fi

printf '%s\n' "$body" >&2
exit 1
