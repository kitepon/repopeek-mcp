/**
 * Self-hosted MCP OAuth (DCR + PKCE S256), ported from repopeek-mcp. Login secret is the shared Bearer token.
 * Access tokens stay on this server.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type Express, type Request, type Response } from 'express';
import { readEncryptedJson, writeEncryptedJson } from '../utils/encrypted-json.js';
import type { AccessVerifier } from './cf-access.js';
import type { StoreCipher } from '../utils/store-cipher.js';
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';

const CODE_TTL_MS = 10 * 60 * 1000;

export type OAuthMountOptions = {
  publicUrl: URL;
  /** REPOPEEK_TOKEN_SHA256: a verifier only, the token itself never enters this process. */
  mcpTokenSha256: string;
  disableRateLimit?: boolean;
  storePath: string;
  cipher: StoreCipher;
  /** When set, a valid Cloudflare Access assertion on /authorize replaces typing the MCP token. */
  accessVerifier?: AccessVerifier;
  /** Exact OAuth redirect URIs bound by the operator. Empty = refuse all /register and /authorize requests. */
  allowedRedirectUris?: string[];
};

export function parseAllowedRedirectUris(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((uri) => new URL(uri).href);
}

const OAUTH_STORE_VERSION = 1 as const;

type OAuthDiskPayload = {
  version: typeof OAUTH_STORE_VERSION;
  clients: Record<string, OAuthClientInformationFull>;
  access: Record<string, AccessRecord>;
  refresh: Record<string, RefreshRecord>;
  trustedClientIds: string[];
};

type CodeRecord = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource?: string;
  expiresAt: number;
};

type AccessRecord = {
  clientId: string;
  scopes: string[];
  resource?: string;
};

type RefreshRecord = {
  clientId: string;
  scopes: string[];
  resource?: string;
};

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function tokenEquals(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

function newSecret(): string {
  return randomBytes(32).toString('base64url');
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

function field(name: string, value: string | undefined): string {
  if (!value) return '';
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

function loginPage(req: Request, error: string): string {
  const src = (req.method === 'POST' ? req.body : req.query) as Record<string, unknown>;
  const read = (key: string): string | undefined => {
    const v = src?.[key];
    return typeof v === 'string' ? v : undefined;
  };
  const err = error ? `<p class="err">${escapeHtml(error)}</p>` : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>repopeek-mcp</title>
<style>
body{font-family:system-ui,sans-serif;background:#111;color:#eee;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}
form{background:#1c1c1c;padding:24px;border-radius:12px;width:min(420px,92vw);display:flex;flex-direction:column;gap:12px}
label{font-size:14px}
input[type=password]{padding:10px;border-radius:8px;border:1px solid #444;background:#111;color:#eee}
button{padding:10px;border:0;border-radius:8px;background:#eee;color:#111;font-weight:600;cursor:pointer}
.err{color:#f88;margin:0}
p{margin:0;color:#aaa;font-size:13px}
</style></head><body>
<form method="post" action="/authorize">
<h1 style="margin:0 0 4px;font-size:20px">repopeek-mcp</h1>
<p>Enter the MCP token to connect this connector.</p>
${err}
<label>MCP token
<input type="password" name="password" autocomplete="current-password" required>
</label>
${field('client_id', read('client_id'))}
${field('redirect_uri', read('redirect_uri'))}
${field('response_type', read('response_type') ?? 'code')}
${field('code_challenge', read('code_challenge'))}
${field('code_challenge_method', read('code_challenge_method') ?? 'S256')}
${field('state', read('state'))}
${field('scope', read('scope'))}
${field('resource', read('resource'))}
<button type="submit">Connect</button>
</form></body></html>`;
}

class MemoryClientsStore implements OAuthRegisteredClientsStore {
  readonly clients = new Map<string, OAuthClientInformationFull>();

  constructor(
    private readonly ready: () => Promise<void>,
    private readonly persist: () => Promise<void>,
    private readonly isAllowedRedirectUri: (uri: string) => boolean
  ) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    await this.ready();
    return this.clients.get(clientId);
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>
  ): Promise<OAuthClientInformationFull> {
    await this.ready();
    const full = client as OAuthClientInformationFull;
    if (!Array.isArray(full.redirect_uris) || full.redirect_uris.length === 0 || !full.redirect_uris.every((u) => this.isAllowedRedirectUri(u))) {
      throw new InvalidClientMetadataError('redirect_uri is not allowed by server configuration');
    }
    this.clients.set(full.client_id, full);
    await this.persist();
    return full;
  }
}

export class McpTokenOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: MemoryClientsStore;
  private readonly codes = new Map<string, CodeRecord>();
  private readonly access = new Map<string, AccessRecord>();
  private readonly refresh = new Map<string, RefreshRecord>();
  private readonly allowedRedirectUris: Set<string>;
  private loaded: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly mcpTokenSha256: string,
    private readonly resource: string,
    private readonly storePath: string,
    private readonly cipher: StoreCipher,
    private readonly accessVerifier?: AccessVerifier,
    allowedRedirectUris: string[] = []
  ) {
    this.allowedRedirectUris = new Set(allowedRedirectUris.map((u) => new URL(u).href));
    this.clientsStore = new MemoryClientsStore(
      () => this.ensureLoaded(),
      () => this.persist(),
      (uri) => this.isAllowedRedirectUri(uri)
    );
  }

  isAllowedRedirectUri(uri: string | undefined): boolean {
    if (!uri || this.allowedRedirectUris.size === 0) return false;
    try {
      return this.allowedRedirectUris.has(new URL(uri).href);
    } catch {
      return false;
    }
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    await this.ensureLoaded();
    if (!this.isAllowedRedirectUri(params.redirectUri)) {
      res.status(403).json({
        error: 'unauthorized_client',
        error_description: 'redirect_uri is not allowed by server configuration',
      });
      return;
    }
    const req = res.req as Request;
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const passwordOk = Boolean(password) && tokenEquals(sha256Hex(password), this.mcpTokenSha256);
    const assertion = req.header('cf-access-jwt-assertion');
    if (this.accessVerifier) {
      // Access configured: it is the only gate (fail closed, like CallBridge). A request that reached the origin without Access is a bypass.
      const ok = Boolean(assertion) && (await this.accessVerifier(assertion!).then(() => true, () => false));
      if (!ok) {
        res.status(403).json({ error: 'access_denied', error_description: 'Cloudflare Access sign-in as the owner is required' });
        return;
      }
    } else if (!passwordOk) {
      res.status(200).type('html').send(loginPage(req, password ? 'Wrong token' : ''));
      return;
    }
    if (params.scopes?.length && (params.scopes.length !== 1 || params.scopes[0] !== 'mcp')) {
      throw new InvalidScopeError('Only the mcp scope is supported');
    }
    if (params.resource && params.resource.href !== this.resource) {
      throw new InvalidTargetError('Only this MCP resource is supported');
    }
    const code = newSecret();
    this.codes.set(code, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      scopes: ['mcp'],
      resource: this.resource,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    const target = new URL(params.redirectUri);
    target.searchParams.set('code', code);
    if (params.state !== undefined) target.searchParams.set('state', params.state);
    res.redirect(target.toString());
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    await this.ensureLoaded();
    const rec = this.codes.get(authorizationCode);
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < Date.now()) {
      throw new InvalidGrantError('Invalid authorization code');
    }
    return rec.codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL
  ): Promise<OAuthTokens> {
    await this.ensureLoaded();
    const rec = this.codes.get(authorizationCode);
    this.codes.delete(authorizationCode);
    if (!rec || rec.clientId !== client.client_id || rec.expiresAt < Date.now()) {
      throw new InvalidGrantError('Invalid authorization code');
    }
    if (redirectUri !== rec.redirectUri) {
      throw new InvalidGrantError('redirect_uri mismatch');
    }
    if (resource && resource.href !== rec.resource) {
      throw new InvalidGrantError('resource mismatch');
    }
    return this.issueTokens(rec.clientId, rec.scopes, rec.resource);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL
  ): Promise<OAuthTokens> {
    await this.ensureLoaded();
    const rec = this.refresh.get(refreshToken);
    this.refresh.delete(refreshToken);
    if (rec) await this.persist();
    if (!rec || rec.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid refresh token');
    }
    if (resource && resource.href !== rec.resource) {
      throw new InvalidGrantError('resource mismatch');
    }
    if (scopes && (scopes.length !== 1 || scopes[0] !== 'mcp')) {
      throw new InvalidGrantError('scope mismatch');
    }
    const nextScopes = rec.scopes;
    return this.issueTokens(rec.clientId, nextScopes, rec.resource);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    await this.ensureLoaded();
    const rec = this.access.get(token);
    if (!rec) {
      throw new Error('Invalid or expired token');
    }
    return {
      token,
      clientId: rec.clientId,
      scopes: rec.scopes,
      resource: rec.resource ? new URL(rec.resource) : undefined,
    };
  }

  async revokeToken(_client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    await this.ensureLoaded();
    this.access.delete(request.token);
    this.refresh.delete(request.token);
    await this.persist();
  }

  isStaticToken(token: string): boolean {
    return tokenEquals(sha256Hex(token), this.mcpTokenSha256);
  }

  /**
   * ChatGPT caches DCR client_id and will not register again.
   * Unknown client_id + redirect_uri at /authorize is adopted as a public client.
   * Do not fetch URL client_ids (SSRF).
   */
  async adoptClient(clientId: string, redirectUri?: string): Promise<void> {
    if (!clientId || !this.isAllowedRedirectUri(redirectUri)) return;
    const allowedUri = redirectUri!;
    await this.ensureLoaded();
    const existing = this.clientsStore.clients.get(clientId);
    if (existing) {
      if (existing.redirect_uris.includes(allowedUri)) return;
      const host = redirectHost(allowedUri);
      if (host && existing.redirect_uris.some((uri) => redirectHost(uri) === host)) {
        existing.redirect_uris = [...existing.redirect_uris, allowedUri];
        await this.persist();
      }
      return;
    }
    this.clientsStore.clients.set(clientId, {
      client_id: clientId,
      redirect_uris: [allowedUri],
      token_endpoint_auth_method: 'none',
    } as OAuthClientInformationFull);
    await this.persist();
  }

  private async issueTokens(clientId: string, scopes: string[], resource?: string): Promise<OAuthTokens> {
    const accessToken = newSecret();
    const refreshToken = newSecret();
    this.access.set(accessToken, { clientId, scopes, resource });
    this.refresh.set(refreshToken, { clientId, scopes, resource });
    await this.persist();
    return {
      access_token: accessToken,
      token_type: 'bearer',
      scope: scopes.join(' '),
      refresh_token: refreshToken,
    };
  }

  private ensureLoaded(): Promise<void> {
    if (!this.loaded) {
      this.loaded = this.loadFromDisk().catch((err) => {
        this.loaded = undefined; // a failed load must not stick: next request retries after recovery
        throw err;
      });
    }
    return this.loaded;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn, fn);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private persist(): Promise<void> {
    return this.enqueue(async () => {
      const clients: Record<string, OAuthClientInformationFull> = {};
      for (const [id, client] of this.clientsStore.clients) {
        clients[id] = client;
      }
      const access: Record<string, AccessRecord> = {};
      for (const [token, rec] of this.access) access[token] = rec;
      const refresh: Record<string, RefreshRecord> = {};
      for (const [token, rec] of this.refresh) refresh[token] = rec;
      const payload: OAuthDiskPayload = {
        version: OAUTH_STORE_VERSION,
        clients,
        access,
        refresh,
        trustedClientIds: [],
      };
      await writeEncryptedJson(this.storePath, this.cipher, payload);
    });
  }

  private async loadFromDisk(): Promise<void> {
    const raw = await readEncryptedJson(this.storePath, this.cipher);
    if (raw === undefined) return;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('oauth store: unrecognized file format');
    }
    const rec = raw as {
      version?: unknown;
      clients?: unknown;
      access?: unknown;
      refresh?: unknown;
      trustedClientIds?: unknown;
    };
    if (rec.version !== OAUTH_STORE_VERSION) {
      throw new Error(`oauth store: unsupported version ${String(rec.version)}`);
    }
    if (rec.clients && typeof rec.clients === 'object' && !Array.isArray(rec.clients)) {
      for (const [id, client] of Object.entries(rec.clients as Record<string, OAuthClientInformationFull>)) {
        if (client && typeof client === 'object' && typeof client.client_id === 'string') {
          this.clientsStore.clients.set(id, client);
        }
      }
    }
    if (rec.access && typeof rec.access === 'object' && !Array.isArray(rec.access)) {
      for (const [token, value] of Object.entries(rec.access as Record<string, AccessRecord>)) {
        if (value && typeof value.clientId === 'string' && Array.isArray(value.scopes)) {
          this.access.set(token, { clientId: value.clientId, scopes: value.scopes, resource: value.resource });
        }
      }
    }
    if (rec.refresh && typeof rec.refresh === 'object' && !Array.isArray(rec.refresh)) {
      for (const [token, value] of Object.entries(rec.refresh as Record<string, RefreshRecord>)) {
        if (value && typeof value.clientId === 'string' && Array.isArray(value.scopes)) {
          this.refresh.set(token, { clientId: value.clientId, scopes: value.scopes, resource: value.resource });
        }
      }
    }
  }
}

function redirectHost(uri: string): string | undefined {
  try {
    return new URL(uri).hostname;
  } catch {
    return undefined;
  }
}

export function publicOrigin(raw: string): URL {
  const u = new URL(raw);
  return new URL(`${u.protocol}//${u.host}`);
}

export function mountOAuth(app: Express, options: OAuthMountOptions): McpTokenOAuthProvider {
  const issuerUrl = publicOrigin(options.publicUrl.href);
  const resourceServerUrl = new URL('/mcp', issuerUrl);
  const provider = new McpTokenOAuthProvider(
    options.mcpTokenSha256,
    resourceServerUrl.href,
    options.storePath,
    options.cipher,
    options.accessVerifier,
    options.allowedRedirectUris
  );
  const rateLimit = options.disableRateLimit ? false : undefined;

  app.use('/authorize', express.urlencoded({ extended: false }), (req, _res, next) => {
    const src = (req.method === 'POST' ? req.body : req.query) as Record<string, unknown>;
    const clientId = typeof src.client_id === 'string' ? src.client_id : '';
    const redirectUri = typeof src.redirect_uri === 'string' ? src.redirect_uri : undefined;
    void provider.adoptClient(clientId, redirectUri).then(() => next(), next);
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      resourceServerUrl,
      resourceName: 'repopeek-mcp',
      scopesSupported: ['mcp'],
      authorizationOptions: { rateLimit },
      clientRegistrationOptions: { rateLimit, clientSecretExpirySeconds: 0 },
      tokenOptions: { rateLimit },
      revocationOptions: { rateLimit },
    })
  );

  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(resourceServerUrl);

  app.use('/mcp', (req, res, next) => {
    const header = req.headers.authorization || '';
    const [scheme, token] = header.split(' ');
    if (!scheme || scheme.toLowerCase() !== 'bearer' || !token) {
      res.setHeader(
        'WWW-Authenticate',
        `Bearer realm="repopeek-mcp", resource_metadata="${resourceMetadataUrl}", scope="mcp"`
      );
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    if (provider.isStaticToken(token)) {
      next();
      return;
    }
    void provider
      .verifyAccessToken(token)
      .then((auth) => {
        if (auth.resource?.href !== resourceServerUrl.href || !auth.scopes.includes('mcp')) {
          throw new Error('Token is not valid for this MCP resource');
        }
        next();
      })
      .catch(() => {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer realm="repopeek-mcp", error="invalid_token", resource_metadata="${resourceMetadataUrl}", scope="mcp"`
        );
        res.status(401).json({ error: 'Unauthorized' });
      });
  });

  return provider;
}
