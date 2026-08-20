import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { assertSha256, digestFile, type FileDigest } from "./checksums.js";

export class ChunkOverflowError extends Error {
  constructor(readonly limit: number) {
    super(`chunk exceeded ${limit} bytes`);
    this.name = "ChunkOverflowError";
  }
}

/**
 * Content-addressed store for camera originals.
 *
 * Bytes are never rewritten, re-encoded or normalised: a file is staged in a
 * sparse `.part` file, hashed once it is complete, and then moved under its own
 * digest. The digest is the file's identity, so a second upload of the same
 * clip is deduplicated instead of re-transferred.
 */
export class Storage {
  readonly objectsDir: string;
  readonly stagingDir: string;
  readonly thumbsDir: string;

  constructor(readonly dataDir: string) {
    this.objectsDir = path.join(dataDir, "objects");
    this.stagingDir = path.join(dataDir, "staging");
    this.thumbsDir = path.join(dataDir, "thumbs");
    for (const dir of [this.objectsDir, this.stagingDir, this.thumbsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  objectPath(sha256: string): string {
    assertSha256(sha256);
    return path.join(this.objectsDir, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  stagingPath(uploadId: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(uploadId)) throw new Error(`invalid upload id: ${uploadId}`);
    return path.join(this.stagingDir, `${uploadId}.part`);
  }

  thumbPath(assetId: string, ext: string): string {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(assetId)) throw new Error(`invalid asset id: ${assetId}`);
    if (!/^[a-z0-9]{1,5}$/.test(ext)) throw new Error(`invalid thumbnail extension: ${ext}`);
    return path.join(this.thumbsDir, `${assetId}.${ext}`);
  }

  async hasObject(sha256: string): Promise<boolean> {
    try {
      const stat = await fsp.stat(this.objectPath(sha256));
      return stat.isFile();
    } catch {
      return false;
    }
  }

  async objectSize(sha256: string): Promise<number | null> {
    try {
      return (await fsp.stat(this.objectPath(sha256))).size;
    } catch {
      return null;
    }
  }

  /** Allocate the staging file so chunks can be written at their real offsets. */
  async createStagingFile(uploadId: string, size: number): Promise<void> {
    const target = this.stagingPath(uploadId);
    const handle = await fsp.open(target, "a+");
    try {
      const stat = await handle.stat();
      if (stat.size !== size) await handle.truncate(size);
    } finally {
      await handle.close();
    }
  }

  /**
   * Stream one chunk straight to its byte offset in the staging file, hashing as
   * it goes. Positional writes let a phone push several chunks in parallel with
   * no reassembly pass, and nothing larger than a socket buffer is ever held in
   * memory even when many uploads run at once.
   *
   * Writing more than `limit` bytes is refused so a client cannot grow the file
   * past the size it declared.
   */
  async writeChunkStream(
    uploadId: string,
    offset: number,
    source: AsyncIterable<Uint8Array>,
    limit: number,
  ): Promise<{ sha256: string; size: number }> {
    const handle = await fsp.open(this.stagingPath(uploadId), "r+");
    const hash = crypto.createHash("sha256");
    let size = 0;
    try {
      for await (const part of source) {
        const buffer = Buffer.isBuffer(part) ? part : Buffer.from(part);
        if (size + buffer.length > limit) {
          throw new ChunkOverflowError(limit);
        }
        hash.update(buffer);
        let written = 0;
        while (written < buffer.length) {
          const result = await handle.write(buffer, written, buffer.length - written, offset + size + written);
          written += result.bytesWritten;
        }
        size += buffer.length;
      }
    } finally {
      await handle.close();
    }
    return { sha256: hash.digest("hex"), size };
  }

  async stagingSize(uploadId: string): Promise<number | null> {
    try {
      return (await fsp.stat(this.stagingPath(uploadId))).size;
    } catch {
      return null;
    }
  }

  async readStagingRange(uploadId: string, offset: number, length: number): Promise<Buffer> {
    const handle = await fsp.open(this.stagingPath(uploadId), "r");
    try {
      const buffer = Buffer.allocUnsafe(length);
      let read = 0;
      while (read < length) {
        const result = await handle.read(buffer, read, length - read, offset + read);
        if (result.bytesRead === 0) break;
        read += result.bytesRead;
      }
      return read === length ? buffer : buffer.subarray(0, read);
    } finally {
      await handle.close();
    }
  }

  /** Digest the staged bytes exactly as they landed on disk. */
  async digestStaging(uploadId: string): Promise<FileDigest> {
    return digestFile(this.stagingPath(uploadId));
  }

  /**
   * Move staged bytes to their content address. If the object already exists
   * the staged copy is simply dropped -- the stored bytes are identical.
   */
  async commitStaging(uploadId: string, sha256: string): Promise<{ deduplicated: boolean }> {
    const source = this.stagingPath(uploadId);
    const target = this.objectPath(sha256);
    if (await this.hasObject(sha256)) {
      await fsp.rm(source, { force: true });
      return { deduplicated: true };
    }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    try {
      await fsp.rename(source, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") throw error;
      await fsp.copyFile(source, target);
      await fsp.rm(source, { force: true });
    }
    await fsp.chmod(target, 0o440).catch(() => undefined);
    return { deduplicated: false };
  }

  async discardStaging(uploadId: string): Promise<void> {
    await fsp.rm(this.stagingPath(uploadId), { force: true });
  }

  async removeObject(sha256: string): Promise<void> {
    await fsp.rm(this.objectPath(sha256), { force: true });
  }

  createObjectReadStream(sha256: string, range?: { start: number; end: number }): fs.ReadStream {
    return fs.createReadStream(this.objectPath(sha256), {
      ...(range ? { start: range.start, end: range.end } : {}),
      highWaterMark: 1024 * 1024,
    });
  }

  /** Re-read a stored original and confirm it still hashes to its own address. */
  async verifyObject(sha256: string): Promise<{ ok: boolean; digest: FileDigest | null }> {
    if (!(await this.hasObject(sha256))) return { ok: false, digest: null };
    const digest = await digestFile(this.objectPath(sha256));
    return { ok: digest.sha256 === sha256, digest };
  }
}
