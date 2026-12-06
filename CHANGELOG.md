# Changelog

All notable changes to **RepoPeek (`repopeek-mcp`)** will be documented in this file.

## [0.1.0] - 2026-12-06

### Added
- Read-only MCP server over Streamable HTTP (`/mcp`, stateless) with 5 tools: `list_repos`, `list_files`, `read_file`, `read_files`, and `grep`.
- Plain `type: "text"` output for all results and errors (compatible with Gemini custom MCP connectors).
- Deny-by-default `ALLOWED_REPOS` allowlist, secret-path filtering, and strict git ref/path validation.
- Source modes: public/private GitHub bare clones, local repositories, and optional auth-mediation module mode.
- Bearer token verification (SHA-256 only), OAuth 2.1 (DCR + PKCE S256) with AES-256-GCM encrypted store, and optional Cloudflare Access JWT verification on `/authorize`.
- Docker Compose setup, Caddy reverse-proxy example, deploy script, and GitHub Actions CI.
