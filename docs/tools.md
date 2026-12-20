# RepoPeek tool contract

Ten read-only tools. Every result, including errors, is one or more `{"type": "text"}` content blocks; errors set
`isError: true`. The one exception is a successful `read_image`: alternating text and `{"type": "image"}`
blocks (one pair for `path`, or one pair per succeeding item for `paths`). No result ever contains a resource or embedded resource.

Common arguments:

- `repo`: `owner/name`, must match `ALLOWED_REPOS` (`owner/name` or `owner/*`, case-insensitive).
- `ref`: branch, tag or commit; default `HEAD` (the default branch of a bare clone). Resolved once to a commit;
  output headers show `ref (short sha)`. A ref starting with `-` or containing `:` is refused.
  Module mode (`source=module`): the default branch is the last synced snapshot; any other branch, tag or GitHub
  commit sha is looked up through the auth module on each call. Headers show `ref (GitHub <full sha>)`, the GitHub
  commit the snapshot mirrors, and there is no history, so `HEAD~1` or `main^` are not found. When the last sync of
  the default branch failed and GitHub may be ahead, a default-branch result starts with
  `WARNING: stale mirror, GitHub is at <sha>; the last sync (<ISO time>) failed: <reason>` (`GitHub may be ahead`
  when the sync failed before it learned GitHub's sha). A file larger than the auth module's answer cap is not
  mirrored: list_files shows it as `(too large to mirror)`, read_file refuses it, grep skips it and says so.
- `path`: repository-relative, `/`-separated. Leading `./` and trailing `/` are ignored; `""` or `.` is the root.
  A `..` segment or a leading `/` is refused.

Secret paths: any path segment matching (case-insensitive) `.env`, `.env.*`, `*.pem`, `*.key`, `*secret*`, `id_rsa*`,
`id_ed25519*`, `*.p12`, `*.pfx`, `credentials.json` or a `REPOPEEK_SECRET_PATTERNS` entry. They never appear in
list_files or grep output and are refused by read_file / read_files and as a list_files / grep `path`.

Caps: defaults come from env vars. Argument caps (`max_total_chars`, `max_results`) are clamped to the hard max from env.

## list_repos()

No arguments. Output:

```
Allowed repositories:
kitepon/BellTeam  default_branch=main  source=local
kitepon/tools  default_branch=main  source=github
kitepon/app  default_branch=main  github=<40-hex sha>  source=module
Patterns (any repository of the owner; pass the full owner/name):
kitepon/*
```

`source` is `local`, `github` or `module` (read through an auth module, owners in `REPOPEEK_MODULE_ITEMS`).
A github-mode repo whose clone failed (or a module-mode repo whose first sync failed) shows `unavailable (<reason>)`
instead of `default_branch`. A module-mode row names the mirrored GitHub commit (`github=`) and ends with the
stale warning above when its last sync failed. A module mirror whose repository GitHub answers 404 for is deleted
by the sync loop and leaves the list. With only `owner/*` patterns and nothing cloned yet, the repository list reads
`(none yet)`. For `owner/*` patterns, repositories appear once they have been cloned or synced: the module item's
base (`/repos/<owner>`) offers no repository list, so module mode cannot enumerate the owner's repositories. Empty allowlist:
`No repositories are allowed (ALLOWED_REPOS is empty).` (not an error).

## list_files(repo, path?, ref?, max_depth?)

`git ls-tree -r -t -l -z <sha>[:<path>]`. `max_depth` (>= 1) counts levels below `path`; default unlimited.
Directories end with `/`; files show their size. Excluded: secret paths and anything under a directory named
`.git`, `node_modules`, `vendor`, `bower_components`, `dist`, `build`, `target`, `.next`, `.nuxt`, `__pycache__`,
`.venv`, `venv`, `.tox`, `.gradle`, `Pods`, `coverage`, `.cache` (relative to `path`, so listing such a directory
explicitly works). Cap `REPOPEEK_LIST_MAX_ENTRIES` (500); when over, the shallowest entries are kept.

```
kitepon/BellTeam@main (1a2b3c4) path=/ entries=3
docs/
docs/architecture.md  (5120 bytes)
README.md  (900 bytes)
```

Truncated: `[truncated: showing 500 of 3012 entries, shallowest first; pass path or max_depth to narrow]`.

## read_file(repo, path, ref?, start_line?, end_line?)

`git cat-file blob <sha>:<path>` (same bytes as `git show <sha>:<path>`, without textconv). Lines are 1-based
(`start_line` default 1, `end_line` default last line). No default character truncation cap; bounded only by the
100 MiB in-memory ceiling (`MEMORY_READ_MAX_BYTES`, refused before reading if larger).

```
kitepon/BellTeam@main (1a2b3c4) README.md lines 1-2 of 2
1	# BellTeam
2	...
```

Empty file: header with `lines 0 of 0` and `(empty file)`.
Binary (a NUL byte in the first 8000 bytes): `kitepon/BellTeam@main (1a2b3c4) logo.png` + `[binary file, 4096 bytes; content not shown]` (not an error).

## read_files(repo, paths[], ref?, max_total_chars?)

Reads each path (string or `{path, start_line?, end_line?}`) like read_file. One text block per path. No default
character truncation cap; cumulative reads are bounded by the 100 MiB in-memory ceiling (`MEMORY_READ_MAX_BYTES`,
checked before each blob is read). If `max_total_chars` is explicitly passed, a file that hits the remaining budget
gets the truncation hint and files after the budget is spent are named in one last block:
`Skipped, total cap of N chars reached; read them with read_file: a, b`. A per-file problem
(not found, secret, invalid path, over ceiling) is reported in that file's block as `<path>: Error: ...` and does not fail the call;
`isError` is set only if no file could be read.

## grep(repo, query, path?, glob?, ref?, max_results?, regex?)

`git grep -n -I -z --no-color (-F | -E) -e <query> <sha>[:<path>] [-- <glob>]`. Fixed string by default;
`regex: true` uses POSIX extended regex. `glob` is a git pathspec wildcard (e.g. `*.ts`; `*` also matches `/`);
a glob starting with `:` or containing a `..` segment is refused. `path` may be a directory (searched as the tree
`<sha>:<dir>`) or a single file (only that file is searched; `glob` is ignored). Binary files are skipped. Hits in secret paths are
dropped. Cap `REPOPEEK_GREP_MAX_RESULTS` (50), argument clamped to `REPOPEEK_GREP_MAX_RESULTS_LIMIT` (500); each line
trimmed to `REPOPEEK_GREP_LINE_MAX_CHARS` (300) with `...`.

```
kitepon/BellTeam@main (1a2b3c4) grep "createApp" (fixed) path=src hits=2
src/server.ts:10: export function createApp() {
test/app.test.ts:3: import { createApp } from '../src/server.js';
```

No hits: header plus `No matches.` More hits than the cap:
`[stopped at max_results=50; narrow with path or glob, or raise max_results (hard max 500)]`.

## Error texts (isError: true)

| Case | Text |
|---|---|
| empty allowlist | `Error: no repositories are allowed (ALLOWED_REPOS is empty).` |
| bad repo syntax | `Error: repo must be "owner/name", got "<repo>".` |
| not allowed | `Error: repository "<repo>" is not in ALLOWED_REPOS. Call list_repos to see what is available.` |
| github clone failed | `Error: could not clone <repo> from GitHub (missing, private without GITHUB_TOKEN, or network error).` |
| module sync failed | `Error: could not sync <repo> through the auth module (<reason>).` (reason: the module's refusal, `GitHub answered <status>: <message>`, `answer to <path> was truncated`, an id mismatch, or `REPOPEEK_AUTH_SOCKET is not set`); the previous synced state keeps serving |
| local source broken | `Error: the local source for <repo> is not a readable git repository (check REPOPEEK_LOCAL_REPOS).` |
| ref starts with `-` | `Error: invalid ref "<ref>": refs may not start with "-".` |
| ref contains `:` | `Error: invalid ref "<ref>": refs may not contain ":".` |
| ref unknown | `Error: ref "<ref>" not found in <repo>.` |
| `..` segment | `Error: invalid path "<path>": ".." segments are not allowed.` |
| absolute path | `Error: invalid path "<path>": absolute paths are not allowed.` |
| glob magic | `Error: invalid glob "<glob>": pathspec magic (leading ":") is not allowed.` |
| secret path | `Error: "<path>" matches a secret-file pattern and is blocked.` |
| file too large to mirror (module mode) | `Error: "<path>" at <ref> (GitHub <sha>) is too large to mirror through the auth module, so it cannot be read here.` |
| missing path | `Error: "<path>" not found at <ref> (<short sha>).` |
| read_file on a directory | `Error: "<path>" is a directory; use list_files.` |
| list_files on a file | `Error: "<path>" is a file; use read_file.` |
| bad line range | `Error: start_line <n> is past the end of the file (<total> lines).` / `Error: end_line must be >= start_line.` |
| invalid arguments | the MCP SDK's `Input validation error: ...` text |
| anything else | `Error: git failed (<first stderr line>).` |

## list_open_pulls(repo)

GitHub REST `GET /repos/<owner>/<name>/pulls?state=open&per_page=100&page=N` (up to 10 pages) through the repo's
credential route (module mode: the auth module item; github mode: `GITHUB_TOKEN`). A local-mode repo is refused:
`Error: <repo> is a local source with no GitHub API; ...`.

```
kitepon/app open pull requests: 1
#7 Fix it  feat -> main  head=<40-hex sha>  by quolu  updated 2026-12-18T00:00:00Z
```

`open pull requests: 0` with no further lines when none are open. Over 1000: the count ends with `+` and a last line says only
the first 1000 are listed.

## get_commit_checks(repo, sha)

`sha` must be a full 40-character commit SHA (case-insensitive; `resolve_ref` returns one); refs are refused. Reads
`/commits/<sha>/check-runs` (up to 10 pages of 100) and the combined `/commits/<sha>/status`.

```
kitepon/app checks for <sha>
verdict: green (check_runs=2, statuses=0)
check_runs:
- test  completed/success  app=github-actions  completed_at=2026-12-18T00:01:00Z
statuses:
- ci/legacy  success  All good
```

`verdict`: `failing` if any check run concluded `failure`, `timed_out`, `cancelled`, `action_required`,
`startup_failure` or `stale`, or any status is `failure`/`error`; else `pending` if any run is not `completed` or any status
is not `success`; `none` when nothing is reported; otherwise `green`. GitHub 404 (unknown commit or repo):
`Error: GitHub answered 404 for ...`.

## read_image(repo, path? | paths?, ref?)

Reads one image (`path`) or a batch of images (`paths[]`, mutually exclusive with `path`) like read_file (same path,
secret and module-mode checks) and returns alternating text + image blocks:

```
[{"type": "text", "text": "kitepon/app@main (1a2b3c4) assets/icon.png image/png 48x32 1234 bytes"},
 {"type": "image", "data": "<base64>", "mimeType": "image/png"}]
```

- PNG, JPEG and WebP are recognised by their header bytes and returned as stored; the text gives the natural
  `width x height` and byte size.
- `*.svg` is rendered to PNG (WebAssembly renderer: no filesystem, no network, no fonts, so `<text>` is not drawn and
  `<image href>` to a local path or URL is never loaded). The longer side is capped at 2048 px. Text:
  `... icon.svg image/svg+xml 48x32 210 bytes; rendered as image/png 48x32 301 bytes`.
- Batch `paths[]`: resolves the commit once; per-file failures stay as `<path>: Error: ...` text blocks (`isError: true`
  only if every path fails). Cumulative payload bytes (including rendered SVG PNG bytes) are bounded by the 100 MiB
  in-memory ceiling (`MEMORY_READ_MAX_BYTES`, checked before reading each blob).
- Refused: passing both `path` and `paths`, passing neither / empty `paths`, any other format (`not a PNG, JPEG, WebP or SVG image`), an SVG that does not parse (`not a renderable SVG`), or a
  file/batch over the 100 MiB in-memory ceiling (`over the 104857600-byte in-memory ceiling`; same refusal for every file read).
