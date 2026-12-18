# Module: `tools`

Owner: Sin (`bot-998a25a4`).
Source: `src/tools`.

## Provides
- Read-only Git MCP tools: `list_repos`, `list_files`, `read_file`, `read_files`, `grep`, `resolve_ref`, `compare_commits`.
- Every tool returns plain `type: "text"` content only and enforces secret-path exclusion across listing, reading, searching, and diffs.
