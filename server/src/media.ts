import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import path from "node:path";

const run = promisify(execFile);

export type MediaKind = "video" | "image" | "other";

const VIDEO_EXTENSIONS = new Set([
  ".mov",
  ".mp4",
  ".m4v",
  ".hevc",
  ".avi",
  ".mkv",
  ".mts",
  ".m2ts",
  ".3gp",
  ".webm",
  ".mxf",
  ".braw",
  ".r3d",
]);

const IMAGE_EXTENSIONS = new Set([
  ".heic",
  ".heif",
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".tif",
  ".tiff",
  ".bmp",
  ".dng",
  ".raf",
  ".cr2",
  ".cr3",
  ".nef",
  ".arw",
  ".orf",
  ".rw2",
]);

export function classifyKind(filename: string, contentType: string): MediaKind {
  const ext = path.extname(filename).toLowerCase();
  if (VIDEO_EXTENSIONS.has(ext)) return "video";
  if (IMAGE_EXTENSIONS.has(ext)) return "image";
  if (contentType.startsWith("video/")) return "video";
  if (contentType.startsWith("image/")) return "image";
  return "other";
}

/**
 * Best-effort content type for a camera original. Browsers frequently send an
 * empty type for HEIC and RAW files, and the extension is more reliable there.
 */
export function guessContentType(filename: string, provided: string): string {
  const trimmed = provided.trim().toLowerCase();
  if (trimmed && trimmed !== "application/octet-stream") return trimmed;
  const ext = path.extname(filename).toLowerCase();
  const map: Record<string, string> = {
    ".mov": "video/quicktime",
    ".mp4": "video/mp4",
    ".m4v": "video/x-m4v",
    ".webm": "video/webm",
    ".avi": "video/x-msvideo",
    ".mkv": "video/x-matroska",
    ".heic": "image/heic",
    ".heif": "image/heif",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".dng": "image/x-adobe-dng",
  };
  return map[ext] ?? "application/octet-stream";
}

export interface ProbeSummary {
  width: number | null;
  height: number | null;
  durationMs: number | null;
  videoCodec: string | null;
  audioCodec: string | null;
  bitRate: number | null;
  raw: unknown;
}

let ffmpegAvailable: boolean | null = null;

export async function hasFfmpeg(): Promise<boolean> {
  if (ffmpegAvailable !== null) return ffmpegAvailable;
  try {
    await run("ffprobe", ["-version"], { timeout: 10_000 });
    ffmpegAvailable = true;
  } catch {
    ffmpegAvailable = false;
  }
  return ffmpegAvailable;
}

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  tags?: Record<string, string>;
  side_data_list?: Array<{ rotation?: number }>;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; bit_rate?: string; format_name?: string; tags?: Record<string, string> };
}

/** Read technical metadata from the original. Opens the file read-only. */
export async function probeMedia(filePath: string): Promise<ProbeSummary> {
  const { stdout } = await run(
    "ffprobe",
    ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", filePath],
    { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout) as FfprobeOutput;
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const audio = streams.find((stream) => stream.codec_type === "audio");

  const rotation = video?.side_data_list?.find((entry) => typeof entry.rotation === "number")?.rotation ?? 0;
  const quarterTurned = Math.abs(rotation) % 180 === 90;
  const width = video?.width ?? null;
  const height = video?.height ?? null;

  const durationSeconds = Number.parseFloat(parsed.format?.duration ?? video?.duration ?? "");
  const bitRate = Number.parseInt(parsed.format?.bit_rate ?? "", 10);

  return {
    width: quarterTurned ? height : width,
    height: quarterTurned ? width : height,
    durationMs: Number.isFinite(durationSeconds) ? Math.round(durationSeconds * 1000) : null,
    videoCodec: video?.codec_name ?? null,
    audioCodec: audio?.codec_name ?? null,
    bitRate: Number.isFinite(bitRate) ? bitRate : null,
    raw: parsed,
  };
}

/**
 * Render a small JPEG poster for the admin gallery.
 *
 * This is a throwaway preview: the original is opened read-only and the poster
 * is written to a separate file, so browsing the portal can never degrade the
 * footage it is showing.
 */
export async function renderThumbnail(
  source: string,
  kind: MediaKind,
  target: string,
  options: { durationMs?: number | null } = {},
): Promise<boolean> {
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const scale = "scale='min(720,iw)':-2:flags=lanczos";
  const attempts: string[][] = [];

  if (kind === "video") {
    const durationMs = options.durationMs ?? null;
    const seek = durationMs && durationMs > 2000 ? Math.min(durationMs / 2000, 3) : 0;
    if (seek > 0) attempts.push(["-ss", seek.toFixed(2), "-i", source, "-frames:v", "1", "-vf", scale]);
    attempts.push(["-i", source, "-frames:v", "1", "-vf", scale]);
  } else {
    attempts.push(["-i", source, "-frames:v", "1", "-vf", scale]);
  }

  for (const args of attempts) {
    try {
      await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args, "-q:v", "4", target], {
        timeout: 120_000,
      });
      const stat = await fsp.stat(target);
      if (stat.size > 0) return true;
    } catch {
      // Try the next strategy; a missing preview is not a failed upload.
    }
  }
  await fsp.rm(target, { force: true }).catch(() => undefined);
  return false;
}

export type SourceHint = "photo-library" | "files-app" | "unknown";

export interface CompressionAssessment {
  recompressed: boolean;
  note: string;
}

/**
 * Judge whether the browser handed us the camera original or a re-encoded copy.
 *
 * On iOS, picking a video through the photo library makes the system transcode
 * HEVC to H.264 at a lower bitrate before the file ever reaches JavaScript; the
 * same file picked through the Files app arrives untouched. We flag the risky
 * path at upload time and then confirm or clear it once ffprobe tells us what
 * the bytes actually contain.
 */
export function assessAtUpload(input: {
  kind: MediaKind;
  contentType: string;
  filename: string;
  sourceHint: SourceHint;
}): CompressionAssessment {
  if (input.kind !== "video" || input.sourceHint !== "photo-library") {
    return { recompressed: false, note: "" };
  }
  const looksConverted = input.contentType === "video/mp4" || /\.mp4$/i.test(input.filename);
  if (!looksConverted) return { recompressed: false, note: "" };
  return {
    recompressed: true,
    note: "Picked from the photo library and arrived as MP4 — iOS re-encodes video on that path. Re-send it through the Files app for the untouched original.",
  };
}

export function refineWithProbe(current: CompressionAssessment, probe: ProbeSummary): CompressionAssessment {
  if (!current.recompressed) return current;
  const codec = (probe.videoCodec ?? "").toLowerCase();
  // HEVC/ProRes survived the picker, so this is the camera original after all.
  if (codec === "hevc" || codec === "h265" || codec.startsWith("prores") || codec === "dnxhd") {
    return { recompressed: false, note: `Original ${codec.toUpperCase()} stream preserved.` };
  }
  return current;
}
