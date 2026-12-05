#!/bin/bash
# RepoPeek deploy over ssh to a Docker host. Run from a checkout of the commit to ship.
# Usage: DEPLOY_HOST=<ssh destination> DEPLOY_PUBLIC_URL=https://<your-host> [DEPLOY_DIR=repopeek-mcp] \
#          deploy/deploy.sh <name> <change-id>          e.g. deploy/deploy.sh first CHG-1
# DEPLOY_DIR is the compose project folder under the remote user's home. DEPLOY_PUBLIC_URL is the server's
# REPOPEEK_PUBLIC_URL; acceptance checks it and the OAuth issuer. The change id is printed for the record, not checked.
# Flow: rollback tag (when an image exists) -> ship HEAD (git archive) -> build --pull -> up -d -> accept -> prune
# older rollback tags. Accept failure: exit 1, no prune, the rollback command is printed. Prune failure: exit 3,
# the service stays up. A failed build leaves the old container running.
# docker-compose.override.yml on the server is not in git, so it is never overwritten.
set -euo pipefail
NAME=${1:?usage: deploy.sh <name> <change-id>}; APPROVAL=${2:?change id required}
[[ $NAME =~ ^[a-z0-9-]+$ ]] || { echo "name: lowercase letters, digits and '-' only" >&2; exit 2; }
ROOT=$(cd "$(dirname "$0")/.." && pwd); cd "$ROOT"
H=${DEPLOY_HOST:?set DEPLOY_HOST to the ssh destination}; DIR=${DEPLOY_DIR:-repopeek-mcp}
URL=${DEPLOY_PUBLIC_URL:?set DEPLOY_PUBLIC_URL to the public origin, e.g. https://repopeek.example.com}
[[ $DIR =~ ^[A-Za-z0-9._-]+$ ]] || { echo "DEPLOY_DIR: one folder name (letters, digits, '._-')" >&2; exit 2; }
[[ $URL =~ ^https?://[A-Za-z0-9.-]+(:[0-9]+)?$ ]] || { echo "DEPLOY_PUBLIC_URL: scheme://host[:port] only" >&2; exit 2; }
SHA=$(git rev-parse --short HEAD); TAG=pre-$NAME-$(date +%Y%m%d)
S() { ssh -o BatchMode=yes "$H" "$@"; }
echo "deploy: host=$H name=$NAME commit=$SHA tag=$TAG change=$APPROVAL"

# 1. rollback tag. Never overwrite an existing one (it may be the only way back).
OUT=$(S "TAG=$TAG bash -s" <<'TAGSTEP'
set -euo pipefail
docker image inspect "repopeek-mcp:$TAG" >/dev/null 2>&1 && { echo "ABORT: tag $TAG already exists" >&2; exit 2; }
if docker image inspect repopeek-mcp:latest >/dev/null 2>&1; then
  docker tag repopeek-mcp:latest "repopeek-mcp:$TAG"; echo "rollback=repopeek-mcp:$TAG"
else
  echo "first deploy: no image to tag"
fi
TAGSTEP
)
echo "$OUT"
if [[ $OUT == *rollback=* ]]; then
  BACK="ssh $H \"bash -lc 'cd ~/$DIR && docker tag repopeek-mcp:$TAG repopeek-mcp:latest && ./deploy/compose.sh up -d --no-build'\""
else
  BACK="ssh $H \"bash -lc 'cd ~/$DIR && ./deploy/compose.sh down'\"   # keeps the data volume"
fi

# 2. ship exactly HEAD (uncommitted edits are not shipped). The archive is built first so a git failure never
# reaches the rm; src/ is replaced so deleted files do not linger.
A=$(mktemp); trap 'rm -f "$A"' EXIT
git archive --format=tar -o "$A" HEAD Dockerfile .dockerignore docker-compose.yml package.json package-lock.json tsconfig.json src deploy/compose.sh
S "mkdir -p ~/$DIR && cd ~/$DIR && rm -rf src && tar xf - && echo $SHA > DEPLOYED_COMMIT" < "$A"

# 3. build (re-pull the base so an old Node never stays) and start
S "bash -lc 'cd ~/$DIR && ./deploy/compose.sh build --pull && ./deploy/compose.sh up -d'"

# 4. accept without a Bearer: on the server's loopback, then the public URL
accept() { S "URL=$URL bash -s" <<'ACC'
set -e
st() { docker inspect --format '{{.State.Health.Status}}' repopeek-mcp; }
for i in $(seq 1 24); do [ "$(st)" = healthy ] && break; sleep 5; done
[ "$(st)" = healthy ] || { echo "container not healthy: $(st)" >&2; exit 1; }
c() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
for B in http://127.0.0.1:39230 "$URL"; do
  [ "$(c "$B/health")" = 200 ] && [ "$(c -X POST "$B/mcp")" = 401 ] && [ "$(c "$B/.well-known/oauth-authorization-server")" = 200 ] \
    && curl -s "$B/.well-known/oauth-authorization-server" | grep -qF "\"issuer\":\"$URL" \
    || { echo "accept failed at $B" >&2; exit 1; }
done
echo "accept: healthy; health 200, /mcp 401, oauth 200 with the public issuer (local and public)"
ACC
}
accept || { echo "ACCEPT-FAIL: not pruned. Roll back: $BACK" >&2; exit 1; }

# 5. keep latest and this run's rollback tag only. No -f: an image a container still uses fails rmi and stops here.
if S "TAG=$TAG bash -s" <<'PRUNE'
set -euo pipefail
for t in $(docker images repopeek-mcp --format '{{.Tag}}' | grep '^pre-' | grep -vxF "$TAG" || true); do docker rmi "repopeek-mcp:$t"; done
echo "prune ok"
PRUNE
then echo "DEPLOY-OK commit=$SHA rollback: $BACK"
else echo "DEPLOY-OK but PRUNE-FAILED: service is fine; check docker images repopeek-mcp by hand" >&2; exit 3
fi
