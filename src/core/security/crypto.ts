import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * AES-256-GCM with versioned keys, for secrets at rest (OAuth tokens, PKCE verifiers).
 * Blob layout: iv (12 bytes) | auth tag (16 bytes) | ciphertext. The key version is
 * stored next to the blob. Associated data binds a ciphertext to its owner (e.g.
 * `userId:provider:access`), so it cannot be copied onto another user's row.
 */
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface EncryptionKeyring {
  current: string;
  keys: Map<string, Buffer>;
}

export class CryptoError extends Error {}

/** Parses `v1:<base64 32 bytes>,v2:<base64 32 bytes>`. */
export function parseKeyring(spec: string, current: string): EncryptionKeyring {
  const keys = new Map<string, Buffer>();
  for (const part of spec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const idx = part.indexOf(':');
    if (idx < 1) throw new CryptoError('ENCRYPTION_KEYS entries must look like v1:<base64>');
    const version = part.slice(0, idx);
    const key = Buffer.from(part.slice(idx + 1), 'base64');
    if (key.length !== 32)
      throw new CryptoError(`Encryption key ${version} must be 32 bytes (base64-encoded)`);
    if (keys.has(version)) throw new CryptoError(`Duplicate encryption key version ${version}`);
    keys.set(version, key);
  }
  if (!keys.has(current))
    throw new CryptoError(`ENCRYPTION_KEY_CURRENT=${current} is not in ENCRYPTION_KEYS`);
  return { current, keys };
}

export class SecretBox {
  constructor(private readonly keyring: EncryptionKeyring) {}

  get currentVersion(): string {
    return this.keyring.current;
  }

  encrypt(plaintext: string, aad: string): { data: Buffer; keyVersion: string } {
    const key = this.keyring.keys.get(this.keyring.current)!;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(aad, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    return {
      data: Buffer.concat([iv, cipher.getAuthTag(), ciphertext]),
      keyVersion: this.keyring.current,
    };
  }

  decrypt(data: Buffer, keyVersion: string, aad: string): string {
    const key = this.keyring.keys.get(keyVersion);
    if (!key) throw new CryptoError(`Unknown encryption key version ${keyVersion}`);
    if (data.length < IV_BYTES + TAG_BYTES) throw new CryptoError('Ciphertext is too short');
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(data.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    try {
      return Buffer.concat([
        decipher.update(data.subarray(IV_BYTES + TAG_BYTES)),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new CryptoError('Decryption failed (wrong key, tampered data or mismatched owner)');
    }
  }

  /** True if the blob should be re-encrypted with the current key. */
  needsRotation(keyVersion: string): boolean {
    return keyVersion !== this.keyring.current;
  }
}
