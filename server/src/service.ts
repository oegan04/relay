import crypto from "node:crypto";
import path from "node:path";
import fsp from "node:fs/promises";
import { Readable } from "node:stream";
import type { Config } from "./config.js";
import { logEvent, type Db } from "./db.js";
import { ChunkOverflowError, Storage } from "./storage.js";
import { digestFile, isSha256 } from "./checksums.js";
import { newId, newUploadToken } from "./ids.js";
import {
  assessAtUpload,
  classifyKind,
  guessContentType,
  hasFfmpeg,
  probeMedia,
  refineWithProbe,
  renderThumbnail,
  type MediaKind,
  type SourceHint,
} from "./media.js";

export interface CollectionRow {
  id: string;
  name: string;
  instructions: string;
  upload_token: string;
  created_at: number;
  closed_at: number | null;
}

export interface AssetRow {
  id: string;
  collection_id: string;
  sha256: string;
  filename: string;
  content_type: string;
  size: number;
  kind: string;
  uploaded_at: number;
  captured_at: number | null;
  uploader_name: string;
  uploader_note: string;
  integrity: string;
  client_sha256: string | null;
  recompressed: number;
  recompressed_note: string;
  probe_state: string;
  probe_json: string | null;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  video_codec: string | null;
  audio_codec: string | null;
  bit_rate: number | null;
  thumb_ext: string | null;
  starred: number;
  downloaded_at: number | null;
  deleted_at: number | null;
}

export interface UploadRow {
  id: string;
  collection_id: string;
  fingerprint: string;
  filename: string;
  content_type: string;
  size: number;
  chunk_size: number;
  total_chunks: number;
  client_sha256: string | null;
  captured_at: number | null;
  uploader_name: string;
  uploader_note: string;
  recompressed: number;
  recompressed_note: string;
  status: string;
  asset_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface BeginUploadInput {
  filename: string;
  size: number;
  contentType: string;
  capturedAt: number | null;
  sha256: string | null;
  uploaderName: string;
  uploaderNote: string;
  sourceHint: SourceHint;
  /** Opaque per-browser identifier, so resume never crosses devices. */
  clientId: string;
}

export type BeginUploadResult =
  | { status: "ready"; upload: UploadRow; receivedChunks: number[] }
  | { status: "complete"; asset: AssetRow; deduplicated: true };

export class RelayError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "RelayError";
  }
}

/** Strip any directory component a client may have sent. */
export function sanitizeFilename(input: string): string {
  const base = path.basename(input.replace(/\\/g, "/")).replace(/[\u0000-\u001f\u007f]/g, "");
  const trimmed = base.trim().replace(/^\.+/, "");
  return trimmed.slice(0, 255) || "unnamed";
}

/**
 * Identity of an in-progress upload, used to hand a returning phone the chunks
 * we already hold. The client id is part of it so two guests sending
 * same-named clips of the same length can never resume into each other's
 * staging file.
 */
function fingerprintOf(input: {
  filename: string;
  size: number;
  capturedAt: number | null;
  contentType: string;
  clientId: string;
}): string {
  return crypto
    .createHash("sha256")
    .update([input.clientId, input.filename, input.size, input.capturedAt ?? 0, input.contentType].join("\u0000"))
    .digest("hex");
}

const STALE_UPLOAD_MS = 7 * 24 * 60 * 60 * 1000;

/** Ceiling on one listing, and therefore on one bulk download selection. */
export const MAX_LIST_LIMIT = 2000;

export class Relay {
  readonly storage: Storage;

  constructor(
    readonly db: Db,
    readonly config: Config,
  ) {
    this.storage = new Storage(config.dataDir);
  }

  // ---------------------------------------------------------------- collections

  createCollection(name: string, instructions: string): CollectionRow {
    const row: CollectionRow = {
      id: newId(),
      name: name.trim() || "Untitled",
      instructions,
      upload_token: newUploadToken(),
      created_at: Date.now(),
      closed_at: null,
    };
    this.db
      .prepare(
        "INSERT INTO collections (id, name, instructions, upload_token, created_at, closed_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(row.id, row.name, row.instructions, row.upload_token, row.created_at, row.closed_at);
    logEvent(this.db, { actor: "admin", action: "collection.create", subject: row.id, detail: row.name });
    return row;
  }

  listCollections(): Array<CollectionRow & { assetCount: number; totalBytes: number; lastUploadAt: number | null }> {
    return this.db
      .prepare<[], CollectionRow & { assetCount: number; totalBytes: number; lastUploadAt: number | null }>(
        `SELECT c.*,
                COUNT(a.id)                    AS assetCount,
                COALESCE(SUM(a.size), 0)       AS totalBytes,
                MAX(a.uploaded_at)             AS lastUploadAt
           FROM collections c
           LEFT JOIN assets a ON a.collection_id = c.id AND a.deleted_at IS NULL
          GROUP BY c.id
          ORDER BY c.created_at DESC`,
      )
      .all();
  }

  getCollection(id: string): CollectionRow | null {
    return this.db.prepare<[string], CollectionRow>("SELECT * FROM collections WHERE id = ?").get(id) ?? null;
  }

  getCollectionByToken(token: string): CollectionRow | null {
    return (
      this.db.prepare<[string], CollectionRow>("SELECT * FROM collections WHERE upload_token = ?").get(token) ?? null
    );
  }

  updateCollection(id: string, patch: { name?: string; instructions?: string; closed?: boolean }): CollectionRow {
    const existing = this.getCollection(id);
    if (!existing) throw new RelayError(404, "not_found", "Collection not found");
    const name = patch.name?.trim() || existing.name;
    const instructions = patch.instructions ?? existing.instructions;
    const closedAt = patch.closed === undefined ? existing.closed_at : patch.closed ? (existing.closed_at ?? Date.now()) : null;
    this.db
      .prepare("UPDATE collections SET name = ?, instructions = ?, closed_at = ? WHERE id = ?")
      .run(name, instructions, closedAt, id);
    return this.getCollection(id)!;
  }

  rotateUploadToken(id: string): CollectionRow {
    if (!this.getCollection(id)) throw new RelayError(404, "not_found", "Collection not found");
    this.db.prepare("UPDATE collections SET upload_token = ? WHERE id = ?").run(newUploadToken(), id);
    logEvent(this.db, { actor: "admin", action: "collection.rotate_token", subject: id });
    return this.getCollection(id)!;
  }

  async deleteCollection(id: string): Promise<void> {
    const assets = this.db.prepare<[string], AssetRow>("SELECT * FROM assets WHERE collection_id = ?").all(id);
    this.db.prepare("DELETE FROM collections WHERE id = ?").run(id);
    for (const asset of assets) {
      await this.removeThumbnail(asset);
      await this.collectObject(asset.sha256);
    }
    logEvent(this.db, { actor: "admin", action: "collection.delete", subject: id, detail: `${assets.length} assets` });
  }

  // -------------------------------------------------------------------- uploads

  async beginUpload(collection: CollectionRow, input: BeginUploadInput): Promise<BeginUploadResult> {
    if (collection.closed_at) throw new RelayError(403, "collection_closed", "This upload link is closed");
    if (!Number.isSafeInteger(input.size) || input.size < 0) {
      throw new RelayError(400, "bad_size", "size must be a non-negative integer");
    }
    // A camera original is never empty. Accepting one would hand the portal a
    // file that passes every checksum and contains nothing, which is worse than
    // a visible failure: it usually means the picker handed over a placeholder
    // that had not finished downloading from cloud storage.
    if (input.size === 0) {
      throw new RelayError(400, "empty_file", "This file is empty, so there is nothing to store");
    }
    if (input.size > this.config.maxFileSize) {
      throw new RelayError(413, "too_large", `File exceeds the ${this.config.maxFileSize} byte limit`, {
        maxFileSize: this.config.maxFileSize,
      });
    }
    if (input.sha256 !== null && !isSha256(input.sha256)) {
      throw new RelayError(400, "bad_checksum", "sha256 must be a lowercase hex digest");
    }

    const filename = sanitizeFilename(input.filename);
    const contentType = guessContentType(filename, input.contentType);
    const kind = classifyKind(filename, contentType);

    // The client already hashed the file and we hold those exact bytes: skip the
    // transfer entirely and register a second reference to the stored original.
    if (input.sha256 && (await this.storage.hasObject(input.sha256))) {
      const storedSize = await this.storage.objectSize(input.sha256);
      if (storedSize === input.size) {
        const asset = this.insertAsset({
          collectionId: collection.id,
          sha256: input.sha256,
          filename,
          contentType,
          size: input.size,
          kind,
          capturedAt: input.capturedAt,
          uploaderName: input.uploaderName,
          uploaderNote: input.uploaderNote,
          integrity: "verified",
          clientSha256: input.sha256,
          assessment: assessAtUpload({ kind, contentType, filename, sourceHint: input.sourceHint }),
        });
        this.enqueueMediaJob(asset.id);
        logEvent(this.db, {
          actor: "uploader",
          action: "upload.deduplicated",
          subject: asset.id,
          detail: filename,
        });
        return { status: "complete", asset, deduplicated: true };
      }
    }

    const fingerprint = fingerprintOf({
      filename,
      size: input.size,
      capturedAt: input.capturedAt,
      contentType,
      clientId: input.clientId,
    });
    const resumable = this.db
      .prepare<[string, string], UploadRow>(
        "SELECT * FROM uploads WHERE collection_id = ? AND fingerprint = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1",
      )
      .get(collection.id, fingerprint);

    if (resumable) {
      if ((await this.storage.stagingSize(resumable.id)) === resumable.size) {
        return { status: "ready", upload: resumable, receivedChunks: this.receivedChunks(resumable.id) };
      }
      // Staging was cleared underneath the session, so it cannot be resumed.
      await this.abortUpload(resumable);
    }

    const assessment = assessAtUpload({ kind, contentType, filename, sourceHint: input.sourceHint });
    const chunkSize = this.config.chunkSize;
    const upload: UploadRow = {
      id: newId(),
      collection_id: collection.id,
      fingerprint,
      filename,
      content_type: contentType,
      size: input.size,
      chunk_size: chunkSize,
      total_chunks: Math.max(1, Math.ceil(input.size / chunkSize)),
      client_sha256: input.sha256,
      captured_at: input.capturedAt,
      uploader_name: input.uploaderName,
      uploader_note: input.uploaderNote,
      recompressed: assessment.recompressed ? 1 : 0,
      recompressed_note: assessment.note,
      status: "active",
      asset_id: null,
      created_at: Date.now(),
      updated_at: Date.now(),
    };

    this.db
      .prepare(
        `INSERT INTO uploads (id, collection_id, fingerprint, filename, content_type, size, chunk_size, total_chunks,
                              client_sha256, captured_at, uploader_name, uploader_note, recompressed, recompressed_note,
                              status, asset_id, created_at, updated_at)
         VALUES (@id, @collection_id, @fingerprint, @filename, @content_type, @size, @chunk_size, @total_chunks,
                 @client_sha256, @captured_at, @uploader_name, @uploader_note, @recompressed, @recompressed_note,
                 @status, @asset_id, @created_at, @updated_at)`,
      )
      .run(upload);

    await this.storage.createStagingFile(upload.id, upload.size);
    return { status: "ready", upload, receivedChunks: [] };
  }

  getUpload(id: string): UploadRow | null {
    return this.db.prepare<[string], UploadRow>("SELECT * FROM uploads WHERE id = ?").get(id) ?? null;
  }

  receivedChunks(uploadId: string): number[] {
    return this.db
      .prepare<[string], { chunk_index: number }>(
        "SELECT chunk_index FROM upload_chunks WHERE upload_id = ? ORDER BY chunk_index",
      )
      .all(uploadId)
      .map((row) => row.chunk_index);
  }

  expectedChunkSize(upload: UploadRow, index: number): number {
    const offset = index * upload.chunk_size;
    return Math.min(upload.chunk_size, upload.size - offset);
  }

  /**
   * Accept one chunk. The body is streamed to its offset in the staging file and
   * hashed on the way through; a chunk whose digest does not match what the
   * device computed is rejected and simply overwritten on the retry.
   */
  async putChunk(
    upload: UploadRow,
    index: number,
    body: Buffer | AsyncIterable<Uint8Array>,
    declaredSha256: string | null,
  ): Promise<{ receivedChunks: number; totalChunks: number }> {
    if (upload.status !== "active") throw new RelayError(409, "upload_not_active", "This upload is already finalized");
    if (!Number.isInteger(index) || index < 0 || index >= upload.total_chunks) {
      throw new RelayError(400, "bad_chunk_index", `chunk index must be between 0 and ${upload.total_chunks - 1}`);
    }
    if (declaredSha256 !== null && !isSha256(declaredSha256)) {
      throw new RelayError(400, "bad_checksum", "x-chunk-sha256 must be a lowercase hex digest");
    }
    const expected = this.expectedChunkSize(upload, index);
    const source = Buffer.isBuffer(body) ? Readable.from(body) : body;

    let written: { sha256: string; size: number };
    try {
      written = await this.storage.writeChunkStream(upload.id, index * upload.chunk_size, source, expected);
    } catch (error) {
      if (error instanceof ChunkOverflowError) {
        throw new RelayError(400, "bad_chunk_size", `chunk ${index} must be exactly ${expected} bytes`, { expected });
      }
      throw error;
    }

    if (written.size !== expected) {
      throw new RelayError(400, "bad_chunk_size", `chunk ${index} must be exactly ${expected} bytes`, {
        expected,
        received: written.size,
      });
    }
    if (declaredSha256 && declaredSha256 !== written.sha256) {
      throw new RelayError(422, "chunk_checksum_mismatch", `chunk ${index} arrived corrupted; resend it`, {
        expected: declaredSha256,
        actual: written.sha256,
      });
    }

    const sha256 = written.sha256;
    this.db
      .prepare(
        `INSERT INTO upload_chunks (upload_id, chunk_index, size, sha256, received_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(upload_id, chunk_index) DO UPDATE SET size = excluded.size, sha256 = excluded.sha256, received_at = excluded.received_at`,
      )
      .run(upload.id, index, written.size, sha256, Date.now());
    this.db.prepare("UPDATE uploads SET updated_at = ? WHERE id = ?").run(Date.now(), upload.id);

    return { receivedChunks: this.receivedChunks(upload.id).length, totalChunks: upload.total_chunks };
  }

  /**
   * Finalize an upload: re-read every staged byte, confirm the digest matches
   * what the phone computed before sending, and only then admit the file.
   */
  async completeUpload(upload: UploadRow, clientSha256: string | null): Promise<AssetRow> {
    if (upload.status === "completed" && upload.asset_id) {
      const existing = this.getAsset(upload.asset_id);
      if (existing) return existing;
    }
    if (upload.status !== "active") throw new RelayError(409, "upload_not_active", "This upload is already finalized");

    const received = this.receivedChunks(upload.id);
    if (received.length !== upload.total_chunks) {
      const missing: number[] = [];
      const have = new Set(received);
      for (let index = 0; index < upload.total_chunks; index += 1) if (!have.has(index)) missing.push(index);
      throw new RelayError(409, "chunks_missing", `${missing.length} chunk(s) still missing`, {
        missing: missing.slice(0, 256),
      });
    }

    const expected = clientSha256 ?? upload.client_sha256;
    if (expected !== null && !isSha256(expected)) {
      throw new RelayError(400, "bad_checksum", "sha256 must be a lowercase hex digest");
    }

    const digest = await this.storage.digestStaging(upload.id);
    if (digest.size !== upload.size) {
      await this.resetUpload(upload);
      throw new RelayError(422, "size_mismatch", "Staged bytes do not match the declared size; upload was reset", {
        expected: upload.size,
        actual: digest.size,
      });
    }
    if (expected !== null && digest.sha256 !== expected) {
      await this.resetUpload(upload);
      throw new RelayError(422, "checksum_mismatch", "Stored bytes do not match the checksum from the device; upload was reset", {
        expected,
        actual: digest.sha256,
      });
    }

    await this.storage.commitStaging(upload.id, digest.sha256);
    this.db
      .prepare("INSERT INTO objects (sha256, size, crc32, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING")
      .run(digest.sha256, digest.size, digest.crc32, Date.now());

    const kind = classifyKind(upload.filename, upload.content_type);
    const asset = this.insertAsset({
      collectionId: upload.collection_id,
      sha256: digest.sha256,
      filename: upload.filename,
      contentType: upload.content_type,
      size: digest.size,
      kind,
      capturedAt: upload.captured_at,
      uploaderName: upload.uploader_name,
      uploaderNote: upload.uploader_note,
      integrity: expected !== null ? "verified" : "unverified",
      clientSha256: expected,
      assessment: { recompressed: upload.recompressed === 1, note: upload.recompressed_note },
    });

    this.db
      .prepare("UPDATE uploads SET status = 'completed', asset_id = ?, updated_at = ? WHERE id = ?")
      .run(asset.id, Date.now(), upload.id);
    this.db.prepare("DELETE FROM upload_chunks WHERE upload_id = ?").run(upload.id);

    logEvent(this.db, {
      actor: "uploader",
      action: "upload.complete",
      subject: asset.id,
      detail: `${upload.filename} (${digest.size} bytes, ${asset.integrity})`,
    });
    this.enqueueMediaJob(asset.id);
    return asset;
  }

  private async resetUpload(upload: UploadRow): Promise<void> {
    this.db.prepare("DELETE FROM upload_chunks WHERE upload_id = ?").run(upload.id);
    await this.storage.discardStaging(upload.id);
    await this.storage.createStagingFile(upload.id, upload.size);
  }

  async abortUpload(upload: UploadRow): Promise<void> {
    this.db.prepare("UPDATE uploads SET status = 'aborted', updated_at = ? WHERE id = ?").run(Date.now(), upload.id);
    this.db.prepare("DELETE FROM upload_chunks WHERE upload_id = ?").run(upload.id);
    await this.storage.discardStaging(upload.id);
  }

  /** Drop abandoned sessions so staging space is not leaked forever. */
  async pruneStaleUploads(now = Date.now()): Promise<number> {
    const stale = this.db
      .prepare<[number], UploadRow>("SELECT * FROM uploads WHERE status = 'active' AND updated_at < ?")
      .all(now - STALE_UPLOAD_MS);
    for (const upload of stale) await this.abortUpload(upload);
    this.db
      .prepare("DELETE FROM uploads WHERE status IN ('completed', 'aborted') AND updated_at < ?")
      .run(now - STALE_UPLOAD_MS);
    return stale.length;
  }

  // --------------------------------------------------------------------- assets

  private insertAsset(input: {
    collectionId: string;
    sha256: string;
    filename: string;
    contentType: string;
    size: number;
    kind: MediaKind;
    capturedAt: number | null;
    uploaderName: string;
    uploaderNote: string;
    integrity: string;
    clientSha256: string | null;
    assessment: { recompressed: boolean; note: string };
  }): AssetRow {
    const row: AssetRow = {
      id: newId(),
      collection_id: input.collectionId,
      sha256: input.sha256,
      filename: input.filename,
      content_type: input.contentType,
      size: input.size,
      kind: input.kind,
      uploaded_at: Date.now(),
      captured_at: input.capturedAt,
      uploader_name: input.uploaderName.slice(0, 120),
      uploader_note: input.uploaderNote.slice(0, 2000),
      integrity: input.integrity,
      client_sha256: input.clientSha256,
      recompressed: input.assessment.recompressed ? 1 : 0,
      recompressed_note: input.assessment.note,
      probe_state: "pending",
      probe_json: null,
      width: null,
      height: null,
      duration_ms: null,
      video_codec: null,
      audio_codec: null,
      bit_rate: null,
      thumb_ext: null,
      starred: 0,
      downloaded_at: null,
      deleted_at: null,
    };

    this.db
      .prepare(
        `INSERT INTO assets (id, collection_id, sha256, filename, content_type, size, kind, uploaded_at, captured_at,
                             uploader_name, uploader_note, integrity, client_sha256, recompressed, recompressed_note,
                             probe_state, probe_json, width, height, duration_ms, video_codec, audio_codec, bit_rate,
                             thumb_ext, starred, downloaded_at, deleted_at)
         VALUES (@id, @collection_id, @sha256, @filename, @content_type, @size, @kind, @uploaded_at, @captured_at,
                 @uploader_name, @uploader_note, @integrity, @client_sha256, @recompressed, @recompressed_note,
                 @probe_state, @probe_json, @width, @height, @duration_ms, @video_codec, @audio_codec, @bit_rate,
                 @thumb_ext, @starred, @downloaded_at, @deleted_at)`,
      )
      .run(row);
    return row;
  }

  getAsset(id: string): AssetRow | null {
    return this.db.prepare<[string], AssetRow>("SELECT * FROM assets WHERE id = ?").get(id) ?? null;
  }

  listAssets(options: {
    collectionId?: string | null;
    trash?: boolean;
    kind?: MediaKind | null;
    starred?: boolean;
    flagged?: boolean;
    search?: string | null;
    limit?: number;
    offset?: number;
  }): { assets: AssetRow[]; total: number; totalBytes: number } {
    const where: string[] = [options.trash ? "deleted_at IS NOT NULL" : "deleted_at IS NULL"];
    const params: unknown[] = [];
    if (options.collectionId) {
      where.push("collection_id = ?");
      params.push(options.collectionId);
    }
    if (options.kind) {
      where.push("kind = ?");
      params.push(options.kind);
    }
    if (options.starred) where.push("starred = 1");
    if (options.flagged) where.push("recompressed = 1");
    if (options.search) {
      where.push("(filename LIKE ? OR uploader_name LIKE ? OR uploader_note LIKE ?)");
      const like = `%${options.search}%`;
      params.push(like, like, like);
    }
    const clause = `WHERE ${where.join(" AND ")}`;
    const totals = this.db
      .prepare<unknown[], { total: number; totalBytes: number }>(
        `SELECT COUNT(*) AS total, COALESCE(SUM(size), 0) AS totalBytes FROM assets ${clause}`,
      )
      .get(...params)!;
    const limit = Math.min(Math.max(options.limit ?? 100, 1), MAX_LIST_LIMIT);
    const offset = Math.max(options.offset ?? 0, 0);
    const assets = this.db
      .prepare<unknown[], AssetRow>(`SELECT * FROM assets ${clause} ORDER BY uploaded_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return { assets, total: totals.total, totalBytes: totals.totalBytes };
  }

  objectCrc32(sha256: string): number | null {
    const row = this.db.prepare<[string], { crc32: number }>("SELECT crc32 FROM objects WHERE sha256 = ?").get(sha256);
    return row?.crc32 ?? null;
  }

  /**
   * CRC-32 for a stored original, computed on demand for objects that predate
   * the column. ZIP streaming needs it up front to avoid data descriptors.
   */
  async ensureObjectCrc32(sha256: string): Promise<number> {
    const known = this.objectCrc32(sha256);
    if (known !== null) return known;
    const digest = await digestFile(this.storage.objectPath(sha256));
    this.db
      .prepare("INSERT INTO objects (sha256, size, crc32, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(sha256) DO UPDATE SET crc32 = excluded.crc32")
      .run(sha256, digest.size, digest.crc32, Date.now());
    return digest.crc32;
  }

  setStarred(id: string, starred: boolean): AssetRow {
    const asset = this.getAsset(id);
    if (!asset) throw new RelayError(404, "not_found", "Asset not found");
    this.db.prepare("UPDATE assets SET starred = ? WHERE id = ?").run(starred ? 1 : 0, id);
    return this.getAsset(id)!;
  }

  markDownloaded(ids: string[]): void {
    if (ids.length === 0) return;
    const now = Date.now();
    const statement = this.db.prepare("UPDATE assets SET downloaded_at = ? WHERE id = ?");
    const transaction = this.db.transaction((values: string[]) => {
      for (const id of values) statement.run(now, id);
    });
    transaction(ids);
  }

  trashAsset(id: string): AssetRow {
    const asset = this.getAsset(id);
    if (!asset) throw new RelayError(404, "not_found", "Asset not found");
    this.db.prepare("UPDATE assets SET deleted_at = ? WHERE id = ?").run(Date.now(), id);
    logEvent(this.db, { actor: "admin", action: "asset.trash", subject: id, detail: asset.filename });
    return this.getAsset(id)!;
  }

  restoreAsset(id: string): AssetRow {
    if (!this.getAsset(id)) throw new RelayError(404, "not_found", "Asset not found");
    this.db.prepare("UPDATE assets SET deleted_at = NULL WHERE id = ?").run(id);
    return this.getAsset(id)!;
  }

  async purgeAsset(id: string): Promise<void> {
    const asset = this.getAsset(id);
    if (!asset) throw new RelayError(404, "not_found", "Asset not found");
    this.db.prepare("DELETE FROM assets WHERE id = ?").run(id);
    await this.removeThumbnail(asset);
    await this.collectObject(asset.sha256);
    logEvent(this.db, { actor: "admin", action: "asset.purge", subject: id, detail: asset.filename });
  }

  /** Delete stored bytes once no asset references them any more. */
  private async collectObject(sha256: string): Promise<void> {
    const row = this.db
      .prepare<[string], { count: number }>("SELECT COUNT(*) AS count FROM assets WHERE sha256 = ?")
      .get(sha256)!;
    if (row.count > 0) return;
    await this.storage.removeObject(sha256);
    this.db.prepare("DELETE FROM objects WHERE sha256 = ?").run(sha256);
  }

  private async removeThumbnail(asset: AssetRow): Promise<void> {
    if (!asset.thumb_ext) return;
    await fsp.rm(this.storage.thumbPath(asset.id, asset.thumb_ext), { force: true }).catch(() => undefined);
  }

  async verifyAsset(id: string): Promise<{ ok: boolean; expected: string; actual: string | null; size: number | null }> {
    const asset = this.getAsset(id);
    if (!asset) throw new RelayError(404, "not_found", "Asset not found");
    const result = await this.storage.verifyObject(asset.sha256);
    this.db
      .prepare("UPDATE assets SET integrity = ? WHERE id = ?")
      .run(result.ok ? "verified" : "corrupt", id);
    logEvent(this.db, {
      actor: "admin",
      action: "asset.verify",
      subject: id,
      detail: result.ok ? "ok" : `mismatch (${result.digest?.sha256 ?? "missing"})`,
    });
    return {
      ok: result.ok,
      expected: asset.sha256,
      actual: result.digest?.sha256 ?? null,
      size: result.digest?.size ?? null,
    };
  }

  // ------------------------------------------------------------ metadata worker

  private readonly pendingJobs: string[] = [];
  private jobRunning = false;
  private idleWaiters: Array<() => void> = [];

  enqueueMediaJob(assetId: string): void {
    if (!this.config.probeMedia && !this.config.thumbnails) return;
    this.pendingJobs.push(assetId);
    void this.drainJobs();
  }

  /** Test hook: resolve once the metadata worker has caught up. */
  async waitForMediaJobs(): Promise<void> {
    if (!this.jobRunning && this.pendingJobs.length === 0) return;
    await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
  }

  private async drainJobs(): Promise<void> {
    if (this.jobRunning) return;
    this.jobRunning = true;
    try {
      while (this.pendingJobs.length > 0) {
        const assetId = this.pendingJobs.shift()!;
        await this.runMediaJob(assetId).catch(() => undefined);
      }
    } finally {
      this.jobRunning = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async runMediaJob(assetId: string): Promise<void> {
    const asset = this.getAsset(assetId);
    if (!asset) return;
    if (!(await hasFfmpeg())) {
      this.db.prepare("UPDATE assets SET probe_state = 'unavailable' WHERE id = ?").run(assetId);
      return;
    }
    const source = this.storage.objectPath(asset.sha256);

    if (this.config.probeMedia) {
      try {
        const probe = await probeMedia(source);
        const refined = refineWithProbe({ recompressed: asset.recompressed === 1, note: asset.recompressed_note }, probe);
        this.db
          .prepare(
            `UPDATE assets SET probe_state = 'done', probe_json = ?, width = ?, height = ?, duration_ms = ?,
                               video_codec = ?, audio_codec = ?, bit_rate = ?, recompressed = ?, recompressed_note = ?
             WHERE id = ?`,
          )
          .run(
            JSON.stringify(probe.raw),
            probe.width,
            probe.height,
            probe.durationMs,
            probe.videoCodec,
            probe.audioCodec,
            probe.bitRate,
            refined.recompressed ? 1 : 0,
            refined.note,
            assetId,
          );
      } catch {
        this.db.prepare("UPDATE assets SET probe_state = 'failed' WHERE id = ?").run(assetId);
      }
    }

    if (this.config.thumbnails && asset.kind !== "other") {
      const refreshed = this.getAsset(assetId);
      const target = this.storage.thumbPath(assetId, "jpg");
      const rendered = await renderThumbnail(source, asset.kind as MediaKind, target, {
        durationMs: refreshed?.duration_ms ?? null,
      });
      if (rendered) this.db.prepare("UPDATE assets SET thumb_ext = 'jpg' WHERE id = ?").run(assetId);
    }
  }
}
