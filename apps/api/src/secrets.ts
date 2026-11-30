import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

export function encryptionKey(value: string | undefined): Buffer {
  if (!value || !/^[\da-f]{64}$/i.test(value)) {
    throw new Error("CONNECTOR_ENCRYPTION_KEY must be 32 hex-encoded bytes");
  }
  return Buffer.from(value, "hex");
}

export function encryptScopedValue(key: Buffer, scope: string, value: string): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(scope));
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return [nonce, cipher.getAuthTag(), encrypted].map((part) => part.toString("base64url")).join(".");
}

export function decryptScopedValue(key: Buffer, scope: string, value: string): string {
  const [nonce, tag, encrypted] = value.split(".").map((part) => Buffer.from(part, "base64url"));
  const cipher = createDecipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(scope));
  cipher.setAuthTag(tag);
  return Buffer.concat([cipher.update(encrypted), cipher.final()]).toString("utf8");
}

export { encryptScopedValue as encryptCredential, decryptScopedValue as decryptCredential };

export function newProjectKey(): string {
  return `cn_${randomBytes(32).toString("base64url")}`;
}

export function hashProjectKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}
