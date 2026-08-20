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

export interface PortalInfo {
  collection: { name: string; instructions: string; closed: boolean };
  limits: { chunkSize: number; maxFileSize: number };
}

export interface UploadSession {
  id: string;
  filename: string;
  size: number;
  chunkSize: number;
  totalChunks: number;
  status: string;
  receivedChunks: number[];
}

export interface Stats {
  files: number;
  bytes: number;
  flagged: number;
  unverified: number;
  trashed: number;
  storedObjects: number;
  storedBytes: number;
  dedupedBytes: number;
  collections: number;
}

export interface EventRow {
  id: number;
  at: number;
  actor: string;
  action: string;
  subject: string | null;
  detail: string;
}
