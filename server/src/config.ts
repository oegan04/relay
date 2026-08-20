import path from "node:path";
import crypto from "node:crypto";

export interface Config {
  host: string;
  port: number;
  /** Root directory for the SQLite database, staged chunks and stored objects. */
  dataDir: string;
  /** Directory holding the built web client, served when it exists. */
  webDir: string;
  /** Secret used to sign the admin session cookie. */
  sessionSecret: string;
  /** Password for the single admin account, hashed on first boot. */
  adminPassword: string | null;
  /** Bytes per upload chunk advertised to clients. */
  chunkSize: number;
  /** Hard ceiling on a single original. Defaults to 64 GiB. */
  maxFileSize: number;
  /** Generate poster thumbnails with ffmpeg for the admin gallery. */
  thumbnails: boolean;
  /** Read technical metadata (codec, bitrate, duration) with ffprobe. */
  probeMedia: boolean;
  /** Trust X-Forwarded-* headers. Enable only behind a reverse proxy you control. */
  trustProxy: boolean;
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  }
  return parsed;
}

function boolFromEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  return ["1", "true", "yes", "on"].includes(raw.toLowerCase());
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const dataDir = path.resolve(overrides.dataDir ?? process.env.RELAY_DATA_DIR ?? "./data");
  return {
    host: overrides.host ?? process.env.RELAY_HOST ?? "0.0.0.0",
    port: overrides.port ?? intFromEnv("RELAY_PORT", 8787),
    dataDir,
    webDir: path.resolve(
      overrides.webDir ?? process.env.RELAY_WEB_DIR ?? path.join(import.meta.dirname, "../../web/dist"),
    ),
    sessionSecret:
      overrides.sessionSecret ?? process.env.RELAY_SESSION_SECRET ?? crypto.randomBytes(32).toString("hex"),
    adminPassword: overrides.adminPassword ?? process.env.RELAY_ADMIN_PASSWORD ?? null,
    chunkSize: overrides.chunkSize ?? intFromEnv("RELAY_CHUNK_SIZE", 8 * 1024 * 1024),
    maxFileSize: overrides.maxFileSize ?? intFromEnv("RELAY_MAX_FILE_SIZE", 64 * 1024 * 1024 * 1024),
    thumbnails: overrides.thumbnails ?? boolFromEnv("RELAY_THUMBNAILS", true),
    probeMedia: overrides.probeMedia ?? boolFromEnv("RELAY_PROBE_MEDIA", true),
    trustProxy: overrides.trustProxy ?? boolFromEnv("RELAY_TRUST_PROXY", false),
  };
}
