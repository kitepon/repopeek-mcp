/**
 * Encrypted JSON blob (StoreCipher v2 layout). Never log plaintext.
 */

import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { StoreCipher } from './store-cipher.js';

export async function readEncryptedJson(path: string, cipher: StoreCipher): Promise<unknown | undefined> {
  let data: Buffer;
  try {
    data = await readFile(path);
  } catch (err: unknown) {
    if (err && typeof err === 'object' && (err as { code?: string }).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
  return JSON.parse((await cipher.decrypt(data)).toString('utf8')) as unknown;
}

export async function writeEncryptedJson(path: string, cipher: StoreCipher, value: unknown): Promise<void> {
  await writeEncryptedBytes(path, await cipher.encrypt(Buffer.from(JSON.stringify(value), 'utf8')));
}

/** Atomic 0600 write of already-encrypted bytes. */
export async function writeEncryptedBytes(path: string, bytes: Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, bytes, { mode: 0o600 });
  await rename(tmp, path);
}
