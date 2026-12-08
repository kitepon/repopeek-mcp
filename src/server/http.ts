/**
 * RepoPeek MCP server - Streamable HTTP transport (stateless).
 *
 * Each POST /mcp builds a server + transport, handles one JSON-RPC message, and closes.
 * No Mcp-Session-Id. GET/DELETE are unused (405). GET /health is open.
 */

import { pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import express, { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

import { loadConfig, type Config } from '../repo/config.js';
import { RepoRegistry } from '../repo/repos.js';
import { registerTools } from '../tools/register.js';
import { StoreCipher } from '../utils/store-cipher.js';
import { accessConfigFromEnv, makeAccessVerifier, type AccessConfig } from './cf-access.js';
import { mountOAuth, parseAllowedRedirectUris, publicOrigin, sha256Hex } from './oauth.js';

export const DEFAULT_PORT = 39230;

export type HttpAppOptions = {
  config?: Config;
  registry?: RepoRegistry;
  /** Plain token, for tests only; production gives REPOPEEK_TOKEN_SHA256 (the token never enters the container). */
  authToken?: string;
  publicUrl?: string;
  disableOAuthRateLimit?: boolean;
  oauthStorePath?: string;
  cipher?: StoreCipher;
  /** Overrides REPOPEEK_ACCESS_* (tests). */
  access?: AccessConfig;
  /** Exact OAuth redirect URIs bound by the operator (tests; production uses REPOPEEK_OAUTH_ALLOWED_REDIRECT_URIS). */
  allowedRedirectUris?: string[];
};

const jsonRpcError = (code: number, message: string) => ({
  jsonrpc: '2.0' as const,
  error: { code, message },
  id: null,
});

export function createHttpApp(options: HttpAppOptions = {}): express.Express {
  const config = options.config ?? loadConfig();
  const registry = options.registry ?? new RepoRegistry(config);
  const tokenSha256 = options.authToken !== undefined
    ? (options.authToken ? sha256Hex(options.authToken) : '')
    : (process.env.REPOPEEK_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (tokenSha256 && !/^[0-9a-f]{64}$/.test(tokenSha256)) {
    throw new Error('REPOPEEK_TOKEN_SHA256 must be 64 hex characters (SHA-256 of the token)');
  }
  const publicUrl = publicOrigin(
    options.publicUrl ?? process.env.REPOPEEK_PUBLIC_URL ?? `http://localhost:${process.env.PORT || DEFAULT_PORT}`
  );

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '1mb' }));

  if (tokenSha256) {
    mountOAuth(app, {
      publicUrl,
      mcpTokenSha256: tokenSha256,
      disableRateLimit: options.disableOAuthRateLimit,
      storePath: options.oauthStorePath || join(config.dataDir, 'oauth.enc'),
      cipher: options.cipher ?? StoreCipher.fromEnv(config.dataDir),
      accessVerifier: (() => {
        const cfg = options.access ?? accessConfigFromEnv(process.env);
        return cfg ? makeAccessVerifier(cfg) : undefined;
      })(),
      allowedRedirectUris:
        options.allowedRedirectUris ?? parseAllowedRedirectUris(process.env.REPOPEEK_OAUTH_ALLOWED_REDIRECT_URIS),
    });
  } else if (options.authToken === undefined) {
    console.warn('[repopeek-mcp] WARNING: No REPOPEEK_TOKEN_SHA256 set. The MCP endpoint is completely open!');
  }

  app.post('/mcp', async (req: Request, res: Response) => {
    let server: McpServer | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      if (transport) void transport.close();
      if (server) void server.close();
    };
    try {
      server = new McpServer({
        name: 'repopeek-mcp',
        version: '0.1.0',
        description: 'Read-only code browsing and search over GitHub repositories; every result is plain text',
      });
      registerTools(server, { cfg: config, registry });
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.once('close', close);
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[repopeek-mcp] MCP request failed:', error);
      if (!res.headersSent) {
        res.status(500).json(jsonRpcError(-32603, 'Internal server error'));
      }
      close();
    }
  });

  app.get('/mcp', (_req: Request, res: Response) => {
    res.status(405).json(jsonRpcError(-32000, 'Method not allowed.'));
  });

  app.delete('/mcp', (_req: Request, res: Response) => {
    res.status(405).json(jsonRpcError(-32000, 'Method not allowed.'));
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'repopeek-mcp' });
  });

  return app;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(resolve(entry)).href;
}

if (isDirectRun()) {
  // Guard (unauthenticated access to private code): never listen open. Leaves by setting a valid 64-hex digest and restarting.
  const tokenDigest = (process.env.REPOPEEK_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(tokenDigest)) {
    console.error('[repopeek-mcp] REPOPEEK_TOKEN_SHA256 must be a 64-hex SHA-256 digest');
    process.exit(1);
  }
  const PORT = parseInt(process.env.PORT || String(DEFAULT_PORT), 10);
  const HOST = '0.0.0.0';
  const config = loadConfig();
  const registry = new RepoRegistry(config);
  if (!config.allowed.length) console.warn('[repopeek-mcp] ALLOWED_REPOS is empty: every repository is refused.');
  registry.startFetchLoop();
  createHttpApp({ config, registry }).listen(PORT, HOST, () => {
    console.log(`[repopeek-mcp] HTTP server listening on http://${HOST}:${PORT}/mcp`);
  });
}
