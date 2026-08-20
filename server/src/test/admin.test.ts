import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHarness, fakeMedia, sha256, uploadFile, ADMIN_PASSWORD, type Harness } from "./harness.js";
import { parseRange, contentDisposition } from "../download.js";

const run = promisify(execFile);

describe("admin portal", () => {
  let harness: Harness;
  let cookie: string;
  let token: string;
  let collectionId: string;

  beforeEach(async () => {
    harness = await createHarness();
    const collection = harness.relay.createCollection("Beach trip", "Originals only please");
    token = collection.upload_token;
    collectionId = collection.id;
    cookie = await harness.login();
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("requires a session for every admin endpoint", async () => {
    for (const url of ["/api/admin/collections", "/api/admin/assets", "/api/admin/stats", "/api/admin/download.zip"]) {
      const response = await harness.app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(401);
    }
  });

  it("rejects a wrong password and rate limits repeated attempts", async () => {
    const bad = await harness.app.inject({ method: "POST", url: "/api/admin/session", payload: { password: "nope" } });
    expect(bad.statusCode).toBe(401);

    let sawRateLimit = false;
    for (let attempt = 0; attempt < 15; attempt += 1) {
      const response = await harness.app.inject({
        method: "POST",
        url: "/api/admin/session",
        payload: { password: "nope" },
      });
      if (response.statusCode === 429) sawRateLimit = true;
    }
    expect(sawRateLimit).toBe(true);
  });

  it("downloads an original byte for byte with a verifiable digest", async () => {
    const bytes = fakeMedia(4096 + 11, 77);
    const uploaded = await uploadFile(harness, token, { filename: "IMG_1234.MOV", bytes });

    const response = await harness.app.inject({
      method: "GET",
      url: `/api/admin/assets/${uploaded.assetId}/original`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-length"]).toBe(String(bytes.length));
    expect(response.headers["content-disposition"]).toContain('filename="IMG_1234.MOV"');
    expect(response.headers["accept-ranges"]).toBe("bytes");
    expect(response.headers["x-relay-sha256"]).toBe(sha256(bytes));
    expect(response.rawPayload.equals(bytes)).toBe(true);
    expect(sha256(response.rawPayload)).toBe(sha256(bytes));
  });

  it("serves byte ranges so an interrupted download can resume", async () => {
    const bytes = fakeMedia(10_000, 78);
    const uploaded = await uploadFile(harness, token, { filename: "long.mov", bytes });
    const url = `/api/admin/assets/${uploaded.assetId}/original`;

    const middle = await harness.app.inject({ method: "GET", url, headers: { cookie, range: "bytes=100-199" } });
    expect(middle.statusCode).toBe(206);
    expect(middle.headers["content-range"]).toBe(`bytes 100-199/${bytes.length}`);
    expect(middle.rawPayload.equals(bytes.subarray(100, 200))).toBe(true);

    const tail = await harness.app.inject({ method: "GET", url, headers: { cookie, range: "bytes=9990-" } });
    expect(tail.statusCode).toBe(206);
    expect(tail.rawPayload.equals(bytes.subarray(9990))).toBe(true);

    const suffix = await harness.app.inject({ method: "GET", url, headers: { cookie, range: "bytes=-10" } });
    expect(suffix.rawPayload.equals(bytes.subarray(bytes.length - 10))).toBe(true);

    const beyond = await harness.app.inject({ method: "GET", url, headers: { cookie, range: "bytes=99999-" } });
    expect(beyond.statusCode).toBe(416);
    expect(beyond.headers["content-range"]).toBe(`bytes */${bytes.length}`);
  });

  it("answers a conditional request with 304", async () => {
    const bytes = fakeMedia(512, 79);
    const uploaded = await uploadFile(harness, token, { filename: "small.mov", bytes });
    const url = `/api/admin/assets/${uploaded.assetId}/original`;
    const first = await harness.app.inject({ method: "GET", url, headers: { cookie } });
    const again = await harness.app.inject({
      method: "GET",
      url,
      headers: { cookie, "if-none-match": first.headers.etag as string },
    });
    expect(again.statusCode).toBe(304);
  });

  it("sandboxes inline previews of uploader-supplied bytes", async () => {
    const uploaded = await uploadFile(harness, token, { filename: "preview.mov", bytes: fakeMedia(256, 80) });
    const response = await harness.app.inject({
      method: "GET",
      url: `/api/admin/assets/${uploaded.assetId}/original?inline=1`,
      headers: { cookie },
    });
    expect(response.headers["content-disposition"]).toContain("inline");
    expect(response.headers["content-security-policy"]).toContain("sandbox");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });

  it("bundles a collection into a valid stored archive with a checksum manifest", async () => {
    const first = fakeMedia(20_000, 81);
    const second = fakeMedia(7_777, 82);
    await uploadFile(harness, token, { filename: "IMG_0001.MOV", bytes: first });
    await uploadFile(harness, token, { filename: "IMG_0002.HEIC", bytes: second, contentType: "image/heic" });

    const response = await harness.app.inject({
      method: "GET",
      url: `/api/admin/download.zip?collectionId=${collectionId}`,
      headers: { cookie },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("application/zip");
    expect(response.headers["x-relay-file-count"]).toBe("2");
    expect(Number(response.headers["content-length"])).toBe(response.rawPayload.length);

    const archivePath = path.join(harness.dataDir, "download.zip");
    await fsp.writeFile(archivePath, response.rawPayload);
    const { stdout } = await run("unzip", ["-t", archivePath]);
    expect(stdout).toContain("No errors detected");

    const extracted = path.join(harness.dataDir, "extracted");
    await run("unzip", ["-q", archivePath, "-d", extracted]);
    expect((await fsp.readFile(path.join(extracted, "IMG_0001.MOV"))).equals(first)).toBe(true);
    expect((await fsp.readFile(path.join(extracted, "IMG_0002.HEIC"))).equals(second)).toBe(true);

    const manifest = await fsp.readFile(path.join(extracted, "checksums.sha256"), "utf8");
    expect(manifest).toContain(`${sha256(first)}  IMG_0001.MOV`);
    expect(manifest).toContain(`${sha256(second)}  IMG_0002.HEIC`);

    // The manifest is the real thing: shasum verifies the extracted files.
    const verify = await run("shasum", ["-a", "256", "-c", "checksums.sha256"], { cwd: extracted }).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }),
    );
    expect(verify.stdout).toContain("IMG_0001.MOV: OK");
    expect(verify.stdout).toContain("IMG_0002.HEIC: OK");
  });

  it("downloads only the selected assets", async () => {
    const keep = await uploadFile(harness, token, { filename: "keep.mov", bytes: fakeMedia(1000, 83) });
    await uploadFile(harness, token, { filename: "skip.mov", bytes: fakeMedia(1000, 84) });

    const response = await harness.app.inject({
      method: "GET",
      url: `/api/admin/download.zip?ids=${keep.assetId}`,
      headers: { cookie },
    });
    expect(response.headers["x-relay-file-count"]).toBe("1");

    const archivePath = path.join(harness.dataDir, "one.zip");
    await fsp.writeFile(archivePath, response.rawPayload);
    const { stdout } = await run("unzip", ["-Z", "-1", archivePath]);
    expect(stdout.split("\n").filter(Boolean).sort()).toEqual(["checksums.sha256", "keep.mov"]);
  });

  it("re-verifies stored bytes on demand and notices corruption", async () => {
    const bytes = fakeMedia(2048, 85);
    const uploaded = await uploadFile(harness, token, { filename: "check.mov", bytes });

    const good = await harness.app.inject({
      method: "POST",
      url: `/api/admin/assets/${uploaded.assetId}/verify`,
      headers: { cookie },
    });
    expect(good.json()).toMatchObject({ ok: true, expected: sha256(bytes), actual: sha256(bytes) });

    // Simulate bit rot on disk.
    const objectPath = harness.relay.storage.objectPath(uploaded.sha256);
    await fsp.chmod(objectPath, 0o640);
    const corrupted = Buffer.from(bytes);
    corrupted.writeUInt8(corrupted.readUInt8(10) ^ 0xff, 10);
    await fsp.writeFile(objectPath, corrupted);

    const bad = await harness.app.inject({
      method: "POST",
      url: `/api/admin/assets/${uploaded.assetId}/verify`,
      headers: { cookie },
    });
    expect(bad.json()).toMatchObject({ ok: false });
    expect(harness.relay.getAsset(uploaded.assetId)!.integrity).toBe("corrupt");

    // A bulk download aborts rather than hand over bytes that no longer match
    // their checksum, so a truncated archive is impossible to mistake for a
    // complete one.
    await expect(
      harness.app.inject({
        method: "GET",
        url: `/api/admin/download.zip?ids=${uploaded.assetId}`,
        headers: { cookie },
      }),
    ).rejects.toThrow();
  });

  it("moves assets to trash, restores them, and purges stored bytes", async () => {
    const bytes = fakeMedia(1024, 86);
    const uploaded = await uploadFile(harness, token, { filename: "temp.mov", bytes });
    const objectPath = harness.relay.storage.objectPath(uploaded.sha256);

    await harness.app.inject({ method: "DELETE", url: `/api/admin/assets/${uploaded.assetId}`, headers: { cookie } });
    expect(harness.relay.listAssets({}).total).toBe(0);
    expect(harness.relay.listAssets({ trash: true }).total).toBe(1);
    await fsp.access(objectPath);

    await harness.app.inject({
      method: "POST",
      url: `/api/admin/assets/${uploaded.assetId}/restore`,
      headers: { cookie },
    });
    expect(harness.relay.listAssets({}).total).toBe(1);

    await harness.app.inject({
      method: "DELETE",
      url: `/api/admin/assets/${uploaded.assetId}/purge`,
      headers: { cookie },
    });
    await expect(fsp.access(objectPath)).rejects.toThrow();
  });

  it("keeps shared bytes until the last reference is purged", async () => {
    const bytes = fakeMedia(1024, 87);
    const first = await uploadFile(harness, token, { filename: "same-a.mov", bytes });
    const second = await uploadFile(harness, token, { filename: "same-b.mov", bytes });
    const objectPath = harness.relay.storage.objectPath(first.sha256);

    await harness.app.inject({ method: "DELETE", url: `/api/admin/assets/${first.assetId}/purge`, headers: { cookie } });
    await fsp.access(objectPath);

    await harness.app.inject({ method: "DELETE", url: `/api/admin/assets/${second.assetId}/purge`, headers: { cookie } });
    await expect(fsp.access(objectPath)).rejects.toThrow();
  });

  it("reports storage and deduplication stats", async () => {
    const bytes = fakeMedia(5000, 88);
    await uploadFile(harness, token, { filename: "one.mov", bytes });
    await uploadFile(harness, token, { filename: "two.mov", bytes });

    const response = await harness.app.inject({ method: "GET", url: "/api/admin/stats", headers: { cookie } });
    expect(response.json()).toMatchObject({
      files: 2,
      bytes: 10_000,
      storedObjects: 1,
      storedBytes: 5000,
      dedupedBytes: 5000,
      unverified: 0,
    });
  });

  it("rotates a share link so old links stop working", async () => {
    const rotated = await harness.app.inject({
      method: "POST",
      url: `/api/admin/collections/${collectionId}/rotate-token`,
      headers: { cookie },
    });
    const next = (rotated.json() as { collection: { uploadToken: string } }).collection.uploadToken;
    expect(next).not.toBe(token);

    const old = await harness.app.inject({ method: "GET", url: `/api/portal/${token}` });
    expect(old.statusCode).toBe(404);
    const fresh = await harness.app.inject({ method: "GET", url: `/api/portal/${next}` });
    expect(fresh.statusCode).toBe(200);
  });

  it("signs out", async () => {
    const before = await harness.app.inject({ method: "GET", url: "/api/admin/session", headers: { cookie } });
    expect(before.json()).toMatchObject({ authenticated: true });

    await harness.app.inject({ method: "DELETE", url: "/api/admin/session", headers: { cookie } });
    const after = await harness.app.inject({ method: "GET", url: "/api/admin/session", headers: { cookie } });
    expect(after.json()).toMatchObject({ authenticated: false });
  });

  it("logs in with the configured password", async () => {
    const response = await harness.app.inject({
      method: "POST",
      url: "/api/admin/session",
      payload: { password: ADMIN_PASSWORD },
    });
    expect(response.statusCode).toBe(200);
  });
});

describe("range parsing", () => {
  it("covers the shapes media players send", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=10-20", 100)).toEqual({ start: 10, end: 20 });
    expect(parseRange("bytes=10-500", 100)).toEqual({ start: 10, end: 99 });
    expect(parseRange("bytes=-20", 100)).toEqual({ start: 80, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=50-40", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-10, 20-30", 100)).toBeNull();
    expect(parseRange("items=0-10", 100)).toBeNull();
  });
});

describe("content disposition", () => {
  it("keeps unicode filenames intact", () => {
    const header = contentDisposition("día en la playa.mov", "attachment");
    expect(header).toContain('filename="d_a en la playa.mov"');
    expect(header).toContain("filename*=UTF-8''d%C3%ADa%20en%20la%20playa.mov");
  });
});
