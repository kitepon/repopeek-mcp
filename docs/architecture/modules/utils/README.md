# Module: `utils`

Owner: Sin (`bot-998a25a4`).
Source: `src/utils`.

## Provides
- `auth-module`: Unix-socket client (`callAuth`, `moduleGet`, `moduleGetStream`) for BellTeam `auth-mediation` (`wrap`/`unwrap`, `http`, and `http-stream` up to 64 MiB for large blobs).
- `store-cipher` & `encrypted-json`: AES-256-GCM encrypted OAuth store persistence (`RPM1`).
