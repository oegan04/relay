import { Readable } from "node:stream";
import fs from "node:fs";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { MAX_LIST_LIMIT, RelayError, type AssetRow, type Relay } from "./service.js";
import { assetDto, collectionDto } from "./dto.js";
import { checkAdminPassword, createSession, destroySession, sessionIsValid, SESSION_COOKIE, SESSION_TTL_MS } from "./auth.js";
import { crc32 } from "./checksums.js";
import { contentDisposition, sendOriginal } from "./download.js";
import { createZipStream, uniqueEntryName, zipSize, type ZipEntry } from "./zip.js";
import { RateLimiter } from "./rate-limit.js";
import { logEvent } from "./db.js";
import type { MediaKind } from "./media.js";

const MANIFEST_NAME = "checksums.sha256";

const selectionSchema = z.object({
  collectionId: z.string().max(64).optional(),
  ids: z.string().max(100_000).optional(),
  kind: z.enum(["video", "image", "other"]).optional(),
  starred: z.coerce.boolean().optional(),
  flagged: z.coerce.boolean().optional(),
  trash: z.coerce.boolean().optional(),
  search: z.string().max(200).optional(),
});

export function registerAdminRoutes(app: FastifyInstance, relay: Relay): void {
  const loginLimiter = new RateLimiter(10, 15 * 60_000);

  function requireAdmin(request: FastifyRequest): void {
    const raw = request.cookies[SESSION_COOKIE];
    if (!raw) throw new RelayError(401, "unauthenticated", "Sign in to continue");
    const unsigned = request.unsignCookie(raw);
    if (!unsigned.valid || !unsigned.value || !sessionIsValid(relay.db, unsigned.value)) {
      throw new RelayError(401, "unauthenticated", "Sign in to continue");
    }
  }

  function resolveAssets(query: unknown): AssetRow[] {
    const parsed = selectionSchema.parse(query ?? {});
    if (parsed.ids) {
      const ids = parsed.ids.split(",").map((id) => id.trim()).filter(Boolean);
      const assets: AssetRow[] = [];
      for (const id of ids) {
        const asset = relay.getAsset(id);
        if (asset) assets.push(asset);
      }
      if (assets.length === 0) throw new RelayError(404, "not_found", "No matching assets");
      return assets;
    }
    const { assets } = relay.listAssets({
      collectionId: parsed.collectionId ?? null,
      kind: (parsed.kind ?? null) as MediaKind | null,
      starred: parsed.starred ?? false,
      flagged: parsed.flagged ?? false,
      trash: parsed.trash ?? false,
      search: parsed.search ?? null,
      limit: MAX_LIST_LIMIT,
    });
    if (assets.length === 0) throw new RelayError(404, "not_found", "No matching assets");
    return assets;
  }

  // ------------------------------------------------------------------- session

  app.post("/api/admin/session", async (request, reply) => {
    const wait = loginLimiter.check(`login:${request.ip}`);
    if (wait > 0) {
      return reply
        .code(429)
        .header("retry-after", Math.ceil(wait / 1000))
        .send({ error: "rate_limited", message: "Too many sign-in attempts; try again later" });
    }
    const { password } = z.object({ password: z.string().min(1).max(512) }).parse(request.body);
    if (!(await checkAdminPassword(relay.db, password))) {
      logEvent(relay.db, { actor: request.ip, action: "admin.login_failed" });
      return reply.code(401).send({ error: "invalid_credentials", message: "Incorrect password" });
    }
    loginLimiter.reset(`login:${request.ip}`);
    const session = createSession(relay.db);
    logEvent(relay.db, { actor: "admin", action: "admin.login" });
    return reply
      .setCookie(SESSION_COOKIE, session.id, {
        path: "/",
        httpOnly: true,
        sameSite: "lax",
        secure: request.protocol === "https",
        signed: true,
        maxAge: Math.floor(SESSION_TTL_MS / 1000),
      })
      .send({ ok: true });
  });

  app.get("/api/admin/session", async (request) => {
    try {
      requireAdmin(request);
      return { authenticated: true };
    } catch {
      return { authenticated: false };
    }
  });

  app.delete("/api/admin/session", async (request, reply) => {
    const raw = request.cookies[SESSION_COOKIE];
    if (raw) {
      const unsigned = request.unsignCookie(raw);
      if (unsigned.valid && unsigned.value) destroySession(relay.db, unsigned.value);
    }
    return reply.clearCookie(SESSION_COOKIE, { path: "/" }).code(204).send();
  });

  // --------------------------------------------------------------- collections

  app.get("/api/admin/collections", async (request) => {
    requireAdmin(request);
    return { collections: relay.listCollections().map(collectionDto) };
  });

  app.post("/api/admin/collections", async (request, reply) => {
    requireAdmin(request);
    const input = z
      .object({ name: z.string().min(1).max(200), instructions: z.string().max(4000).default("") })
      .parse(request.body);
    const collection = relay.createCollection(input.name, input.instructions);
    return reply.code(201).send({ collection: collectionDto(collection) });
  });

  app.patch("/api/admin/collections/:id", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    const input = z
      .object({
        name: z.string().min(1).max(200).optional(),
        instructions: z.string().max(4000).optional(),
        closed: z.boolean().optional(),
      })
      .parse(request.body);
    return { collection: collectionDto(relay.updateCollection(id, input)) };
  });

  app.post("/api/admin/collections/:id/rotate-token", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    return { collection: collectionDto(relay.rotateUploadToken(id)) };
  });

  app.delete("/api/admin/collections/:id", async (request, reply) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    await relay.deleteCollection(id);
    return reply.code(204).send();
  });

  // -------------------------------------------------------------------- assets

  app.get("/api/admin/assets", async (request) => {
    requireAdmin(request);
    const query = z
      .object({
        collectionId: z.string().max(64).optional(),
        kind: z.enum(["video", "image", "other"]).optional(),
        starred: z.coerce.boolean().optional(),
        flagged: z.coerce.boolean().optional(),
        trash: z.coerce.boolean().optional(),
        search: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(MAX_LIST_LIMIT).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      })
      .parse(request.query);

    const result = relay.listAssets({
      collectionId: query.collectionId ?? null,
      kind: (query.kind ?? null) as MediaKind | null,
      starred: query.starred ?? false,
      flagged: query.flagged ?? false,
      trash: query.trash ?? false,
      search: query.search ?? null,
      limit: query.limit ?? 100,
      offset: query.offset ?? 0,
    });
    return { assets: result.assets.map(assetDto), total: result.total, totalBytes: result.totalBytes };
  });

  app.get("/api/admin/assets/:id", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    const asset = relay.getAsset(id);
    if (!asset) throw new RelayError(404, "not_found", "Asset not found");
    return {
      asset: assetDto(asset),
      probe: asset.probe_json ? (JSON.parse(asset.probe_json) as unknown) : null,
    };
  });

  app.post("/api/admin/assets/:id/star", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    const { starred } = z.object({ starred: z.boolean() }).parse(request.body);
    return { asset: assetDto(relay.setStarred(id, starred)) };
  });

  app.post("/api/admin/assets/:id/verify", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    return relay.verifyAsset(id);
  });

  app.delete("/api/admin/assets/:id", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    return { asset: assetDto(relay.trashAsset(id)) };
  });

  app.post("/api/admin/assets/:id/restore", async (request) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    return { asset: assetDto(relay.restoreAsset(id)) };
  });

  app.delete("/api/admin/assets/:id/purge", async (request, reply) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    await relay.purgeAsset(id);
    return reply.code(204).send();
  });

  // ----------------------------------------------------------------- downloads

  app.get("/api/admin/assets/:id/original", async (request, reply) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    const { inline } = z.object({ inline: z.coerce.boolean().optional() }).parse(request.query);
    const asset = relay.getAsset(id);
    if (!asset) throw new RelayError(404, "not_found", "Asset not found");
    if (!inline) relay.markDownloaded([asset.id]);
    return sendOriginal(request, reply, relay, asset, { mode: inline ? "inline" : "attachment" });
  });

  app.get("/api/admin/assets/:id/thumbnail", async (request, reply) => {
    requireAdmin(request);
    const { id } = request.params as { id: string };
    const asset = relay.getAsset(id);
    if (!asset?.thumb_ext) throw new RelayError(404, "not_found", "No preview available");
    const path = relay.storage.thumbPath(asset.id, asset.thumb_ext);
    if (!fs.existsSync(path)) throw new RelayError(404, "not_found", "No preview available");
    return reply
      .header("content-type", "image/jpeg")
      .header("cache-control", "private, max-age=86400")
      .header("x-content-type-options", "nosniff")
      .send(fs.createReadStream(path));
  });

  /**
   * Bulk download as a stored (uncompressed) ZIP64 archive.
   *
   * Originals are copied into the archive byte for byte, a checksum manifest is
   * included so the recipient can verify them offline, and the exact archive
   * length is known in advance so the browser shows real progress.
   */
  app.get("/api/admin/download.zip", async (request, reply) => {
    requireAdmin(request);
    const assets = resolveAssets(request.query);
    const entries = await buildZipEntries(relay, assets);
    const total = zipSize(entries);
    const name = archiveName(relay, request.query);

    relay.markDownloaded(assets.map((asset) => asset.id));
    logEvent(relay.db, {
      actor: "admin",
      action: "download.zip",
      detail: `${assets.length} files, ${total} bytes`,
    });

    reply
      .header("content-type", "application/zip")
      .header("content-length", total)
      .header("content-disposition", contentDisposition(name, "attachment"))
      .header("x-relay-file-count", String(assets.length))
      .header("x-relay-manifest", MANIFEST_NAME)
      .header("cache-control", "no-store");
    return reply.send(createZipStream(entries));
  });

  /** `shasum -a 256 -c` compatible manifest for verifying a download offline. */
  app.get("/api/admin/checksums.sha256", async (request, reply) => {
    requireAdmin(request);
    const assets = resolveAssets(request.query);
    const taken = new Set<string>();
    const body = manifestBody(assets.map((asset) => ({ asset, name: uniqueEntryName(taken, asset.filename) })));
    return reply
      .header("content-type", "text/plain; charset=utf-8")
      .header("content-disposition", contentDisposition(MANIFEST_NAME, "attachment"))
      .send(body);
  });

  // --------------------------------------------------------------------- admin

  app.get("/api/admin/stats", async (request) => {
    requireAdmin(request);
    const live = relay.db
      .prepare<[], { files: number; bytes: number; flagged: number; unverified: number }>(
        `SELECT COUNT(*) AS files,
                COALESCE(SUM(size), 0) AS bytes,
                COALESCE(SUM(recompressed), 0) AS flagged,
                COALESCE(SUM(CASE WHEN integrity <> 'verified' THEN 1 ELSE 0 END), 0) AS unverified
           FROM assets WHERE deleted_at IS NULL`,
      )
      .get()!;
    const trashed = relay.db
      .prepare<[], { files: number }>("SELECT COUNT(*) AS files FROM assets WHERE deleted_at IS NOT NULL")
      .get()!;
    const stored = relay.db
      .prepare<[], { objects: number; bytes: number }>("SELECT COUNT(*) AS objects, COALESCE(SUM(size), 0) AS bytes FROM objects")
      .get()!;
    return {
      files: live.files,
      bytes: live.bytes,
      flagged: live.flagged,
      unverified: live.unverified,
      trashed: trashed.files,
      storedObjects: stored.objects,
      storedBytes: stored.bytes,
      // Deduplication savings: the same clip sent by two guests is stored once.
      dedupedBytes: Math.max(0, live.bytes - stored.bytes),
      collections: relay.listCollections().length,
    };
  });

  app.get("/api/admin/events", async (request) => {
    requireAdmin(request);
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() }).parse(request.query);
    const events = relay.db
      .prepare<[number], { id: number; at: number; actor: string; action: string; subject: string | null; detail: string }>(
        "SELECT * FROM events ORDER BY at DESC, id DESC LIMIT ?",
      )
      .all(limit ?? 100);
    return { events };
  });
}

function archiveName(relay: Relay, query: unknown): string {
  const parsed = selectionSchema.safeParse(query ?? {});
  const collectionId = parsed.success ? parsed.data.collectionId : undefined;
  const collection = collectionId ? relay.getCollection(collectionId) : null;
  const base = (collection?.name ?? "relay-originals").replace(/[^\w\-. ]+/g, "_").trim() || "relay-originals";
  const stamp = new Date().toISOString().slice(0, 10);
  return `${base} ${stamp}.zip`;
}

function manifestBody(items: Array<{ asset: AssetRow; name: string }>): string {
  const lines = [
    "# relay original-media manifest",
    "# verify with: shasum -a 256 -c checksums.sha256",
    "",
    ...items.map(({ asset, name }) => `${asset.sha256}  ${name}`),
  ];
  return `${lines.join("\n")}\n`;
}

async function buildZipEntries(relay: Relay, assets: AssetRow[]): Promise<ZipEntry[]> {
  const taken = new Set<string>();
  const named: Array<{ asset: AssetRow; name: string }> = [];
  const entries: ZipEntry[] = [];

  for (const asset of assets) {
    const size = await relay.storage.objectSize(asset.sha256);
    if (size === null) continue;
    const name = uniqueEntryName(taken, asset.filename);
    named.push({ asset, name });
    entries.push({
      name,
      size,
      crc32: await relay.ensureObjectCrc32(asset.sha256),
      modified: new Date(asset.captured_at ?? asset.uploaded_at),
      open: () => relay.storage.createObjectReadStream(asset.sha256),
    });
  }

  if (entries.length === 0) throw new RelayError(410, "objects_missing", "Stored bytes for this selection are missing");

  const manifest = Buffer.from(manifestBody(named), "utf8");
  entries.push({
    name: uniqueEntryName(taken, MANIFEST_NAME),
    size: manifest.length,
    crc32: crc32(manifest),
    modified: new Date(),
    open: () => Readable.from(manifest),
  });

  return entries;
}
