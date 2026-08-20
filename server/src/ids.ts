import crypto from "node:crypto";

/** URL-safe, unpadded random identifier. 16 bytes ~= 128 bits of entropy. */
export function newId(bytes = 16): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Share-link token. Longer, because it is the only credential an uploader holds. */
export function newUploadToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
