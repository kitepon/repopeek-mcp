# Module: `tools`

Owner: Sin (`bot-998a25a4`).
Source: `src/tools`.

## Provides
- Read-only Git MCP tools: `list_repos`, `list_files`, `read_file`, `read_files`, `grep`, `resolve_ref`, `compare_commits`, `read_image`.
- Read-only GitHub metadata tools: `list_open_pulls`, `get_commit_checks` (through `repo` `RepoSource.api`).
- Every tool returns plain `type: "text"` content except a successful `read_image` (alternating text + image blocks for single `path` or batch `paths[]`; SVG rendered to PNG in WebAssembly), and enforces secret-path exclusion across listing, reading, searching, images, and diffs. File and diff reads (`read_file`, `read_files`, `compare_commits`) have no low default char caps and are bounded by the single 100 MiB `MEMORY_READ_MAX_BYTES` in-memory ceiling.
