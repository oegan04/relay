import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fsp from "node:fs/promises";
import { createHarness, fakeMedia, sha256, uploadFile, type Harness } from "./harness.js";

describe("portal upload flow", () => {
  let harness: Harness;
  let token: string;

  beforeEach(async () => {
    harness = await createHarness();
    token = harness.relay.createCollection("Wedding", "Send the originals").upload_token;
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("stores a multi-chunk file byte for byte", async () => {
    const bytes = fakeMedia(1024 * 5 + 137);
    const uploaded = await uploadFile(harness, token, { filename: "IMG_0001.MOV", bytes });

    const asset = harness.relay.getAsset(uploaded.assetId)!;
    expect(asset.size).toBe(bytes.length);
    expect(asset.sha256).toBe(sha256(bytes));
    expect(asset.integrity).toBe("verified");
    expect(asset.kind).toBe("video");
    expect(asset.content_type).toBe("video/quicktime");

    const stored = await fsp.readFile(harness.relay.storage.objectPath(asset.sha256));
    expect(stored.equals(bytes)).toBe(true);
  });

  it("handles a file smaller than one chunk", async () => {
    const bytes = fakeMedia(11, 7);
    const uploaded = await uploadFile(harness, token, { filename: "IMG_0002.HEIC", bytes, contentType: "" });
    const asset = harness.relay.getAsset(uploaded.assetId)!;
    expect(asset.size).toBe(11);
    expect(asset.kind).toBe("image");
    // Browsers often send no content type for HEIC; the extension fills the gap.
    expect(asset.content_type).toBe("image/heic");
  });

  it("accepts chunks that arrive out of order", async () => {
    const bytes = fakeMedia(1024 * 3, 3);
    const begin = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { filename: "clip.mov", size: bytes.length, contentType: "video/quicktime", sha256: sha256(bytes) },
    });
    const { upload } = begin.json() as { upload: { id: string; chunkSize: number; totalChunks: number } };

    for (const index of [2, 0, 1]) {
      const slice = bytes.subarray(index * upload.chunkSize, (index + 1) * upload.chunkSize);
      const response = await harness.app.inject({
        method: "PUT",
        url: `/api/portal/${token}/uploads/${upload.id}/chunks/${index}`,
        headers: { "content-type": "application/octet-stream" },
        payload: slice,
      });
      expect(response.statusCode).toBe(202);
    }

    const complete = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads/${upload.id}/complete`,
      payload: { sha256: sha256(bytes) },
    });
    expect(complete.statusCode).toBe(201);
    const asset = harness.relay.getAsset((complete.json() as { assetId: string }).assetId)!;
    const stored = await fsp.readFile(harness.relay.storage.objectPath(asset.sha256));
    expect(stored.equals(bytes)).toBe(true);
  });

  it("resumes an interrupted upload without re-sending received chunks", async () => {
    const bytes = fakeMedia(1024 * 4, 11);
    const payload = {
      filename: "IMG_0003.MOV",
      size: bytes.length,
      contentType: "video/quicktime",
      sha256: sha256(bytes),
      capturedAt: 1700000000000,
    };

    const first = await harness.app.inject({ method: "POST", url: `/api/portal/${token}/uploads`, payload });
    const upload = (first.json() as { upload: { id: string; chunkSize: number } }).upload;
    await harness.app.inject({
      method: "PUT",
      url: `/api/portal/${token}/uploads/${upload.id}/chunks/0`,
      headers: { "content-type": "application/octet-stream" },
      payload: bytes.subarray(0, upload.chunkSize),
    });

    // The phone comes back and asks about the same file again.
    const resumed = await harness.app.inject({ method: "POST", url: `/api/portal/${token}/uploads`, payload });
    const resumedBody = resumed.json() as { upload: { id: string; receivedChunks: number[] } };
    expect(resumedBody.upload.id).toBe(upload.id);
    expect(resumedBody.upload.receivedChunks).toEqual([0]);

    for (const index of [1, 2, 3]) {
      await harness.app.inject({
        method: "PUT",
        url: `/api/portal/${token}/uploads/${upload.id}/chunks/${index}`,
        headers: { "content-type": "application/octet-stream" },
        payload: bytes.subarray(index * upload.chunkSize, (index + 1) * upload.chunkSize),
      });
    }
    const complete = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads/${upload.id}/complete`,
      payload: { sha256: sha256(bytes) },
    });
    expect(complete.statusCode).toBe(201);
  });

  it("does not let two devices resume into the same session", async () => {
    const payload = {
      filename: "IMG_0001.MOV",
      size: 2048,
      contentType: "video/quicktime",
      capturedAt: 1700000000000,
    };

    const first = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { ...payload, clientId: "phone-a" },
    });
    const second = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { ...payload, clientId: "phone-b" },
    });
    const again = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { ...payload, clientId: "phone-a" },
    });

    const idOf = (response: typeof first) => (response.json() as { upload: { id: string } }).upload.id;
    expect(idOf(first)).not.toBe(idOf(second));
    // The same device asking again gets its own session back to resume.
    expect(idOf(again)).toBe(idOf(first));
  });

  it("rejects a chunk whose checksum does not match its bytes", async () => {
    const bytes = fakeMedia(2048, 5);
    const begin = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { filename: "a.mov", size: bytes.length, contentType: "video/quicktime", sha256: sha256(bytes) },
    });
    const { upload } = begin.json() as { upload: { id: string; chunkSize: number } };

    const corrupted = Buffer.from(bytes.subarray(0, upload.chunkSize));
    corrupted.writeUInt8(corrupted.readUInt8(0) ^ 0xff, 0);
    const response = await harness.app.inject({
      method: "PUT",
      url: `/api/portal/${token}/uploads/${upload.id}/chunks/0`,
      headers: { "content-type": "application/octet-stream", "x-chunk-sha256": sha256(bytes.subarray(0, upload.chunkSize)) },
      payload: corrupted,
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: "chunk_checksum_mismatch" });
    expect(harness.relay.receivedChunks(upload.id)).toEqual([]);
  });

  it("refuses to publish a file whose whole-file digest disagrees with the device", async () => {
    const bytes = fakeMedia(1024 * 2, 9);
    const begin = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { filename: "b.mov", size: bytes.length, contentType: "video/quicktime", sha256: null },
    });
    const { upload } = begin.json() as { upload: { id: string; chunkSize: number; totalChunks: number } };

    for (let index = 0; index < upload.totalChunks; index += 1) {
      await harness.app.inject({
        method: "PUT",
        url: `/api/portal/${token}/uploads/${upload.id}/chunks/${index}`,
        headers: { "content-type": "application/octet-stream" },
        payload: bytes.subarray(index * upload.chunkSize, (index + 1) * upload.chunkSize),
      });
    }

    const wrong = sha256(Buffer.from("not the file"));
    const complete = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads/${upload.id}/complete`,
      payload: { sha256: wrong },
    });
    expect(complete.statusCode).toBe(422);
    expect(complete.json()).toMatchObject({ error: "checksum_mismatch", expected: wrong });
    // Nothing is published, and the session is reset so the phone can retry.
    expect(harness.relay.listAssets({}).total).toBe(0);
    expect(harness.relay.receivedChunks(upload.id)).toEqual([]);
  });

  it("rejects a chunk of the wrong length", async () => {
    const bytes = fakeMedia(1024 * 2, 13);
    const begin = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { filename: "c.mov", size: bytes.length, contentType: "video/quicktime", sha256: sha256(bytes) },
    });
    const { upload } = begin.json() as { upload: { id: string } };
    const response = await harness.app.inject({
      method: "PUT",
      url: `/api/portal/${token}/uploads/${upload.id}/chunks/0`,
      headers: { "content-type": "application/octet-stream" },
      payload: fakeMedia(64),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "bad_chunk_size" });
  });

  it("skips the transfer when identical bytes are already stored", async () => {
    const bytes = fakeMedia(1024 * 2, 21);
    await uploadFile(harness, token, { filename: "IMG_9000.MOV", bytes });

    const second = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { filename: "IMG_9000.MOV", size: bytes.length, contentType: "video/quicktime", sha256: sha256(bytes) },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: "complete", deduplicated: true });

    // Two assets, one stored object.
    expect(harness.relay.listAssets({}).total).toBe(2);
    const objects = harness.db.prepare("SELECT COUNT(*) AS n FROM objects").get() as { n: number };
    expect(objects.n).toBe(1);
  });

  it("flags video that the iOS photo picker re-encoded, and trusts the Files app path", async () => {
    const converted = await uploadFile(harness, token, {
      filename: "IMG_0100.mp4",
      bytes: fakeMedia(512, 31),
      contentType: "video/mp4",
      sourceHint: "photo-library",
    });
    expect(harness.relay.getAsset(converted.assetId)!.recompressed).toBe(1);

    const original = await uploadFile(harness, token, {
      filename: "IMG_0101.MOV",
      bytes: fakeMedia(512, 32),
      contentType: "video/quicktime",
      sourceHint: "photo-library",
    });
    expect(harness.relay.getAsset(original.assetId)!.recompressed).toBe(0);
  });

  it("refuses an empty file rather than storing a verified nothing", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${token}/uploads`,
      payload: { filename: "IMG_0500.MOV", size: 0, contentType: "video/quicktime" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: "empty_file" });
    expect(harness.relay.listAssets({}).total).toBe(0);
  });

  it("rejects uploads through an unknown or closed link", async () => {
    const unknown = await harness.app.inject({ method: "GET", url: "/api/portal/nope" });
    expect(unknown.statusCode).toBe(404);

    const collection = harness.relay.createCollection("Closed", "");
    harness.relay.updateCollection(collection.id, { closed: true });
    const response = await harness.app.inject({
      method: "POST",
      url: `/api/portal/${collection.upload_token}/uploads`,
      payload: { filename: "x.mov", size: 10, contentType: "video/quicktime" },
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: "collection_closed" });
  });

  it("strips directory components from client filenames", async () => {
    const uploaded = await uploadFile(harness, token, {
      filename: "../../etc/passwd.mov",
      bytes: fakeMedia(64, 41),
    });
    expect(harness.relay.getAsset(uploaded.assetId)!.filename).toBe("passwd.mov");
  });
});
