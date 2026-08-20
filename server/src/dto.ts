import type { AssetRow, CollectionRow, UploadRow } from "./service.js";

export interface AssetDto {
  id: string;
  collectionId: string;
  filename: string;
  contentType: string;
  size: number;
  kind: string;
  sha256: string;
  clientSha256: string | null;
  integrity: string;
  uploadedAt: number;
  capturedAt: number | null;
  uploaderName: string;
  uploaderNote: string;
  recompressed: boolean;
  recompressedNote: string;
  probeState: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  bitRate: number | null;
  hasThumbnail: boolean;
  starred: boolean;
  downloadedAt: number | null;
  deletedAt: number | null;
}

export function assetDto(row: AssetRow): AssetDto {
  return {
    id: row.id,
    collectionId: row.collection_id,
    filename: row.filename,
    contentType: row.content_type,
    size: row.size,
    kind: row.kind,
    sha256: row.sha256,
    clientSha256: row.client_sha256,
    integrity: row.integrity,
    uploadedAt: row.uploaded_at,
    capturedAt: row.captured_at,
    uploaderName: row.uploader_name,
    uploaderNote: row.uploader_note,
    recompressed: row.recompressed === 1,
    recompressedNote: row.recompressed_note,
    probeState: row.probe_state,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms,
    videoCodec: row.video_codec,
    audioCodec: row.audio_codec,
    bitRate: row.bit_rate,
    hasThumbnail: row.thumb_ext !== null,
    starred: row.starred === 1,
    downloadedAt: row.downloaded_at,
    deletedAt: row.deleted_at,
  };
}

export interface CollectionDto {
  id: string;
  name: string;
  instructions: string;
  uploadToken: string;
  uploadPath: string;
  createdAt: number;
  closed: boolean;
  assetCount?: number;
  totalBytes?: number;
  lastUploadAt?: number | null;
}

export function collectionDto(
  row: CollectionRow & { assetCount?: number; totalBytes?: number; lastUploadAt?: number | null },
): CollectionDto {
  return {
    id: row.id,
    name: row.name,
    instructions: row.instructions,
    uploadToken: row.upload_token,
    uploadPath: `/u/${row.upload_token}`,
    createdAt: row.created_at,
    closed: row.closed_at !== null,
    ...(row.assetCount === undefined ? {} : { assetCount: row.assetCount }),
    ...(row.totalBytes === undefined ? {} : { totalBytes: row.totalBytes }),
    ...(row.lastUploadAt === undefined ? {} : { lastUploadAt: row.lastUploadAt }),
  };
}

export interface UploadDto {
  id: string;
  filename: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  status: string;
  receivedChunks: number[];
}

export function uploadDto(row: UploadRow, receivedChunks: number[]): UploadDto {
  return {
    id: row.id,
    filename: row.filename,
    size: row.size,
    chunkSize: row.chunk_size,
    totalChunks: row.total_chunks,
    status: row.status,
    receivedChunks,
  };
}
