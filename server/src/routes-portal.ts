import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { RelayError, type CollectionRow, type Relay, type UploadRow } from "./service.js";
import { uploadDto } from "./dto.js";
import { RateLimiter } from "./rate-limit.js";
import type { SourceHint } from "./media.js";

const beginSchema = z.object({
  filename: z.string().min(1).max(512),
  size: z.number().int().min(0),
  contentType: z.string().max(255).default(""),
  capturedAt: z.number().int().nullable().default(null),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  uploaderName: z.string().max(120).default(""),
  uploaderNote: z.string().max(2000).default(""),
  sourceHint: z.enum(["photo-library", "files-app", "unknown"]).default("unknown"),
  clientId: z.string().max(64).default(""),
});

const completeSchema = z.object({
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable()
    .default(null),
});

export function registerPortalRoutes(app: FastifyInstance, relay: Relay): void {
  // Share-link tokens are 192-bit random strings; this only exists to make
  // large-scale guessing pointless.
  const tokenLimiter = new RateLimiter(120, 60_000);

  function resolveCollection(request: { params: unknown; ip: string }): CollectionRow {
    const { token } = request.params as { token: string };
    const wait = tokenLimiter.check(`token:${request.ip}`);
    if (wait > 0) throw new RelayError(429, "rate_limited", "Too many attempts; slow down");
    const collection = relay.getCollectionByToken(token);
    if (!collection) throw new RelayError(404, "invalid_link", "This upload link is not valid");
    return collection;
  }

  function resolveUpload(collection: CollectionRow, uploadId: string): UploadRow {
    const upload = relay.getUpload(uploadId);
    if (!upload || upload.collection_id !== collection.id) {
      throw new RelayError(404, "not_found", "Upload session not found");
    }
    return upload;
  }

  app.get("/api/portal/:token", async (request) => {
    const collection = resolveCollection(request);
    return {
      collection: {
        name: collection.name,
        instructions: collection.instructions,
        closed: collection.closed_at !== null,
      },
      limits: {
        chunkSize: relay.config.chunkSize,
        maxFileSize: relay.config.maxFileSize,
      },
    };
  });

  app.post("/api/portal/:token/uploads", async (request, reply) => {
    const collection = resolveCollection(request);
    const input = beginSchema.parse(request.body);
    const result = await relay.beginUpload(collection, {
      filename: input.filename,
      size: input.size,
      contentType: input.contentType,
      capturedAt: input.capturedAt,
      sha256: input.sha256,
      uploaderName: input.uploaderName,
      uploaderNote: input.uploaderNote,
      sourceHint: input.sourceHint as SourceHint,
      clientId: input.clientId,
    });

    if (result.status === "complete") {
      return reply.code(200).send({
        status: "complete",
        deduplicated: true,
        assetId: result.asset.id,
        sha256: result.asset.sha256,
      });
    }
    return reply.code(201).send({ status: "ready", upload: uploadDto(result.upload, result.receivedChunks) });
  });

  app.get("/api/portal/:token/uploads/:uploadId", async (request) => {
    const collection = resolveCollection(request);
    const { uploadId } = request.params as { uploadId: string };
    const upload = resolveUpload(collection, uploadId);
    return { upload: uploadDto(upload, relay.receivedChunks(upload.id)) };
  });

  app.put<{ Params: { token: string; uploadId: string; index: string } }>(
    "/api/portal/:token/uploads/:uploadId/chunks/:index",
    {
      // Chunks stream to disk, so this ceiling is a guard rail rather than an
      // allocation: nothing beyond a socket buffer is held in memory.
      bodyLimit: relay.config.chunkSize + 64 * 1024,
    },
    async (request, reply) => {
      const collection = resolveCollection(request);
      const upload = resolveUpload(collection, request.params.uploadId);
      const index = Number.parseInt(request.params.index, 10);
      const declared = request.headers["x-chunk-sha256"];
      const declaredSha = typeof declared === "string" && declared.length > 0 ? declared.toLowerCase() : null;

      const body = request.body;
      if (!(body && (Buffer.isBuffer(body) || typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function"))) {
        throw new RelayError(415, "bad_body", "Send the chunk as application/octet-stream");
      }

      const progress = await relay.putChunk(upload, index, body as Buffer | AsyncIterable<Uint8Array>, declaredSha);
      return reply.code(202).send(progress);
    },
  );

  app.post("/api/portal/:token/uploads/:uploadId/complete", async (request, reply) => {
    const collection = resolveCollection(request);
    const { uploadId } = request.params as { uploadId: string };
    const upload = resolveUpload(collection, uploadId);
    const input = completeSchema.parse(request.body ?? {});
    const asset = await relay.completeUpload(upload, input.sha256);
    return reply.code(201).send({
      status: "complete",
      assetId: asset.id,
      sha256: asset.sha256,
      size: asset.size,
      integrity: asset.integrity,
      recompressed: asset.recompressed === 1,
      recompressedNote: asset.recompressed_note,
    });
  });

  app.post("/api/portal/:token/uploads/:uploadId/abort", async (request, reply) => {
    const collection = resolveCollection(request);
    const { uploadId } = request.params as { uploadId: string };
    await relay.abortUpload(resolveUpload(collection, uploadId));
    return reply.code(204).send();
  });
}
