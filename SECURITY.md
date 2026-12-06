# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in **RepoPeek (`repopeek-mcp`)**, please report it responsibly instead of opening a public issue.

- **Email:** `contact@kitepon.dev`
- **Include:** affected version/commit, reproduction steps or proof of concept, and potential impact.

We will acknowledge receipt promptly and coordinate a fix and disclosure timeline.

## Scope

Security issues in scope include:
- Bypassing `ALLOWED_REPOS` or secret-path filtering
- Command or git argument injection
- Authentication, OAuth 2.1, or Cloudflare Access verification bypass
- Credential leakage in logs, errors, or tool output
