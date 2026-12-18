# Module: `tools`

Owner: Sin (`bot-998a25a4`).
Source: `src/tools`.

## Provides
- Read-only Git MCP tools: `list_repos`, `list_files`, `read_file`, `read_files`, `grep`, `resolve_ref`, `compare_commits`, `read_image`.
- Read-only GitHub metadata tools: `list_open_pulls`, `get_commit_checks` (through `repo` `RepoSource.api`).
- Every tool returns plain `type: "text"` content except a successful `read_image` (text line + one image block; SVG rendered to PNG in WebAssembly), and enforces secret-path exclusion across listing, reading, searching, images, and diffs.
