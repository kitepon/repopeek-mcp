/**
 * Cloudflare Access gate for /authorize. Verifies Cf-Access-Jwt-Assertion (RFC 7519) against the team JWKS:
 * signature, issuer, aud, expiry, and an e-mail allow-list. Only /authorize sits behind Access; /mcp, /token,
 * /register and /.well-known stay outside it, so non-browser OAuth traffic is never redirected to an Access login.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

export type AccessVerifier = (jwt: string) => Promise<string>;

export type AccessConfig = {
  teamDomain: string; // e.g. example.cloudflareaccess.com
  aud: string;
  emails: string[]; // empty = no extra e-mail check
  /** Tests only; production uses the team's remote JWKS. */
  jwks?: JWTVerifyGetKey;
};

export function accessConfigFromEnv(env: NodeJS.ProcessEnv): AccessConfig | undefined {
  const teamDomain = (env.REPOPEEK_ACCESS_TEAM_DOMAIN ?? '').trim().replace(/^https:\/\//, '').replace(/\/+$/, '');
  const aud = (env.REPOPEEK_ACCESS_AUD ?? '').trim();
  if (!teamDomain && !aud) return undefined;
  if (!teamDomain || !aud) throw new Error('REPOPEEK_ACCESS_TEAM_DOMAIN and REPOPEEK_ACCESS_AUD must be set together');
  // Optional extra check. Unset: the Access app's own policy decides who gets a JWT for this aud.
  const emails = (env.REPOPEEK_ACCESS_EMAILS ?? '')
    .split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
  return { teamDomain, aud, emails };
}

/** Resolves to the verified e-mail, or rejects. */
export function makeAccessVerifier(cfg: AccessConfig): AccessVerifier {
  const issuer = `https://${cfg.teamDomain}`;
  const jwks = cfg.jwks ?? createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  return async (jwt) => {
    const { payload } = await jwtVerify(jwt, jwks, { issuer, audience: cfg.aud });
    const email = typeof payload.email === 'string' ? payload.email.toLowerCase() : '';
    if (cfg.emails.length && !cfg.emails.includes(email)) throw new Error('Access identity not allowed');
    return email;
  };
}
