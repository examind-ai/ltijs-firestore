import crypto from 'node:crypto';

export interface Encrypted {
  iv: string;
  data: string;
}

// The scheme ltijs has always used (AES-256-CBC under the SHA-256 of the
// key), so one key reads both the v6 documents and the ones written here.
const cipherKey = (secret: string) =>
  crypto.createHash('sha256').update(secret).digest();

export function encrypt(data: string, secret: string): Encrypted {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(
    'aes-256-cbc',
    cipherKey(secret),
    iv,
  );
  return {
    iv: iv.toString('hex'),
    data: cipher.update(data, 'utf8', 'hex') + cipher.final('hex'),
  };
}

export function decrypt(
  { iv, data }: Encrypted,
  secret: string,
): string {
  const decipher = crypto.createDecipheriv(
    'aes-256-cbc',
    cipherKey(secret),
    Buffer.from(iv, 'hex'),
  );
  return (
    decipher.update(data, 'hex', 'utf8') + decipher.final('utf8')
  );
}
