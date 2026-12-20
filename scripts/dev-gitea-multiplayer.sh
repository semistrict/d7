#!/usr/bin/env bash
set -euo pipefail

CONTAINER_NAME="d7-dev-gitea"
VOLUME_NAME="d7-dev-gitea-data"
GITEA_IMAGE="${GITEA_IMAGE:-gitea/gitea:1.23}"
GITEA_PORT="${GITEA_PORT:-3000}"
REDIRECT_URI="${D7_OAUTH_REDIRECT_URI:-http://localhost:8787/api/auth/callback}"
DEV_PASSWORD="password123"
ORG_LOGIN="acme"
ORG_FULL_NAME="Acme Labs"
REPO_NAME="demo-app"
DEMO_BRANCH="feat/multiplayer-demo"
OAUTH_APP_NAME="Dockyard 7 Dev"
OAUTH_CACHE_PATH="/data/gitea/d7-oauth-app.json"

RESET=false
WRITE_DEV_VARS=false

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Bootstraps a lightweight local Gitea Docker instance and idempotently seeds
multi-user accounts, an organization, teams, a demo repository, and an OAuth2
application for testing Dockyard 7 collaborative multiplayer flows.

Options:
  --reset                Remove existing container & volume and start fresh
  --write-dev-vars       Write untracked apps/cloud/.dev.vars.gitea with credentials
  --port <port>          Host port on 127.0.0.1 (default: 3000)
  --redirect-uri <uri>   OAuth2 callback URI (default: http://localhost:8787/api/auth/callback)
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --reset)
      RESET=true
      shift
      ;;
    --write-dev-vars)
      WRITE_DEV_VARS=true
      shift
      ;;
    --port)
      GITEA_PORT="${2:?--port requires a value}"
      shift 2
      ;;
    --redirect-uri)
      REDIRECT_URI="${2:?--redirect-uri requires a value}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

for cmd in docker curl node; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command '$cmd' not found in PATH." >&2
    exit 1
  fi
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
GITEA_URL="http://127.0.0.1:${GITEA_PORT}"
API_BASE="${GITEA_URL}/api/v1"

if [[ "$RESET" == "true" ]]; then
  echo "Resetting ${CONTAINER_NAME} and ${VOLUME_NAME}..."
  docker rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
  docker volume rm -f "$VOLUME_NAME" >/dev/null 2>&1 || true
fi

if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  if [[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER_NAME")" != "true" ]]; then
    echo "Starting existing container ${CONTAINER_NAME}..."
    docker start "$CONTAINER_NAME" >/dev/null
  else
    echo "Container ${CONTAINER_NAME} is already running."
  fi
else
  echo "Creating Gitea container ${CONTAINER_NAME} (${GITEA_IMAGE}) on ${GITEA_URL}..."
  docker volume create "$VOLUME_NAME" >/dev/null
  docker run -d \
    --name "$CONTAINER_NAME" \
    -p "127.0.0.1:${GITEA_PORT}:3000" \
    -v "${VOLUME_NAME}:/data" \
    -e USER_UID=1000 \
    -e USER_GID=1000 \
    -e GITEA__database__DB_TYPE=sqlite3 \
    -e GITEA__security__INSTALL_LOCK=true \
    -e GITEA__security__ALLOWED_DOMAINS=localhost,127.0.0.1 \
    -e GITEA__security__LOCAL_NETWORK_ALLOWLIST=127.0.0.1,localhost \
    -e GITEA__server__DOMAIN=127.0.0.1 \
    -e GITEA__server__HTTP_PORT=3000 \
    -e "GITEA__server__ROOT_URL=${GITEA_URL}/" \
    -e GITEA__server__DISABLE_SSH=true \
    -e GITEA__oauth2__ENABLED=true \
    -e GITEA__webhook__ALLOWED_HOST_LIST=127.0.0.1,localhost \
    "$GITEA_IMAGE" >/dev/null
fi

echo -n "Waiting for Gitea at ${API_BASE}/version"
ready=false
for _ in $(seq 1 60); do
  if curl -fsS "${API_BASE}/version" >/dev/null 2>&1; then
    ready=true
    break
  fi
  echo -n "."
  sleep 1
done
echo ""

if [[ "$ready" != "true" ]]; then
  echo "Error: Gitea did not become ready within 60 seconds." >&2
  docker logs --tail 50 "$CONTAINER_NAME" >&2 || true
  exit 1
fi

ensure_user() {
  local username="$1"
  local email="$2"
  local full_name="$3"
  local is_admin="$4"

  local status
  status="$(curl -s -o /dev/null -w "%{http_code}" "${API_BASE}/users/${username}")"
  if [[ "$status" != "200" ]]; then
    if [[ "$is_admin" == "true" ]]; then
      docker exec -u git "$CONTAINER_NAME" gitea admin user create \
        --username "$username" \
        --password "$DEV_PASSWORD" \
        --email "$email" \
        --must-change-password=false \
        --admin >/dev/null
    else
      docker exec -u git "$CONTAINER_NAME" gitea admin user create \
        --username "$username" \
        --password "$DEV_PASSWORD" \
        --email "$email" \
        --must-change-password=false >/dev/null
    fi
    echo "Created user: ${username} (${email})"
  fi

  local payload
  payload="$(node -e 'console.log(JSON.stringify({ full_name: process.argv[1] }))' "$full_name")"
  curl -fsS -X PATCH \
    -u "${username}:${DEV_PASSWORD}" \
    -H "Content-Type: application/json" \
    -d "$payload" \
    "${API_BASE}/user/settings" >/dev/null
}

ensure_org() {
  local status
  status="$(curl -s -o /dev/null -w "%{http_code}" -u "alice:${DEV_PASSWORD}" "${API_BASE}/orgs/${ORG_LOGIN}")"
  if [[ "$status" != "200" ]]; then
    local payload
    payload="$(node -e 'console.log(JSON.stringify({ username: process.argv[1], full_name: process.argv[2], description: "Local multiplayer test organization", visibility: "public" }))' "$ORG_LOGIN" "$ORG_FULL_NAME")"
    curl -fsS -X POST \
      -u "alice:${DEV_PASSWORD}" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "${API_BASE}/orgs" >/dev/null
    echo "Created org: ${ORG_LOGIN} (${ORG_FULL_NAME})"
  fi
}

ensure_team() {
  local team_name="$1"
  local description="$2"

  local teams_json team_id
  teams_json="$(curl -fsS -u "alice:${DEV_PASSWORD}" "${API_BASE}/orgs/${ORG_LOGIN}/teams?limit=50")"
  team_id="$(node -e '
    const teams = JSON.parse(process.argv[1]);
    const target = process.argv[2].toLowerCase();
    const found = teams.find((t) => String(t.name || "").toLowerCase() === target);
    console.log(found ? found.id : "");
  ' "$teams_json" "$team_name")"

  if [[ -z "$team_id" ]]; then
    local payload created_json
    payload="$(node -e 'console.log(JSON.stringify({
      name: process.argv[1],
      description: process.argv[2],
      permission: "write",
      units: ["repo.code", "repo.issues", "repo.pulls", "repo.releases"],
      includes_all_repositories: false
    }))' "$team_name" "$description")"
    created_json="$(curl -fsS -X POST \
      -u "alice:${DEV_PASSWORD}" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "${API_BASE}/orgs/${ORG_LOGIN}/teams")"
    team_id="$(node -e 'console.log(JSON.parse(process.argv[1]).id)' "$created_json")"
    echo "Created team: ${ORG_LOGIN}/${team_name} (id=${team_id})" >&2
  fi

  echo "$team_id"
}

add_team_member() {
  local team_id="$1"
  local username="$2"
  curl -fsS -X PUT -u "alice:${DEV_PASSWORD}" "${API_BASE}/teams/${team_id}/members/${username}" >/dev/null
}

add_team_repo() {
  local team_id="$1"
  curl -fsS -X PUT -u "alice:${DEV_PASSWORD}" "${API_BASE}/teams/${team_id}/repos/${ORG_LOGIN}/${REPO_NAME}" >/dev/null
}

ensure_repo_and_branch() {
  local status
  status="$(curl -s -o /dev/null -w "%{http_code}" -u "alice:${DEV_PASSWORD}" "${API_BASE}/repos/${ORG_LOGIN}/${REPO_NAME}")"
  if [[ "$status" != "200" ]]; then
    local payload
    payload="$(node -e 'console.log(JSON.stringify({
      name: process.argv[1],
      description: "Demo repository for local Dockyard 7 multiplayer testing",
      auto_init: true,
      default_branch: "main",
      private: false
    }))' "$REPO_NAME")"
    curl -fsS -X POST \
      -u "alice:${DEV_PASSWORD}" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "${API_BASE}/orgs/${ORG_LOGIN}/repos" >/dev/null
    echo "Created repo: ${ORG_LOGIN}/${REPO_NAME}"
  fi

  local branches_json has_branch
  branches_json="$(curl -fsS -u "alice:${DEV_PASSWORD}" "${API_BASE}/repos/${ORG_LOGIN}/${REPO_NAME}/branches")"
  has_branch="$(node -e '
    const branches = JSON.parse(process.argv[1]);
    const target = process.argv[2];
    console.log(branches.some((b) => b.name === target) ? "yes" : "no");
  ' "$branches_json" "$DEMO_BRANCH")"

  if [[ "$has_branch" != "yes" ]]; then
    local payload
    payload="$(node -e 'console.log(JSON.stringify({
      new_branch_name: process.argv[1],
      old_branch_name: "main"
    }))' "$DEMO_BRANCH")"
    curl -fsS -X POST \
      -u "alice:${DEV_PASSWORD}" \
      -H "Content-Type: application/json" \
      -d "$payload" \
      "${API_BASE}/repos/${ORG_LOGIN}/${REPO_NAME}/branches" >/dev/null
    echo "Created branch: ${ORG_LOGIN}/${REPO_NAME}@${DEMO_BRANCH}"
  fi
}

ensure_oauth_app() {
  local apps_json existing_id existing_client_id cached_json cached_match
  apps_json="$(curl -fsS -u "alice:${DEV_PASSWORD}" "${API_BASE}/user/applications/oauth2")"
  existing_id="$(node -e '
    const apps = JSON.parse(process.argv[1]);
    const app = apps.find((a) => a.name === process.argv[2]);
    console.log(app ? app.id : "");
  ' "$apps_json" "$OAUTH_APP_NAME")"
  existing_client_id="$(node -e '
    const apps = JSON.parse(process.argv[1]);
    const app = apps.find((a) => a.name === process.argv[2]);
    console.log(app ? app.client_id : "");
  ' "$apps_json" "$OAUTH_APP_NAME")"

  cached_json="$(docker exec -u git "$CONTAINER_NAME" sh -c "cat '${OAUTH_CACHE_PATH}' 2>/dev/null || true")"
  cached_match="$(node -e '
    try {
      const cached = JSON.parse(process.argv[1] || "{}");
      const cid = process.argv[2];
      const uri = process.argv[3];
      if (cid && cached.client_id === cid && cached.client_secret && cached.redirect_uri === uri) {
        console.log(cached.client_id + "\n" + cached.client_secret);
      }
    } catch {}
  ' "$cached_json" "$existing_client_id" "$REDIRECT_URI")"

  if [[ -n "$cached_match" ]]; then
    CLIENT_ID="$(printf '%s\n' "$cached_match" | sed -n '1p')"
    CLIENT_SECRET="$(printf '%s\n' "$cached_match" | sed -n '2p')"
    return
  fi

  if [[ -n "$existing_id" ]]; then
    curl -fsS -X DELETE -u "alice:${DEV_PASSWORD}" "${API_BASE}/user/applications/oauth2/${existing_id}" >/dev/null
  fi

  local payload created_json
  payload="$(node -e 'console.log(JSON.stringify({
    name: process.argv[1],
    redirect_uris: [process.argv[2]],
    confidential_client: true
  }))' "$OAUTH_APP_NAME" "$REDIRECT_URI")"
  created_json="$(curl -fsS -X POST \
    -u "alice:${DEV_PASSWORD}" \
    -H "Content-Type: application/json" \
    -d "$payload" \
    "${API_BASE}/user/applications/oauth2")"

  CLIENT_ID="$(node -e 'console.log(JSON.parse(process.argv[1]).client_id || "")' "$created_json")"
  CLIENT_SECRET="$(node -e 'console.log(JSON.parse(process.argv[1]).client_secret || "")' "$created_json")"

  if [[ -z "$CLIENT_ID" || -z "$CLIENT_SECRET" ]]; then
    echo "Error: failed to create OAuth2 application in Gitea." >&2
    exit 1
  fi

  local cache_payload
  cache_payload="$(node -e 'console.log(JSON.stringify({
    client_id: process.argv[1],
    client_secret: process.argv[2],
    redirect_uri: process.argv[3]
  }))' "$CLIENT_ID" "$CLIENT_SECRET" "$REDIRECT_URI")"
  docker exec -i -u git "$CONTAINER_NAME" sh -c "umask 077 && cat > '${OAUTH_CACHE_PATH}'" <<<"$cache_payload"
  echo "Created OAuth2 application: ${OAUTH_APP_NAME}"
}

ensure_user "alice" "alice@acme.local" "Alice Chen" "true"
ensure_user "bob" "bob@acme.local" "Bob Rivera" "false"
ensure_user "carol" "carol@acme.local" "Carol Patel" "false"

ensure_org

CORE_ENG_TEAM_ID="$(ensure_team "core-eng" "Core Engineering")"
DESIGN_TEAM_ID="$(ensure_team "design" "Product Design")"

add_team_member "$CORE_ENG_TEAM_ID" "alice"
add_team_member "$CORE_ENG_TEAM_ID" "bob"
add_team_member "$DESIGN_TEAM_ID" "carol"

ensure_repo_and_branch
add_team_repo "$CORE_ENG_TEAM_ID"
add_team_repo "$DESIGN_TEAM_ID"

CLIENT_ID=""
CLIENT_SECRET=""
ensure_oauth_app

if [[ "$WRITE_DEV_VARS" == "true" ]]; then
  DEV_VARS_PATH="${REPO_ROOT}/apps/cloud/.dev.vars.gitea"
  SESSION_SECRET_VAL="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  CRED_KEY_VAL="$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')"
  umask 077
  cat >"$DEV_VARS_PATH" <<EOF
# Auto-generated by scripts/dev-gitea-multiplayer.sh (do not commit)
SESSION_SECRET=${SESSION_SECRET_VAL}
CREDENTIAL_ENCRYPTION_KEY=${CRED_KEY_VAL}
FORGE_PROVIDER=gitea
GITEA_HOST=${GITEA_URL}
GITEA_CLIENT_ID=${CLIENT_ID}
GITEA_CLIENT_SECRET=${CLIENT_SECRET}
DEV_ALLOW_LOCAL_LOGIN=false
EOF
  echo "Wrote local dev vars to ${DEV_VARS_PATH}"
fi

cat <<EOF

Gitea multiplayer dev environment is ready!

Gitea Web UI:   ${GITEA_URL}
OAuth Callback: ${REDIRECT_URI}

Seeded accounts (password: ${DEV_PASSWORD}):
  - alice (Alice Chen,  alice@acme.local)  — acme org admin, team: core-eng
  - bob   (Bob Rivera,  bob@acme.local)    — acme org member, team: core-eng
  - carol (Carol Patel, carol@acme.local)  — acme org member, team: design

Seeded resources:
  - Org:    ${ORG_LOGIN} (${ORG_FULL_NAME})
  - Teams:  core-eng (alice, bob), design (carol)
  - Repo:   ${ORG_LOGIN}/${REPO_NAME} (branches: main, ${DEMO_BRANCH})

Add these to apps/cloud/.dev.vars (or pass --write-dev-vars):
  FORGE_PROVIDER=gitea
  GITEA_HOST=${GITEA_URL}
  GITEA_CLIENT_ID=${CLIENT_ID}
  GITEA_CLIENT_SECRET=${CLIENT_SECRET}
EOF
