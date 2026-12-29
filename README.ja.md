<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/repopeek-mcp/main/.github/og.png" width="100%" alt="RepoPeek — 月夜の石のバルコニーから真鍮の望遠鏡で南京錠のかかったガラスの書庫を覗くシロフクロウ">
  <br>
  <sub><em>書庫の鍵を開けず外から隅々まで見通す、読み取り専用の観測を表しています。</em></sub>
</p>

# RepoPeek (`repopeek-mcp`)

[![CI](https://github.com/kitepon/repopeek-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/kitepon/repopeek-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](package.json)
[![Release](https://img.shields.io/github/v/release/kitepon/repopeek-mcp)](https://github.com/kitepon/repopeek-mcp/releases)
[![Glama](https://glama.ai/mcp/servers/kitepon/repopeek-mcp/badge)](https://glama.ai/mcp/servers/kitepon/repopeek-mcp)

[English](README.md) · **日本語**

[RepoPatch（書き込み用ペア）](https://github.com/kitepon/repopatch-mcp) · [ツール仕様](docs/tools.md) · [アーキテクチャ](docs/architecture.md) · [セキュリティ](SECURITY.md) · [コントリビュート](CONTRIBUTING.md) · [リリース](https://github.com/kitepon/repopeek-mcp/releases) · [MIT ライセンス](LICENSE)

**bare `git` 経由で動く最小権限・読み取り専用の GitHub MCP サーバー（10ツール）。全出力をプレーンテキスト（`read_image` のみ画像ブロック付き）で返し、既定ですべて拒否します。**

[kitepon.dev](https://kitepon.dev/#systems)所属の[クオ](https://x.com/QLyun35332)が開発・運営しています。

> **[kitepon](https://kitepon.dev) GitHub MCP ペアの片翼です:**
> **RepoPeek**（読み取り専用・10ツール〔main〕／本リポジトリ）＋ **[RepoPatch](https://github.com/kitepon/repopatch-mcp)**（差分コミット・Draft PR 用・5ツール）。
> 読み取りと書き込みを小さな2つのサーバーへ分離し、普段の AI セッションには読み取りだけ、編集時だけ書き込みを接続できます。

---

## なぜ RepoPeek か

1. **影響範囲の分離:** 多くの AI セッションで必要なのはコード閲覧だけです。RepoPeek は**書き込みツールを一切持たず**、bare `git` オブジェクトのみを直接参照します（作業ツリーもシェルも使いません）。`ALLOWED_REPOS` に明示されていないリポジトリはすべて拒否します。
2. **プレーンテキストの確実性:** エラーを含むすべての応答を `type: "text"` で返します（`read_image` のみ PNG/JPEG/WebP または PNG 化 SVG の `type: "image"` ブロックを単一 `path` / 一括 `paths[]` で返却）。MCP の `resource` ブロックを落としてしまう Web コネクタ（Gemini のカスタム MCP コネクタ等）でも、ファイル本文が欠けずに届きます。

### 公式 GitHub MCP との比較

| 項目 | 公式 GitHub MCP | RepoPeek + RepoPatch |
|---|---|---|
| ツール数 | 1サーバーに約50個以上 | **読み取り 10 個**（RepoPeek・main）＋ **書き込み 5 個**（RepoPatch） |
| 読み書きトークンの分離 | 共通トークン | **完全分離**（読み取り専用 PAT と書き込み用 PAT） |
| 大容量ファイルの編集 | 全文送信の `push_files` / `create_or_update_file`（出力上限で途切れやすい） | **サーバー側差分パッチ**（`old_text -> new_text`、1コミット原子 push） |
| デフォルトブランチ・強制 push 保護 | プロンプトや運用ルール頼み | **サーバー側でハード拒否**（`main`/`master`/`default_branch`、`force: false`、秘密パス拒否） |
| Web コネクタ互換性（Gemini 等） | `resource` と JSON が混在 | **プレーン `type: "text"`**（画像ブロックは `read_image` のみ） |

### ペアの全体像

```mermaid
flowchart LR
  Client["AI クライアント（Gemini / Claude / Cursor / Codex）"]
  Peek["RepoPeek（読み取り 10 ツール）<br/>bare git · プレーンテキスト + read_image"]
  Patch["RepoPatch（書き込み 5 ツール）<br/>ブランチ · 原子差分 · Draft PR"]
  GH["GitHub（リポジトリ / Git Data API）"]

  Client -- "list / read / grep" --> Peek
  Peek -- "読み取り専用 PAT または公開 clone" --> GH
  Client -- "create_branch / patch_files / PR" --> Patch
  Patch -- "書き込み用 PAT（非デフォルトのみ）" --> GH
```

---

## 提供ツール（読み取り専用・10個）

| ツール | 役割 |
|---|---|
| `list_repos` | `ALLOWED_REPOS` で許可されたリポジトリとデフォルトブランチを一覧表示 |
| `list_files` | ファイルとディレクトリを再帰一覧（秘密ファイルや vendor ディレクトリは除外） |
| `read_file` | 行番号つきでファイルを取得（`start_line` / `end_line` 対応、100 MiB メモリ上限） |
| `read_files` | 複数ファイルを一括取得（任意の `max_total_chars`、100 MiB メモリ上限） |
| `grep` | `git grep` で検索（固定文字列・拡張正規表現・glob・前後行コンテキスト対応） |
| `resolve_ref` | ブランチ・タグ・ref を 40 桁コミット SHA とコミット日時へ解決 |
| `compare_commits` | 2コミット間の変更ファイル一覧と unified diff を取得（秘密ファイル除外、100 MiB メモリ上限） |
| `list_open_pulls` | GitHub のオープンな PR 一覧を取得 |
| `get_commit_checks` | 指定した 40 桁 SHA の CI チェック実行・ステータス・総合判定を取得 |
| `read_image` | 1枚（`path`）または複数枚（`paths[]`）の PNG/JPEG/WebP/SVG 画像を取得（SVG は PNG 化） |

### 呼び出し例（`grep`）

```json
{
  "name": "grep",
  "arguments": {
    "repo": "octocat/Hello-World",
    "query": "Hello",
    "glob": "*.md"
  }
}
```

```text
README:1: Hello World!
```

詳細仕様: [ツール契約](docs/tools.md) · [アーキテクチャとデータフロー](docs/architecture.md) · [配備ガイド](deploy/README.md)

---

## クイックスタート（Docker Compose）

```sh
git clone https://github.com/kitepon/repopeek-mcp.git && cd repopeek-mcp

TOKEN=$(openssl rand -base64 32)          # Bearer トークン（パスワード管理ツールに保管）
cat > docker-compose.override.yml <<EOF
services:
  repopeek-mcp:
    environment:
      - ALLOWED_REPOS=octocat/Hello-World
      - REPOPEEK_TOKEN_SHA256=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
      - REPOPEEK_STORE_KEY=$(openssl rand -base64 32)
EOF

docker compose up -d --build
curl -s http://127.0.0.1:39230/health      # {"status":"ok","service":"repopeek-mcp"}
```

既定で `127.0.0.1:39230` で待ち受け、`REPOPEEK_TOKEN_SHA256` が未設定だと起動しません。設定に書くのはトークンの SHA-256 だけです。全オプションは [docker-compose.override.yml.example](docker-compose.override.yml.example) を参照してください。

### Node.js で直接起動（Node.js 20+ と `git`）

```sh
npm ci && npm run build
export REPOPEEK_TOKEN_SHA256=$(printf %s "$TOKEN" | sha256sum | cut -d' ' -f1)
export REPOPEEK_STORE_KEY=$(openssl rand -base64 32) ALLOWED_REPOS=octocat/Hello-World
npm start   # http://0.0.0.0:39230/mcp
```

---

## MCP クライアント接続

### 静的 Bearer ヘッダー（Cursor / Claude Code / Codex / Streamable HTTP クライアント）

```json
{
  "mcpServers": {
    "repopeek": {
      "url": "https://repopeek.example.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_TOKEN"
      }
    }
  }
}
```

### OAuth 2.1 対応 Web コネクタ（Gemini 等）

1. HTTPS の背後に配備し、`REPOPEEK_PUBLIC_URL=https://<your-host>` と、許可するクライアントの `REPOPEEK_OAUTH_ALLOWED_REDIRECT_URIS`（カンマ区切り、完全一致）を設定します。
2. カスタム MCP コネクタに `https://<your-host>/mcp` を登録します。
3. クライアントが DCR + PKCE S256 で自動登録し、`/authorize` を開きます（Cloudflare Access 設定時は Access 認証、未設定時は Bearer 入力画面）。
4. `"list_repos を呼んで"` から `list_files` / `read_file` / `grep` を試せます。

---

## セキュリティ設計

- **完全読み取り専用:** 書き込みツールはありません。
- **許可リスト制:** `ALLOWED_REPOS` が空なら全リポジトリを拒否します。
- **秘密ファイルの除外:** `.env`、`.env.*`、`*.pem`、`*.key`、`*secret*`、`id_rsa*`、`id_ed25519*`、`*.p12`、`*.pfx`、`credentials.json` および `REPOPEEK_SECRET_PATTERNS` は一覧・検索から隠し、読み込みも拒否します。
- **入力検証:** `-` 始まりや `:` を含む ref、`..`、絶対パス、pathspec マジックを拒否します。
- **認証:** `/mcp` は Bearer 必須（サーバー側は SHA-256 のみ保持）、OAuth 2.1 トークンは AES-256-GCM で暗号化保存します。

脆弱性報告は [SECURITY.md](SECURITY.md) を参照してください。環境変数の一覧は [README.md（英語）](README.md#configuration) に記載しています。

## 開発・テスト

```sh
npm ci
npm run lint
npm run typecheck
npm run build
npm test
```

PR 作成前に [CONTRIBUTING.md](CONTRIBUTING.md) を確認してください。

## 掲載ディレクトリ

- [Glama MCP Directory](https://glama.ai/mcp/servers/kitepon/repopeek-mcp)

## ライセンス

[MIT](LICENSE) — [kitepon.dev](https://kitepon.dev)
