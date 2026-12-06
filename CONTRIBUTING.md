# Contributing to RepoPeek

Thank you for your interest in contributing to **RepoPeek (`repopeek-mcp`)**.

## Design Principles

- **Keep the surface minimal:** RepoPeek intentionally exposes **5 read-only tools** (`list_repos`, `list_files`, `read_file`, `read_files`, `grep`). Please do not propose write tools here — write workflows belong in [RepoPatch](https://github.com/kitepon/repopatch-mcp).
- **Plain-text contract:** Every tool result (errors included) must be plain `type: "text"` content.
- **Update diagrams with code:** Changes to architecture or tool contracts must update [docs/architecture.md](docs/architecture.md) and [docs/tools.md](docs/tools.md) in the same PR.

## Local Checks

Before opening a pull request, run:

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
```
