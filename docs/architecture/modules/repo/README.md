# Module: `repo`

Owner: Sin (`bot-998a25a4`).
Source: `src/repo`.

## Provides
- `repos`: `RepoRegistry` (allowlist gate, local/github/module sources, background fetch loop, on-demand refresh, on-demand missing-blob self-heal, committer timestamp lookup).
- `RepoSource.api`: GitHub REST GET under `/repos/<owner>/<name>/` (module mode via `moduleApiGet` on the auth module item; github mode via `GITHUB_TOKEN`; absent for local mode).
- `module-sync`: GitHub bare mirror sync over `auth-mediation` (`http` + `http-stream` fallback up to the 100 MiB in-memory ceiling for blobs over the `http` op answer).
- `git` & `config`: Safe `execFile`/`spawn` git wrappers, path/ref validation, secret-path filtering (`*secret*` exempt only for terminal non-dot `.c4`/`.machine.json` regular files; `ALWAYS_SECRET_PATTERNS` and operator `REPOPEEK_SECRET_PATTERNS` stay unconditionally blocked) and `hasPrivateKey()` content guard.
