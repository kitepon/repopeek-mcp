#!/bin/sh
# The only docker compose entry on the server. Passes no env file: server settings live in docker-compose.override.yml
# (the Bearer is only a SHA-256 verifier there; the OAuth store key comes from REPOPEEK_STORE_KEY or the auth module).
# Usage on the server: bash -lc 'cd ~/repopeek-mcp && ./deploy/compose.sh ps'   (or up -d / build --pull / logs ...)
set -eu
cd -- "$(dirname -- "$0")/.."
exec docker compose -p repopeek-mcp --env-file /dev/null "$@"
