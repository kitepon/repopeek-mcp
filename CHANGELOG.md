# Changelog

All notable changes to **RepoPeek (`repopeek-mcp`)** will be documented in this file.

## [Unreleased]

### Fixed
- Module mode: a file larger than the auth module's answer cap no longer freezes the whole mirror. The rest of the tree syncs, and the tools name the file as too large to mirror.
- Module mode: after a failed sync, default-branch results and `list_repos` carry a stale warning with GitHub's head sha and the error. Headers name the mirrored GitHub commit.
- Module mode: a mirror whose repository GitHub answers 404 for is removed by the sync loop.

## [0.1.0] - 2026-12-06

### Added
- Read-only MCP server over Streamable HTTP (`/mcp`, stateless) with 5 tools: `list_repos`, `list_files`, `read_file`, `read_files`, and `grep`.
- Plain `type: "text"` output for all results and errors (compatible with Gemini custom MCP connectors).
- Deny-by-default `ALLOWED_REPOS` allowlist, secret-path filtering, and strict git ref/path validation.
- Source modes: public/private GitHub bare clones, local repositories, and optional auth-mediation module mode.
- Bearer token verification (SHA-256 only), OAuth 2.1 (DCR + PKCE S256) with AES-256-GCM encrypted store, and optional Cloudflare Access JWT verification on `/authorize`.
- Docker Compose setup, Caddy reverse-proxy example, deploy script, and GitHub Actions CI.
