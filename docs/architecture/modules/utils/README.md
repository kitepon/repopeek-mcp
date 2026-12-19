# Module: `utils`

Owner: Sin (`bot-998a25a4`).
Source: `src/utils`.

## Provides
- `auth-module`: Unix-socket client (`callAuth`, `moduleGet`, `moduleGetStream`) for BellTeam `auth-mediation` (`wrap`/`unwrap`, `http`, and `http-stream` up to the in-memory ceiling for large blobs).
- `limits`: `MEMORY_READ_MAX_BYTES` (100 MiB = BellTeam message-assets `MAX_IMAGE_BYTES`), the one ceiling per in-memory read (git output buffer, `http-stream` body, `readBlob` size refusal); protects repopeek-mcp from out-of-memory (INC-OOM 2026-11-10). Over it, that one read is refused with a plain message; nothing is cut.
- `store-cipher` & `encrypted-json`: AES-256-GCM encrypted OAuth store persistence (`RPM1`).
