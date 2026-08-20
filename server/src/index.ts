import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { ensureAdminPassword } from "./auth.js";
import { hasFfmpeg } from "./media.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const { app, relay, close } = await buildApp(config, { logger: true });

  const generatedPassword = await ensureAdminPassword(relay.db, config.adminPassword);
  const pruned = await relay.pruneStaleUploads();

  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(`received ${signal}, shutting down`);
    await close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ host: config.host, port: config.port });

  app.log.info(
    {
      dataDir: config.dataDir,
      chunkSize: config.chunkSize,
      ffmpeg: await hasFfmpeg(),
      abandonedUploadsPruned: pruned,
    },
    "relay ready",
  );

  if (generatedPassword) {
    app.log.warn(
      `No RELAY_ADMIN_PASSWORD was set. Generated admin password: ${generatedPassword}\n` +
        "Store it now -- it is not shown again. Set RELAY_ADMIN_PASSWORD to choose your own.",
    );
  }
  if (!config.adminPassword && !generatedPassword) {
    app.log.info("Using the admin password stored in the database.");
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
