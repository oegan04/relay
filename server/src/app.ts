import fs from "node:fs";
import path from "node:path";
import Fastify, { LogController, type FastifyInstance, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import { ZodError } from "zod";
import type { Config } from "./config.js";
import { openDb, type Db } from "./db.js";
import { Relay, RelayError } from "./service.js";
import { registerPortalRoutes } from "./routes-portal.js";
import { registerAdminRoutes } from "./routes-admin.js";

/**
 * Portal requests are not logged per-request: a single large upload is thousands
 * of chunk requests, and the URL carries the share-link token, which is a
 * credential that has no business sitting in a log file. Uploads are recorded in
 * the events table instead.
 */
class UploadQuietLogController extends LogController {
  override isLogDisabled(request: FastifyRequest): boolean {
    return request.url.startsWith("/api/portal/");
  }
}

export interface RelayApp {
  app: FastifyInstance;
  relay: Relay;
  db: Db;
  config: Config;
  close: () => Promise<void>;
}

export async function buildApp(config: Config, options: { logger?: boolean } = {}): Promise<RelayApp> {
  const db = openDb(config.dataDir);
  const relay = new Relay(db, config);

  const app = Fastify({
    logger: options.logger ?? false,
    trustProxy: config.trustProxy,
    // JSON payloads are small; chunk uploads raise this per route.
    bodyLimit: 1024 * 1024,
    // fastify@5 types declare a class here while the runtime requires an
    // instance, so the option is passed through untyped.
    logController: new UploadQuietLogController() as never,
  });

  await app.register(cookie, { secret: config.sessionSecret });

  // Chunks are handed to the route as the raw request stream so they can be
  // written straight to disk without ever being buffered whole.
  app.addContentTypeParser("application/octet-stream", (_request, payload, done) => {
    done(null, payload);
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof RelayError) {
      return reply.code(error.statusCode).send({ error: error.code, message: error.message, ...error.details });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({
        error: "invalid_request",
        message: "Request did not match the expected shape",
        issues: error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })),
      });
    }
    const fastifyError = error as { statusCode?: number; code?: string; message?: string };
    if (fastifyError.statusCode && fastifyError.statusCode < 500) {
      return reply
        .code(fastifyError.statusCode)
        .send({ error: fastifyError.code ?? "request_error", message: fastifyError.message ?? "Request failed" });
    }
    request.log.error({ err: error }, "unhandled error");
    return reply.code(500).send({ error: "internal_error", message: "Something went wrong" });
  });

  app.get("/api/health", async () => ({
    ok: true,
    chunkSize: config.chunkSize,
    maxFileSize: config.maxFileSize,
  }));

  registerPortalRoutes(app, relay);
  registerAdminRoutes(app, relay);

  // Serve the built client when it is present, with SPA fallback for the
  // uploader and admin routes.
  if (fs.existsSync(config.webDir)) {
    await app.register(fastifyStatic, {
      root: config.webDir,
      index: ["index.html"],
      wildcard: false,
      setHeaders: (response, filePath) => {
        // The document must always be revalidated: it names the hashed bundles,
        // and a cached copy pointing at a previous deployment's filenames renders
        // as a blank page. The bundles themselves are content-hashed, so they can
        // be cached forever.
        if (filePath.endsWith(".html")) response.header("cache-control", "no-cache");
        else if (/[\\/]assets[\\/]/.test(filePath)) {
          response.header("cache-control", "public, max-age=31536000, immutable");
        }
      },
    });
    app.setNotFoundHandler(async (request, reply) => {
      if (request.url.startsWith("/api/")) {
        return reply.code(404).send({ error: "not_found", message: "No such endpoint" });
      }
      return reply
        .type("text/html")
        .header("cache-control", "no-cache")
        .send(fs.createReadStream(path.join(config.webDir, "index.html")));
    });
  } else {
    app.setNotFoundHandler(async (_request, reply) =>
      reply.code(404).send({ error: "not_found", message: "No such endpoint" }),
    );
  }

  return {
    app,
    relay,
    db,
    config,
    close: async () => {
      await app.close();
      db.close();
    },
  };
}
