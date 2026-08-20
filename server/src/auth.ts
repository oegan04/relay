import crypto from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db.js";
import { getSetting, setSetting } from "./db.js";
import { newId, timingSafeEqualStrings } from "./ids.js";

const scrypt = promisify(crypto.scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 } as const;
const PASSWORD_SETTING = "admin_password";
export const SESSION_COOKIE = "relay_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64, { ...SCRYPT_PARAMS, maxmem: 64 * 1024 * 1024 });
  return ["scrypt", SCRYPT_PARAMS.N, SCRYPT_PARAMS.r, SCRYPT_PARAMS.p, salt.toString("base64url"), key.toString("base64url")].join(
    "$",
  );
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const N = Number.parseInt(parts[1] ?? "", 10);
  const r = Number.parseInt(parts[2] ?? "", 10);
  const p = Number.parseInt(parts[3] ?? "", 10);
  const salt = Buffer.from(parts[4] ?? "", "base64url");
  const expected = Buffer.from(parts[5] ?? "", "base64url");
  if (!Number.isFinite(N) || !Number.isFinite(r) || !Number.isFinite(p) || expected.length === 0) return false;
  const key = await scrypt(password, salt, expected.length, { N, r, p, maxmem: 256 * 1024 * 1024 });
  return crypto.timingSafeEqual(key, expected);
}

/**
 * Ensure an admin password exists. Returns a generated one-time password when
 * the operator did not supply RELAY_ADMIN_PASSWORD, so a fresh install is never
 * left wide open.
 */
export async function ensureAdminPassword(db: Db, configured: string | null): Promise<string | null> {
  if (configured) {
    await setAdminPassword(db, configured);
    return null;
  }
  if (getSetting(db, PASSWORD_SETTING)) return null;
  const generated = crypto.randomBytes(12).toString("base64url");
  await setAdminPassword(db, generated);
  return generated;
}

export async function setAdminPassword(db: Db, password: string): Promise<void> {
  setSetting(db, PASSWORD_SETTING, await hashPassword(password));
}

export async function checkAdminPassword(db: Db, password: string): Promise<boolean> {
  const stored = getSetting(db, PASSWORD_SETTING);
  if (!stored) return false;
  return verifyPassword(password, stored);
}

export function createSession(db: Db): { id: string; expiresAt: number } {
  const id = newId(32);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  db.prepare("INSERT INTO admin_sessions (id, created_at, expires_at) VALUES (?, ?, ?)").run(id, now, expiresAt);
  db.prepare("DELETE FROM admin_sessions WHERE expires_at < ?").run(now);
  return { id, expiresAt };
}

export function sessionIsValid(db: Db, id: string): boolean {
  const row = db
    .prepare<[string], { id: string; expires_at: number }>("SELECT id, expires_at FROM admin_sessions WHERE id = ?")
    .get(id);
  if (!row) return false;
  if (row.expires_at < Date.now()) {
    destroySession(db, id);
    return false;
  }
  return timingSafeEqualStrings(row.id, id);
}

export function destroySession(db: Db, id: string): void {
  db.prepare("DELETE FROM admin_sessions WHERE id = ?").run(id);
}

export { SESSION_TTL_MS };
