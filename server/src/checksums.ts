import fs from "node:fs";
import crypto from "node:crypto";
import zlib from "node:zlib";

const SHA256_RE = /^[0-9a-f]{64}$/;

export function assertSha256(value: string): string {
  if (!SHA256_RE.test(value)) throw new Error(`not a lowercase hex sha-256 digest: ${JSON.stringify(value)}`);
  return value;
}

export function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_RE.test(value);
}

export function crc32(data: Buffer, previous = 0): number {
  return zlib.crc32(data, previous);
}

export interface FileDigest {
  sha256: string;
  crc32: number;
  size: number;
}

/**
 * Read a file once and produce both digests we need: SHA-256 to prove the bytes
 * are the ones the phone sent, and CRC-32 so bulk ZIP downloads can be streamed
 * without a second pass over the data.
 */
export async function digestFile(filePath: string): Promise<FileDigest> {
  const hash = crypto.createHash("sha256");
  let crc = 0;
  let size = 0;

  await new Promise<void>((resolve, reject) => {
    const source = fs.createReadStream(filePath, { highWaterMark: 4 * 1024 * 1024 });
    source.on("data", (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buffer);
      crc = crc32(buffer, crc);
      size += buffer.length;
    });
    source.on("error", reject);
    source.on("end", resolve);
  });

  return { sha256: hash.digest("hex"), crc32: crc >>> 0, size };
}
