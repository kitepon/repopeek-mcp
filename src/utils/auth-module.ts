/**
 * Client for the BellTeam authentication module's caller socket (wrap/unwrap, and the http op for module mode).
 * The module holds the key; this process only hands it bytes and gets bytes back.
 * Wire: one JSON line per connection, answer is one JSON line, then the module closes.
 */

import { connect } from 'node:net';
import { MEMORY_READ_MAX_BYTES } from './limits.js';

export type AuthRequest =
  | { op: 'wrap' | 'unwrap'; name: string; data: string; aad?: string }
  // The module adds the item's credential; only accept and user-agent pass its safe header list here.
  | { op: 'http' | 'http-stream'; name: string; method: 'GET'; path: string; headers: Record<string, string> };

type Answer = { outcome?: string; error?: string; data?: string; status?: number; body?: string; truncated?: boolean };

const RETRY_BACKOFF_MS = [500, 1000, 2000];
const DOWN_MESSAGE = 'The authentication module is not running.';

class ModuleDown extends Error {}

function once(socketPath: string, request: AuthRequest, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    let buf = '';
    const fail = (err: Error) => {
      sock.destroy();
      reject(err);
    };
    sock.setTimeout(timeoutMs, () => fail(new ModuleDown('auth module: timed out')));
    sock.on('connect', () => sock.write(JSON.stringify(request) + '\n'));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
    });
    sock.on('error', (err: NodeJS.ErrnoException) => {
      fail(err.code === 'ENOENT' || err.code === 'ECONNREFUSED' ? new ModuleDown(`auth module: socket unavailable (${err.code})`) : err);
    });
    sock.on('close', () => {
      let res: Answer;
      try {
        res = JSON.parse(buf.split('\n')[0] ?? '');
      } catch {
        reject(new Error('auth module: unreadable answer'));
        return;
      }
      if (res.outcome === 'granted') {
        resolve(res);
      } else if (res.error === DOWN_MESSAGE) {
        reject(new ModuleDown(`auth module: ${DOWN_MESSAGE}`));
      } else {
        // The module gives no detail on purpose; pass its outcome and error through, never request data.
        reject(new Error(`auth module: ${res.outcome ?? 'no outcome'}${res.error ? ` (${res.error})` : ''}`));
      }
    });
  });
}

type CallOptions = { backoffMs?: number[]; timeoutMs?: number };

/** One request; retries with backoff only while the module is down. Resolves the granted answer. */
async function ask(socketPath: string, request: AuthRequest, opts: CallOptions, timeoutMs: number): Promise<Answer> {
  const backoff = opts.backoffMs ?? RETRY_BACKOFF_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await once(socketPath, request, opts.timeoutMs ?? timeoutMs);
    } catch (err) {
      if (!(err instanceof ModuleDown) || attempt >= backoff.length) throw err;
      await new Promise((r) => setTimeout(r, backoff[attempt]));
    }
  }
}

/** Sends one wrap/unwrap request. Returns the base64 answer. */
export async function callAuth(socketPath: string, request: AuthRequest, opts: CallOptions = {}): Promise<string> {
  const res = await ask(socketPath, request, opts, 10_000);
  if (typeof res.data !== 'string') throw new Error('auth module: unreadable answer');
  return res.data;
}

export type ModuleResponse = { status: number; body: Buffer; truncated: boolean };

/** GET through the module's http op (item `http <item>`); `path` is relative to the item's base. */
export async function moduleGet(
  socketPath: string,
  item: string,
  path: string,
  accept: string,
  opts: CallOptions = {}
): Promise<ModuleResponse> {
  const headers = { accept, 'user-agent': 'repopeek-mcp' };
  const res = await ask(socketPath, { op: 'http', name: item, method: 'GET', path, headers }, opts, 60_000);
  if (typeof res.status !== 'number' || typeof res.body !== 'string') throw new Error('auth module: unreadable answer');
  return { status: res.status, body: Buffer.from(res.body, 'base64'), truncated: res.truncated === true };
}

const DEFAULT_STREAM_MAX_BYTES = MEMORY_READ_MAX_BYTES;

/**
 * Streaming GET through the module's `http-stream` op for blobs larger than the ~11 MiB `http` op cap
 * (e.g. >11 MiB `.xcstrings` JSON files). Wire: first JSON line `{"outcome":"granted"}`, then binary frames
 * `[tag 1B][len 4B BE][payload]` (5=status/headers JSON, 1=body chunk, 4=heartbeat, 3=exit code "0").
 */
export function moduleGetStream(
  socketPath: string,
  item: string,
  path: string,
  accept: string,
  maxBytes = DEFAULT_STREAM_MAX_BYTES,
  timeoutMs = 120_000
): Promise<ModuleResponse> {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const req: AuthRequest = { op: 'http-stream', name: item, method: 'GET', path, headers: { accept, 'user-agent': 'repopeek-mcp' } };
    let buf: Buffer = Buffer.alloc(0);
    let headerDone = false;
    let status = 0;
    let exitCode: string | undefined;
    let totalBytes = 0;
    let exceeded = false;
    let settled = false;
    const chunks: Buffer[] = [];

    const finish = (err?: Error, res?: ModuleResponse) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(res!);
    };

    sock.setTimeout(timeoutMs, () => finish(new Error('auth module: http-stream timed out')));
    sock.on('connect', () => sock.write(JSON.stringify(req) + '\n'));
    sock.on('error', (err: NodeJS.ErrnoException) => finish(err));
    sock.on('data', (chunk: Buffer) => {
      if (settled) return;
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      if (!headerDone) {
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        let first: Answer;
        try {
          first = JSON.parse(buf.subarray(0, nl).toString('utf8'));
        } catch {
          finish(new Error('auth module: unreadable http-stream header'));
          return;
        }
        if (first.outcome !== 'granted') {
          finish(new Error(`auth module: ${first.outcome ?? 'no outcome'}${first.error ? ` (${first.error})` : ''}`));
          return;
        }
        buf = buf.subarray(nl + 1);
        headerDone = true;
      }
      while (buf.length >= 5) {
        const tag = buf[0]!;
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        const payload = buf.subarray(5, 5 + len);
        buf = buf.subarray(5 + len);
        if (tag === 5) {
          try {
            const meta = JSON.parse(payload.toString('utf8')) as { status?: number };
            if (typeof meta.status === 'number') status = meta.status;
          } catch {
            finish(new Error('auth module: unreadable http-stream status frame'));
            return;
          }
        } else if (tag === 1) {
          totalBytes += payload.length;
          if (totalBytes > maxBytes) {
            exceeded = true;
            finish(undefined, { status: status || 200, body: Buffer.alloc(0), truncated: true });
            return;
          }
          chunks.push(Buffer.from(payload));
        } else if (tag === 3) {
          exitCode = payload.toString('utf8').trim();
        }
      }
    });
    sock.on('close', () => {
      if (settled || exceeded) return;
      if (!headerDone || !status || exitCode !== '0') {
        finish(new Error(`auth module: http-stream failed (status=${status}, exit=${exitCode ?? 'none'})`));
        return;
      }
      finish(undefined, { status, body: Buffer.concat(chunks, totalBytes), truncated: false });
    });
  });
}
