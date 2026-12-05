# Deploying RepoPeek to a Docker host

A generic example: one Docker host reachable over ssh, Caddy (or any reverse proxy) for TLS in front, optionally
Cloudflare Access on `/authorize`. Placeholders are in `<>`; `repopeek.example.com` stands for your host name.

| Piece | Value |
|---|---|
| Compose project | `~/<DEPLOY_DIR>` on the host (default `repopeek-mcp`); `deploy/compose.sh` = `docker compose -p repopeek-mcp --env-file /dev/null` |
| Container | `repopeek-mcp`, image `repopeek-mcp:latest`, volume `repopeek-mcp_repopeek-mcp-data` at `/data` |
| Port | 39230 on `127.0.0.1` (docker-compose.yml); add another address in the override if your proxy runs elsewhere |
| Proxy | [`Caddyfile.example`](Caddyfile.example) |
| Server config | `docker-compose.override.yml` (from [`../docker-compose.override.yml.example`](../docker-compose.override.yml.example); gitignored, never shipped by `deploy.sh`) |

## First deploy

```bash
H=<ssh destination>
# 1. project folder and server config: fill in the override (token digest, public URL, allowlist, ...)
ssh $H 'mkdir -p ~/repopeek-mcp'
scp docker-compose.override.yml.example $H:repopeek-mcp/docker-compose.override.yml
ssh $H 'editor ~/repopeek-mcp/docker-compose.override.yml'

# 2. reverse proxy: add the block from deploy/Caddyfile.example to your Caddyfile, validate, reload

# 3. build, start, accept (one run)
DEPLOY_HOST=$H DEPLOY_PUBLIC_URL=https://repopeek.example.com deploy/deploy.sh first <change-id>
```

The first start clones every explicit `ALLOWED_REPOS` entry into the data volume in the background; `/health`
answers before the clones end. Follow it with `ssh $H "bash -lc 'cd ~/repopeek-mcp && ./deploy/compose.sh logs -f'"`.

## Updates

```bash
DEPLOY_HOST=<ssh destination> DEPLOY_PUBLIC_URL=https://repopeek.example.com deploy/deploy.sh <name> <change-id>
```

`DEPLOY_DIR` (default `repopeek-mcp`) names the project folder under the remote user's home. One run: tag
`repopeek-mcp:latest` as `repopeek-mcp:pre-<name>-<yyyymmdd>` (refuses to overwrite an existing tag) -> ship the
committed `HEAD` (`Dockerfile`, `.dockerignore`, `docker-compose.yml`, `package*.json`, `tsconfig.json`, `src/`,
`deploy/compose.sh`; `src/` is replaced) and write `DEPLOYED_COMMIT` -> `build --pull` -> `up -d` -> accept ->
remove every other `repopeek-mcp:pre-*` tag (no `-f`). The data volume and the server override are not touched.

| Outcome | Exit | State |
|---|---|---|
| accept ok, prune ok | 0 | `DEPLOY-OK`, the rollback command is printed |
| build failed | non-zero | old container still running |
| accept failed | 1 | not pruned; `ACCEPT-FAIL` prints the rollback command |
| prune failed | 3 | service fine; check `docker images repopeek-mcp` by hand |

## Acceptance (no Bearer needed)

`deploy.sh` checks, on the host's loopback and at the public URL: container `healthy`, `GET /health` 200,
`POST /mcp` 401, `GET /.well-known/oauth-authorization-server` 200 with `"issuer":"<DEPLOY_PUBLIC_URL>"`.

## Rollback

- First deploy: `ssh $H "bash -lc 'cd ~/repopeek-mcp && ./deploy/compose.sh down'"` (keeps the data volume), then
  remove the proxy block.
- Update: `ssh $H "bash -lc 'cd ~/repopeek-mcp && docker tag repopeek-mcp:pre-<name>-<yyyymmdd> repopeek-mcp:latest && ./deploy/compose.sh up -d --no-build'"`.

## Test

`bash deploy/deploy.test.sh`: fake `ssh`, checks step order, exit codes and the printed rollback. It archives the
committed `HEAD`, so run it after committing changes to the shipped files.
