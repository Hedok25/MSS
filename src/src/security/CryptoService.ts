/**
 * CryptoService — AES-256-GCM encryption for sensitive secrets.
 *
 *  - The key comes from `ENCRYPTION_KEY` (32 bytes, hex).
 *  - Each `encrypt()` call generates a fresh random IV (12 bytes) and an
 *    authentication tag (16 bytes). Both are stored alongside the ciphertext
 *    in `encrypted_secrets` (iv / auth_tag columns, base64).
 *  - `decrypt({ encrypted_value, iv, auth_tag })` reconstructs the cipher.
 *
 * The cipher object is stored verbatim in Postgres — never in plain text.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../config/index.js';
import { moduleLogger } from '../core/logger/index.js';
import { postgres } from '../database/PostgresManager.js';

const log = moduleLogger('CryptoService');

export interface CipherBlob {
  /** base64 ciphertext */
  encrypted_value: string;
  /** base64 IV (12 bytes) */
  iv: string;
  /** base64 GCM auth tag (16 bytes) */
  auth_tag: string;
}

export class CryptoService {
  private readonly key: Buffer;

  constructor() {
    const raw = Buffer.from(config.ENCRYPTION_KEY, 'hex');
    if (raw.length !== 32) {
      // The config layer already validates length, but we double-check here so
      // CryptoService can be unit-tested in isolation without env.
      throw new Error(`ENCRYPTION_KEY must decode to 32 bytes, got ${raw.length}`);
    }
    this.key = raw;
    log.info('crypto service initialised (AES-256-GCM)');
  }

  encrypt(plaintext: string): CipherBlob {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return {
      encrypted_value: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      auth_tag: tag.toString('base64'),
    };
  }

  decrypt(blob: CipherBlob): string {
    const iv = Buffer.from(blob.iv, 'base64');
    const tag = Buffer.from(blob.auth_tag, 'base64');
    const data = Buffer.from(blob.encrypted_value, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]);
    return plain.toString('utf8');
  }

  /**
   * Hash-then-store helper: encrypts `value` and upserts it into
   * `encrypted_secrets` under `keyName`. `updatedBy` is the acting user id.
   */
  async store(keyName: string, value: string, updatedBy?: number): Promise<void> {
    const blob = this.encrypt(value);
    await postgres.query(
      `
      INSERT INTO encrypted_secrets (key_name, encrypted_value, iv, auth_tag, updated_by, updated_at)
      VALUES ($1, $2, $3, $4, $5, now())
      ON CONFLICT (key_name) DO UPDATE
        SET encrypted_value = EXCLUDED.encrypted_value,
            iv              = EXCLUDED.iv,
            auth_tag        = EXCLUDED.auth_tag,
            updated_by      = EXCLUDED.updated_by,
            updated_at      = now()
      `,
      [keyName, blob.encrypted_value, blob.iv, blob.auth_tag, updatedBy ?? null],
    );
    log.info({ keyName }, 'secret stored (encrypted)');
  }

  /** Read & decrypt a secret by key name. Returns null when not stored yet. */
  async load(keyName: string): Promise<string | null> {
    const row = await postgres.one<{
      encrypted_value: string;
      iv: string;
      auth_tag: string;
    }>('SELECT encrypted_value, iv, auth_tag FROM encrypted_secrets WHERE key_name = $1', [
      keyName,
    ]);
    if (!row) return null;
    return this.decrypt(row);
  }

  /** Load many secrets in one round-trip; returns a map keyed by name. */
  async loadMany(keyNames: string[]): Promise<Record<string, string>> {
    if (keyNames.length === 0) return {};
    const rows = await postgres.many<{
      key_name: string;
      encrypted_value: string;
      iv: string;
      auth_tag: string;
    }>(
      'SELECT key_name, encrypted_value, iv, auth_tag FROM encrypted_secrets WHERE key_name = ANY($1)',
      [keyNames],
    );
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key_name] = this.decrypt(r);
    return out;
  }
}

export const cryptoService = new CryptoService();

