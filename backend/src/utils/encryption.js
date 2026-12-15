import crypto from 'crypto';
import { config } from '../config/index.js';

const PREFIX = 'enc:v1:';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

let cachedKey = null;

function getEncryptionKey() {
  if (cachedKey) return cachedKey;

  const secret = config.messageEncryptionKey || config.jwtSecret;
  if (/^[0-9a-fA-F]{64}$/.test(secret)) {
    cachedKey = Buffer.from(secret, 'hex');
  } else {
    cachedKey = crypto.createHash('sha256').update(String(secret)).digest();
  }
  return cachedKey;
}

/**
 * Encrypts a plaintext string using AES-256-GCM.
 * Returns a prefixed string `enc:v1:<iv>:<authTag>:<ciphertext>`.
 */
export function encryptText(plainText) {
  if (
    plainText === null ||
    plainText === undefined ||
    typeof plainText !== 'string'
  ) {
    return plainText;
  }

  // Avoid double-encrypting if already encrypted
  if (plainText.startsWith(PREFIX)) {
    return plainText;
  }

  const key = getEncryptionKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(plainText, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return `${PREFIX}${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;
}

/**
 * Decrypts a string produced by `encryptText`.
 * Gracefully returns plaintext if the value is not in encrypted format (legacy data).
 */
export function decryptText(cipherText) {
  if (
    cipherText === null ||
    cipherText === undefined ||
    typeof cipherText !== 'string'
  ) {
    return cipherText;
  }

  if (!cipherText.startsWith(PREFIX)) {
    return cipherText;
  }

  try {
    const payload = cipherText.slice(PREFIX.length);
    const parts = payload.split(':');
    if (parts.length !== 3) {
      return cipherText;
    }

    const [ivB64, tagB64, dataB64] = parts;
    const key = getEncryptionKey();
    const iv = Buffer.from(ivB64, 'base64');
    const authTag = Buffer.from(tagB64, 'base64');
    const encrypted = Buffer.from(dataB64, 'base64');

    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);

    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]);
    return decrypted.toString('utf8');
  } catch (err) {
    console.warn('Failed to decrypt message text:', err.message);
    return '[Unable to decrypt message]';
  }
}
