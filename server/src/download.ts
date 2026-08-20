import type { FastifyReply, FastifyRequest } from "fastify";
import type { AssetRow, Relay } from "./service.js";

/** RFC 6266 / RFC 5987 header that survives non-ASCII camera filenames. */
export function contentDisposition(filename: string, mode: "attachment" | "inline"): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename);
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a single-range `Range` header. Multi-range requests fall back to the
 * full body, which is a legal response and keeps media players happy.
 */
export function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (size === 0) return "unsatisfiable";

  if (rawStart === "") {
    if (rawEnd === "") return null;
    const suffix = Number.parseInt(rawEnd ?? "", 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number.parseInt(rawStart ?? "", 10);
  if (!Number.isFinite(start) || start >= size) return "unsatisfiable";
  const end = rawEnd === "" ? size - 1 : Math.min(Number.parseInt(rawEnd ?? "", 10), size - 1);
  if (!Number.isFinite(end) || end < start) return "unsatisfiable";
  return { start, end };
}

/**
 * Send a stored original.
 *
 * The response is the file's exact bytes -- no transcoding, no re-encoding, no
 * metadata stripping. The SHA-256 doubles as a strong ETag, so a client can
 * verify what it received against the digest the phone reported, and `Range`
 * support lets an interrupted multi-gigabyte download resume instead of restart.
 */
export async function sendOriginal(
  request: FastifyRequest,
  reply: FastifyReply,
  relay: Relay,
  asset: AssetRow,
  options: { mode: "attachment" | "inline" },
): Promise<FastifyReply> {
  const size = await relay.storage.objectSize(asset.sha256);
  if (size === null) {
    return reply.code(410).send({ error: "object_missing", message: "Stored bytes are no longer on disk" });
  }

  const etag = `"${asset.sha256}"`;
  reply
    .header("etag", etag)
    .header("accept-ranges", "bytes")
    .header("content-type", asset.content_type)
    .header("content-disposition", contentDisposition(asset.filename, options.mode))
    .header("x-content-type-options", "nosniff")
    .header("x-relay-sha256", asset.sha256)
    .header("cache-control", "private, max-age=0, must-revalidate");

  // Uploader-supplied bytes are served in a sandbox so an inline preview can
  // never execute in the portal's origin.
  if (options.mode === "inline") {
    reply.header("content-security-policy", "sandbox; default-src 'none'; media-src 'self' blob:; img-src 'self' data:");
  }

  const ifNoneMatch = request.headers["if-none-match"];
  if (ifNoneMatch && ifNoneMatch.split(",").some((value) => value.trim() === etag)) {
    return reply.code(304).send();
  }

  const range = parseRange(request.headers.range, size);
  if (range === "unsatisfiable") {
    return reply.code(416).header("content-range", `bytes */${size}`).send();
  }

  if (range) {
    return reply
      .code(206)
      .header("content-range", `bytes ${range.start}-${range.end}/${size}`)
      .header("content-length", range.end - range.start + 1)
      .send(relay.storage.createObjectReadStream(asset.sha256, range));
  }

  return reply.header("content-length", size).send(relay.storage.createObjectReadStream(asset.sha256));
}
