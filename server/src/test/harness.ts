import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { buildApp, type RelayApp } from "../app.js";
import { loadConfig } from "../config.js";
import { setAdminPassword } from "../auth.js";

export const ADMIN_PASSWORD = "test-password";

export interface Harness extends RelayApp {
  dataDir: string;
  cleanup: () => Promise<void>;
  login: () => Promise<string>;
}

export async function createHarness(overrides: Parameters<typeof loadConfig>[0] = {}): Promise<Harness> {
  const dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), "relay-test-"));
  const config = loadConfig({
    dataDir,
    webDir: path.join(dataDir, "no-web"),
    sessionSecret: "test-secret-test-secret-test-secret",
    chunkSize: 1024,
    thumbnails: false,
    probeMedia: false,
    ...overrides,
  });
  const built = await buildApp(config);
  await setAdminPassword(built.db, ADMIN_PASSWORD);

  return {
    ...built,
    dataDir,
    cleanup: async () => {
      await built.close();
      await fsp.rm(dataDir, { recursive: true, force: true });
    },
    login: async () => {
      const response = await built.app.inject({
        method: "POST",
        url: "/api/admin/session",
        payload: { password: ADMIN_PASSWORD },
      });
      if (response.statusCode !== 200) throw new Error(`login failed: ${response.statusCode} ${response.body}`);
      const cookie = response.headers["set-cookie"];
      const raw = Array.isArray(cookie) ? cookie[0] : cookie;
      if (!raw) throw new Error("no session cookie returned");
      return raw.split(";")[0]!;
    },
  };
}

export function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Deterministic pseudo-random payload standing in for camera footage. */
export function fakeMedia(size: number, seed = 1): Buffer {
  const buffer = Buffer.allocUnsafe(size);
  let state = seed >>> 0;
  for (let index = 0; index < size; index += 1) {
    state = (state * 1103515245 + 12345) >>> 0;
    buffer[index] = (state >>> 16) & 0xff;
  }
  return buffer;
}

export interface UploadedFile {
  assetId: string;
  sha256: string;
  bytes: Buffer;
  filename: string;
}

/** Drive the full portal upload flow the way the browser client does. */
export async function uploadFile(
  harness: Harness,
  token: string,
  options: { filename: string; bytes: Buffer; contentType?: string; sendChecksum?: boolean; sourceHint?: string },
): Promise<UploadedFile> {
  const digest = sha256(options.bytes);
  const begin = await harness.app.inject({
    method: "POST",
    url: `/api/portal/${token}/uploads`,
    payload: {
      filename: options.filename,
      size: options.bytes.length,
      contentType: options.contentType ?? "video/quicktime",
      sha256: options.sendChecksum === false ? null : digest,
      sourceHint: options.sourceHint ?? "files-app",
    },
  });
  if (begin.statusCode >= 400) throw new Error(`begin failed: ${begin.statusCode} ${begin.body}`);
  const body = begin.json() as
    | { status: "complete"; assetId: string }
    | { status: "ready"; upload: { id: string; chunkSize: number; totalChunks: number } };

  if (body.status === "complete") {
    return { assetId: body.assetId, sha256: digest, bytes: options.bytes, filename: options.filename };
  }

  const { id, chunkSize, totalChunks } = body.upload;
  for (let index = 0; index < totalChunks; index += 1) {
    const slice = options.bytes.subarray(index * chunkSize, Math.min((index + 1) * chunkSize, options.bytes.length));
    const put = await harness.app.inject({
      method: "PUT",
      url: `/api/portal/${token}/uploads/${id}/chunks/${index}`,
      headers: { "content-type": "application/octet-stream", "x-chunk-sha256": sha256(slice) },
      payload: slice,
    });
    if (put.statusCode >= 400) throw new Error(`chunk ${index} failed: ${put.statusCode} ${put.body}`);
  }

  const complete = await harness.app.inject({
    method: "POST",
    url: `/api/portal/${token}/uploads/${id}/complete`,
    payload: { sha256: options.sendChecksum === false ? null : digest },
  });
  if (complete.statusCode >= 400) throw new Error(`complete failed: ${complete.statusCode} ${complete.body}`);
  const done = complete.json() as { assetId: string; sha256: string };
  return { assetId: done.assetId, sha256: done.sha256, bytes: options.bytes, filename: options.filename };
}
