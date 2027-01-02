# RepoPeek architecture

RepoPeek is a read-only MCP server. It lets any MCP client (including `BellTeamMCP` via internal `POST /mcp` with static Bearer auth) browse and
search GitHub repositories. Every read goes through `git` against a bare clone, a bare mirror built through an
external auth module (module mode, optional), or an existing local repository; the working tree is never read. Pull request
and CI metadata (`list_open_pulls`, `get_commit_checks`) come from the GitHub REST API under `/repos/<owner>/<name>/` through
the same credential route (module mode: the auth module's `http` op; github mode: `GITHUB_TOKEN`). Every tool result is plain
`type: "text"` content, except a successful `read_image` (text + `type: "image"` blocks for one `path` or a batch of `paths`).

### Contracted internal consumers
- **`BellTeamMCP`** (`bellteam-mcp`): consumes `POST /mcp` (`list_repos`, `list_files`, `read_file`, `read_files`, `grep`, `resolve_ref`, `compare_commits`, `list_open_pulls`, `get_commit_checks`, `read_image`) via static Bearer auth (`auth-mediation` item `http repopeek-mcp`). RepoPeek remains standalone and never exposes write tools or internals.

## Function diagram

| Module | Public functions / classes | Called by | Calls |
|---|---|---|---|
| `src/server/http.ts` | `createHttpApp(options)`, direct-run main | node (entry), tests | `loadConfig`, `RepoRegistry`, `registerTools`, `mountOAuth`, `StoreCipher.fromEnv`, `accessConfigFromEnv`, `makeAccessVerifier` |
| `src/server/oauth.ts` | `mountOAuth(app, opts)`, `McpTokenOAuthProvider`, `sha256Hex`, `publicOrigin` | `http.ts` | `readEncryptedJson`, `writeEncryptedJson`, MCP SDK auth router, `AccessVerifier` |
| `src/server/cf-access.ts` | `accessConfigFromEnv(env)`, `makeAccessVerifier(cfg)` | `http.ts` | `jose` (remote JWKS) |
| `src/utils/store-cipher.ts` | `StoreCipher` (`fixed`, `fromModule`, `fromEnv`, `encrypt`, `decrypt`) | `http.ts`, `encrypted-json.ts` | `callAuth` |
| `src/utils/auth-module.ts` | `callAuth(socket, request)` (wrap/unwrap), `moduleGet(socket, item, path, accept)` (http op, GET), `moduleGetStream(socket, item, path, accept, maxBytes)` (http-stream op, GET) | `store-cipher.ts`, `module-sync.ts` | unix socket (auth module) |
| `src/utils/encrypted-json.ts` | `readEncryptedJson`, `writeEncryptedJson` | `oauth.ts` | `StoreCipher`, fs |
| `src/repo/config.ts` | `loadConfig(env)`, `matchesAllowlist`, `isSecretPath`, `globToRegExp` | `http.ts`, `repos.ts`, `tools.ts` | none |
| `src/repo/git.ts` | `runGit(args, opts)` (optional stdin `input`), `spawnGit(args, opts)`, `githubCredentialEnv(token)`, `checkPath`, `checkRef`, `ToolError` | `repos.ts`, `module-sync.ts`, `tools.ts` | `git` via `execFile` / `spawn` (argument arrays, no shell) |
| `src/repo/module-sync.ts` | `syncDefaultBranch(repo, seen)`, `resolveModuleRef(repo, ref)`, `mirroredCommit(git, sha)`, `moduleApiGet(repo, path)` (REST GET under the repo), `RepoGone` | `repos.ts` | `moduleGet`, `runGit` (`init`, `cat-file --batch-check`, `hash-object -w`, `mktree --missing`, `commit-tree`, `update-ref`, `symbolic-ref`, `log -1`) |
| `src/repo/repos.ts` | `RepoRegistry` (`resolve`, `list`, `syncAll`, `syncModule`, `startFetchLoop`); owns the per-repo last sync failure (`SyncFailure`, in memory); `RepoSource.api(path)` (module: `moduleApiGet`; github: `fetch` to `api.github.com` with `GITHUB_TOKEN`, no redirects, 30 s; local: absent) | `http.ts`, `tools.ts` | `runGit`, `githubCredentialEnv`, `matchesAllowlist`, `syncDefaultBranch`, `resolveModuleRef`, `mirroredCommit`, `moduleApiGet`, `fetch` |
| `src/tools/tools.ts` | `listRepos`, `listFiles`, `readFile`, `readFiles`, `grep`, `resolveRef`, `compareCommits`, `listOpenPulls`, `getCommitChecks` (each returns text), `readImage` (`{content, isError}` supporting single `path` or batch `paths[]`), `checksVerdict` | `register.ts`, tests | `RepoRegistry.resolve`, `RepoSource.resolveRef` / `fetchMissingBlob` / `refresh` (module/github mode), `runGit`, `spawnGit`, `isSecretPath`, `checkPath`, `checkRef` |
| `src/tools/image.ts` | `rasterInfo(buf)` (PNG/JPEG/WebP mime + natural size from header bytes), `rasterizeSvg(svg, maxSide)` | `tools.ts`, tests | `@resvg/resvg-wasm` (WebAssembly: no filesystem, no network, no fonts) |
| `src/tools/register.ts` | `registerTools(server, ctx)` | `http.ts` | `tools.ts`, MCP SDK `registerTool` |

There are no write tools. The only processes that change disk state are `git clone --bare` / `git fetch` of
github-mode repos, the module-mode mirror writes (`hash-object -w`, `mktree`, `commit-tree`, `update-ref`), both
inside `REPOPEEK_DATA_DIR/repos`, and the encrypted OAuth store.

## Data-flow diagram

### Tool request

| Step | Where | Input | Output / failure |
|---|---|---|---|
| 1 | `POST /mcp` (Express) | JSON-RPC body, `Authorization: Bearer` | |
| 2 | auth middleware (`oauth.ts`) | Bearer token | static token: `sha256(token) == REPOPEEK_TOKEN_SHA256`; else OAuth access token in the store (resource `/mcp`, scope `mcp`). Missing/invalid: HTTP 401 + `WWW-Authenticate` |
| 3 | `http.ts` | request | new stateless `McpServer` + `StreamableHTTPServerTransport` per request (no session id) |
| 4 | `register.ts` | tool name + zod-validated args | calls the tool function; any thrown error becomes `{isError: true, content: [{type: "text"}]}` |
| 5 | `RepoRegistry.resolve` | `owner/name` | name syntax check, allowlist (`ALLOWED_REPOS`, empty = refuse all), source lookup: local path from `REPOPEEK_LOCAL_REPOS`; else module mode when the owner has an item in `REPOPEEK_MODULE_ITEMS` (mirror synced on first use); otherwise github bare clone (cloned on first use) |
| 6 | `checkRef` / `checkPath` | ref, path, glob | refuse leading `-` refs, `..` segments, absolute paths, pathspec magic; secret-path patterns refused |
| 7 | `runGit` / `spawnGit` | argument array | `git rev-parse --verify --end-of-options <ref>^{commit}` then `ls-tree` / `cat-file blob` / `grep` against `<sha>` or `<sha>:<path>`; never a shell, never the working tree. Module mode only: a ref the mirror does not know goes to `RepoSource.resolveRef` (module sync, on-demand ref) before "ref not found" |
| 8 | `tools.ts` formatter | git output | secret paths and vendor dirs filtered, `list_files` `glob` filter applied before entry cap, `read_files` per-file line ranges applied, `grep` optional `context` (0-20) reads 1 blob per matched file with merged windows (`N:` match / `N-` context, indentation preserved, 40k cap; 0/omitted byte-identical), caps applied, line numbers added, binary detected, truncation hint appended. Module mode: header names the mirrored GitHub commit; a default-branch read after a failed sync starts with the stale warning; blobs absent from the mirror are named (`too large to mirror`) |
| 9 | response | text | `content: [{type: "text", text}]` (several text blocks for `read_files`); `read_image` success: alternating `{type: "text"}` and `{type: "image", data, mimeType}` blocks for one `path` or a batch of `paths` (PNG/JPEG/WebP as stored, SVG rendered to PNG with the longer side capped at 2048 px; cumulative bytes bounded by `MEMORY_READ_MAX_BYTES`); never resource / embedded resource |

### GitHub metadata request (`list_open_pulls`, `get_commit_checks`)

| Step | Where | Input | Output / failure |
|---|---|---|---|
| 1 | `RepoRegistry.resolve` | `owner/name` | same allowlist gate as every tool; local mode has no `api` -> `Error: ... local source with no GitHub API` |
| 2 | `getCommitChecks` | `sha` | must be 40 hex (no refs: the intake checks one frozen commit); else refused before any request |
| 3 | `RepoSource.api` | fixed paths only: `/pulls?state=open&per_page=100&page=N`, `/commits/<sha>/check-runs?per_page=100&page=N`, `/commits/<sha>/status?per_page=100` (at most 10 pages) | module: auth module `http` op on the item (GET under `/repos/<owner>/`, credential added by the module); github: `fetch` with `GITHUB_TOKEN` bearer, `redirect: error`, 30 s timeout |
| 4 | `apiJson` | status + body | 200 JSON; 404 / other status / bad JSON / module truncation -> text error naming the status |
| 5 | formatter | JSON | open PR lines (`#n title head -> base head=<sha> by <login> updated <time>`); checks: `verdict: green / failing / pending / none` from every check run (failing conclusions: failure, timed_out, cancelled, action_required, startup_failure, stale) and commit status, then one line per run / status |

### Background fetch loop (github mode)

| Step | Trigger | Action |
|---|---|---|
| 1 | server start (`syncAll`) | for each explicit github-mode entry of `ALLOWED_REPOS`: `git clone --bare` into `<data>/repos/<owner>/<name>.git` if missing |
| 2 | first tool call on an `owner/*` match | same clone, on demand (one in-flight clone per repo) |
| 3 | every `REPOPEEK_FETCH_INTERVAL_SEC` | `git fetch --prune origin +refs/heads/*:refs/heads/* +refs/tags/*:refs/tags/*` for every github clone that is still allowed |
| credential | clone and fetch only | `githubCredentialEnv(GITHUB_TOKEN)`: the single credential seam. Token goes in through `GIT_CONFIG_*` env as an `http.extraHeader`; never in argv or the stored remote URL. No token: public repos only |

Local-mode repos are never fetched.

### Module sync (module mode)

For deployments where the GitHub PAT must never enter RepoPeek (the protocol is that of the BellTeam
auth-mediation module; any module that speaks it works). The auth module holds the PAT in
items `http <item>` whose `http_base` is `https://api.github.com/repos/<owner>`; RepoPeek sends the module's `http`
op on the caller socket `REPOPEEK_AUTH_SOCKET` (the same socket as wrap/unwrap) and the module adds the credential.
The result is an ordinary bare repo in `<data>/repos/<owner>/<name>.git`, so list/read/grep run on the unchanged git
backend.

| Step | Where | Request (`{op:'http', name:<item>, method:'GET', path, headers:{accept, user-agent}}`; path is the full API path `/repos/<owner>/<name>/...`, written `/<name>/...` below) | Action / failure |
|---|---|---|---|
| 0 | `moduleGet` | | answer `{outcome:'granted', status, headers, body (base64), truncated}`; any other outcome, a `truncated` answer (except a blob, step 5) or an unexpected status is a sync failure. Only `accept` and `user-agent` are sent; no redirect is followed by the module |
| 1 | `syncDefaultBranch` | `/<name>` (repo root) | `default_branch` |
| 2 | `commitSha` | `/<name>/commits/<ref>`, `accept: application/vnd.github.sha` | GitHub commit sha (40 hex); 404/422 = ref unknown |
| 3 | `syncCommit` | `/<name>/git/commits/<sha>` | root tree sha; if that tree object is already in the mirror, skip to step 7 |
| 4 | `syncTree` | `/<name>/git/trees/<tree>?recursive=1` | entries grouped per tree. GitHub `truncated: true` (or a module-truncated answer) falls back to `/<name>/git/trees/<sha>` per subtree, skipping subtrees the mirror already has |
| 5 | blobs | `/<name>/git/blobs/<sha>`, `accept: application/vnd.github.raw+json` | only blobs missing from the mirror (`cat-file --batch-check`), 4 at a time; `hash-object -w --stdin` and the id must equal the sha. When `http` returns `truncated: true` (>11 MiB), falls back to `http-stream` up to the in-memory ceiling `MEMORY_READ_MAX_BYTES` (100 MiB, `src/utils/limits.ts`); larger blobs stay absent and are named (`too large to mirror`). Already-mirrored trees with previously absent blobs self-heal on-demand via `fetchMissingBlob` on read. Submodule entries (`commit`) are not fetched |
| 6 | trees | | `mktree -z --missing` bottom-up for every missing tree; each id must equal GitHub's tree sha, the root included |
| 7 | commit | | `commit-tree --no-gpg-sign` with fixed author/committer/date and message `GitHub commit <sha>`: deterministic local snapshot commit, no parents (no history) |
| 8 | refs | | default branch: `update-ref refs/heads/<branch>` and `symbolic-ref HEAD`. Other refs (tags, branches, GitHub shas): steps 2, 3, 7 on every tool call that names them (`resolveModuleRef`); trees already in the mirror are not fetched again |

| Trigger | Action |
|---|---|
| first tool call (or `syncAll` at start) | `git init --bare` if missing, steps 1-8 (one in-flight sync per repo) |
| every `REPOPEEK_FETCH_INTERVAL_SEC` | steps 1-8 for every explicit module-mode entry and every mirror on disk that is still allowed; only changed trees and blobs are fetched |
| failure (module refusal, GitHub error, truncated non-blob answer, id mismatch) | `Error: could not sync <repo> through the auth module (<reason>).`; refs are only moved after the root tree id matched, so the previous synced state keeps serving. `RepoRegistry` records `{at, error, upstream}` (upstream = GitHub's head sha if step 2 ran); tools and list_repos show it as a stale warning until a sync succeeds. Blobs already written stay, so the next sync resumes |
| GitHub 404 on `/<name>` (`RepoGone`) during `syncAll` | the mirror folder is deleted (a cache of a repo GitHub no longer serves to the item), so it leaves list_repos and the loop |
| `list_repos` for `owner/*` | the item base `/repos/<owner>` has no endpoint that lists repositories (GitHub lists them under `/orgs/<org>/repos` or `/users/<user>/repos`), so module mode shows explicit `ALLOWED_REPOS` entries plus mirrors already synced; any `owner/name` matching the pattern can still be named |

Module requirements: the item is a plain http item (`http_base` `https://api.github.com/repos/<owner>`, `http_auth`
`bearer`, GET only, no `http_paths_relative`); the module refuses any path outside `/repos/<owner>/`. The owner in the
path is written as in `REPOPEEK_MODULE_ITEMS`, so it must match the item base's case. The repo name (`.` / `..` refused) and
an on-demand ref (letters, digits, `._+@-`, `/` between segments, no `..`) are checked before they become a path, so a
request cannot leave `/repos/<owner>/<name>/`. A file larger than the module's answer cap (11 MiB) is not mirrored; its
tree still matches GitHub's id, and the tools name the file as too large to mirror.

### OAuth store

| Step | Where | Action |
|---|---|---|
| 1 | `/register`, `/authorize`, `/token`, `/revoke` | MCP SDK auth router + `McpTokenOAuthProvider` (DCR, PKCE S256, scope `mcp`). Only exact `redirect_uri` values listed in `REPOPEEK_OAUTH_ALLOWED_REDIRECT_URIS` are accepted on `/register`, client adoption, and `/authorize` (empty = fail closed, HTTP 403, no code minted) |
| 2 | `/authorize` | Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) when `REPOPEEK_ACCESS_TEAM_DOMAIN` + `REPOPEEK_ACCESS_AUD` are set (fail closed); otherwise a login form that checks the shared Bearer secret against `REPOPEEK_TOKEN_SHA256` on every authorization request (no permanent `client_id` bypass) |
| 3 | `persist` / `loadFromDisk` | clients, access and refresh tokens written to `<data>/oauth.enc` as AES-256-GCM (`RPM1` + iv + tag + ciphertext), atomic 0600 write. A failed first load clears the cached promise so the next request retries cleanly after auth-module recovery |
| 4 | data key | `REPOPEEK_AUTH_SOCKET` set: random data key wrapped/unwrapped by the auth module socket (aad `repopeek-mcp:store-key`, blob in `<data>/store-key.json`, first wrap needs `REPOPEEK_WRAP_KEY_NAME`). Otherwise `REPOPEEK_STORE_KEY` (base64, 32 bytes). Neither: OAuth calls fail with a message naming both; Bearer still works |

### Public HTTP surface

| Path | Auth | Purpose |
|---|---|---|
| `POST /mcp` | Bearer | MCP Streamable HTTP, stateless |
| `GET` / `DELETE /mcp` | Bearer | 405 |
| `GET /health` | none | `{"status":"ok","service":"repopeek-mcp"}` |
| `/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/token`, `/revoke` | per OAuth | web connectors |

## Deployment

Generic example and commands: [deploy/README.md](../deploy/README.md).

| Hop | Where | Notes |
|---|---|---|
| 1 | optional Cloudflare Access | Access application on `/authorize` only; everything else passes (non-browser OAuth traffic must not hit an Access login) |
| 2 | reverse proxy (TLS) | e.g. Caddy, [deploy/Caddyfile.example](../deploy/Caddyfile.example), `reverse_proxy <backend>:39230` with `flush_interval -1` |
| 3 | container `repopeek-mcp` | port 39230 on `127.0.0.1` (plus any address the override adds); volume `/data`; optional auth-module caller folder read-only at `/run/auth` |
| 4 | outbound | `git clone` / `git fetch` from github.com; module mode goes through the auth module socket |

Server config lives only in the server's `docker-compose.override.yml` (see the `.example`).
`deploy/deploy.sh` ships `HEAD` with `git archive` to `DEPLOY_HOST`, tags the previous image for rollback, builds,
starts and accepts (`/health` 200, `/mcp` 401, OAuth metadata 200 with the issuer `DEPLOY_PUBLIC_URL`, on the host's
loopback and at the public URL).

## Safety defaults (named protections)

| Protection | Mechanism |
|---|---|
| wrong-target access | `ALLOWED_REPOS` empty or unset refuses every repo; entries are `owner/name` or `owner/*` (case-insensitive) |
| wrong-target access | path with a `..` segment, absolute path, ref starting with `-`, glob with pathspec magic (leading `:`) refused; git always gets argument arrays, `--end-of-options` / `--`, and tree-ish `<sha>:<path>` |
| secret exposure | secret path patterns (any path segment, case-insensitive): `.env`, `.env.*`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12`, `*.pfx`, `credentials.json`, plus operator `REPOPEEK_SECRET_PATTERNS` are unconditionally blocked at every segment. `*secret*` alone is exempt only for terminal non-dot regular files matching `/^(?!\.).+\.(?:c4|machine\.json)$/iu` (directories including `list_files` trees and `grep` resolved trees, and non-terminal segments stay blocked). Diagram files (`.c4` / `.machine.json`) are scanned with `hasPrivateKey()` (aligned with BellTeam `src/member-secrets.mjs`) across `read_file`, `read_files`, `grep` (`context=0` and `context>0`, suppressed before building `hits=`), and `compare_commits` (base and head blobs, excluded via `:(exclude,literal)`). Absent from list_files, grep hits, and compare_commits (numstat read with `-z` NUL-separated unquoted paths and diff invoked with `:(literal)<kept>` plus `:(exclude,literal)<secret>` pathspecs so neither crafted filenames like `*`/`:...` nor file-to-directory transitions like `config` -> `config/.env` can widen the diff past the secret filter), refused by read_file/read_files and as a list/grep/compare path |
| secret exposure | GitHub token only via env for clone/fetch and the REST `Authorization` header (github mode), never in argv, URL or tool output; OAuth store encrypted |
| secret exposure | `read_image`: the same path checks and secret-path refusal as `read_file`; SVG is rendered in WebAssembly with no filesystem or network, so `<image href>` to a local path or URL is never loaded |
| data loss (an out-of-memory restart drops every caller's in-flight work, INC-OOM 2026-11-10) | one ceiling per in-memory read, `MEMORY_READ_MAX_BYTES` = 100 MiB (BellTeam message-assets `MAX_IMAGE_BYTES`, `src/utils/limits.ts`): git output buffer (`compare_commits` maps `ERR_CHILD_PROCESS_STDIO_MAXBUFFER` to a plain `ToolError`), `http-stream` blob body, pre-allocation `cat-file -s` check in `readBlob` (with remaining-budget accounting across `read_files` and `read_image(paths)` including rendered SVG PNG bytes); nothing is silently truncated |
| data loss (same) | `read_image` SVG render scaled so the longer side is at most 2048 px whatever size the SVG declares (a scale, never a refusal) |
| wrong-target access | REST calls use fixed paths built from the allowlisted repo and a 40-hex sha; module mode stays under the item base `/repos/<owner>/` |
| secret exposure | module mode: RepoPeek never holds the PAT; the auth module adds it to each GET and scrubs it from answers |
| wrong-target access | module mode: repo name and on-demand ref checked before they become a module path (no `..`, no `.` segment); the module enforces the item's base prefix and GET |
| unauthenticated access | server refuses to start unless trimmed `REPOPEEK_TOKEN_SHA256` is 64 hex chars; `/mcp` without a valid Bearer is 401; `/authorize` & `/register` require `redirect_uri` in `REPOPEEK_OAUTH_ALLOWED_REDIRECT_URIS` (empty = fail closed) and token-form mode requires the token on every authorization |

## Configuration (environment)

| Variable | Default | Meaning |
|---|---|---|
| `ALLOWED_REPOS` | empty (refuse all) | comma-separated `owner/name` or `owner/*` |
| `REPOPEEK_LOCAL_REPOS` | empty | comma-separated `owner/name=/path`; local mode (bare repo or checkout, never fetched). Every other allowed repo is github mode |
| `GITHUB_TOKEN` | unset | credential seam for github mode; unset = public repos only |
| `REPOPEEK_MODULE_ITEMS` | empty | comma-separated `owner=item` (e.g. `myorg=github-myorg`): every allowed, non-local repo of that owner is module mode, read through the auth module item `http <item>` on `REPOPEEK_AUTH_SOCKET` |
| `REPOPEEK_DATA_DIR` | `./data` (`/data` in Docker) | `oauth.enc`, `store-key.json`, `repos/` (github clones and module mirrors) |
| `REPOPEEK_FETCH_INTERVAL_SEC` | `300` | github fetch and module re-sync period; `0` disables the loop |
| `REPOPEEK_SECRET_PATTERNS` | empty | extra comma-separated secret patterns (`*` and `?` wildcards) |
| `REPOPEEK_LIST_MAX_ENTRIES` | `500` | list_files entry cap |
| `REPOPEEK_GREP_MAX_RESULTS` | `50` | grep default hit cap |
| `REPOPEEK_GREP_MAX_RESULTS_LIMIT` | `500` | hard max for the `max_results` argument |
| `REPOPEEK_GREP_LINE_MAX_CHARS` | `300` | grep line trim |
| `REPOPEEK_TOKEN_SHA256` | required | SHA-256 hex of the shared Bearer token |
| `REPOPEEK_PUBLIC_URL` | `http://localhost:<PORT>` | public origin advertised in OAuth metadata |
| `REPOPEEK_ACCESS_TEAM_DOMAIN`, `REPOPEEK_ACCESS_AUD`, `REPOPEEK_ACCESS_EMAILS` | unset | Cloudflare Access gate on `/authorize` (first two together; emails optional allow-list) |
| `REPOPEEK_OAUTH_ALLOWED_REDIRECT_URIS` | empty (refuse all OAuth `/authorize` & `/register`) | comma-separated exact OAuth `redirect_uri` allowlist bound by the operator |
| `REPOPEEK_AUTH_SOCKET` | unset | auth-module caller socket; when set the OAuth store key is module-wrapped; module mode sends its http op here |
| `REPOPEEK_WRAP_KEY_NAME` | unset | auth-module wrap key name, needed for the first wrap |
| `REPOPEEK_STORE_KEY` | unset | base64 32-byte OAuth store key when no auth socket is used |
| `PORT` | `39230` | HTTP port |
