import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Readable } from "node:stream";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createZipStream, uniqueEntryName, zipSize, type ZipEntry } from "../zip.js";
import { crc32 } from "../checksums.js";
import { fakeMedia } from "./harness.js";

const run = promisify(execFile);

function entryFor(name: string, bytes: Buffer): ZipEntry {
  return {
    name,
    size: bytes.length,
    crc32: crc32(bytes),
    modified: new Date("2024-06-01T12:34:56Z"),
    open: () => Readable.from(bytes),
  };
}

async function collect(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(parts);
}

async function unzipAvailable(): Promise<boolean> {
  try {
    await run("unzip", ["-v"]);
    return true;
  } catch {
    return false;
  }
}

describe("stored ZIP64 writer", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "relay-zip-"));
  });

  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("predicts the archive size exactly", async () => {
    const entries = [entryFor("IMG_0001.MOV", fakeMedia(5000)), entryFor("notes.txt", Buffer.from("hello"))];
    const archive = await collect(createZipStream(entries));
    expect(archive.length).toBe(zipSize(entries));
  });

  it("stores entries without compressing them", async () => {
    // Highly compressible input: a deflating writer would shrink it.
    const bytes = Buffer.alloc(100_000, 0x41);
    const entries = [entryFor("flat.bin", bytes)];
    const archive = await collect(createZipStream(entries));
    expect(archive.length).toBeGreaterThan(bytes.length);
  });

  it("produces an archive the system unzip accepts, with byte-identical contents", async () => {
    if (!(await unzipAvailable())) return;

    const media = fakeMedia(120_000, 5);
    const photo = fakeMedia(9_999, 6);
    const entries = [entryFor("IMG_0001.MOV", media), entryFor("IMG_0002.HEIC", photo)];

    const archivePath = path.join(dir, "out.zip");
    await fsp.writeFile(archivePath, await collect(createZipStream(entries)));

    const { stdout } = await run("unzip", ["-t", archivePath]);
    expect(stdout).toContain("No errors detected");

    await run("unzip", ["-q", archivePath, "-d", path.join(dir, "extracted")]);
    expect((await fsp.readFile(path.join(dir, "extracted", "IMG_0001.MOV"))).equals(media)).toBe(true);
    expect((await fsp.readFile(path.join(dir, "extracted", "IMG_0002.HEIC"))).equals(photo)).toBe(true);
  });

  it("handles non-ASCII names", async () => {
    if (!(await unzipAvailable())) return;
    const bytes = fakeMedia(1234, 8);
    const archivePath = path.join(dir, "utf8.zip");
    await fsp.writeFile(archivePath, await collect(createZipStream([entryFor("día en la playa.mov", bytes)])));
    const { stdout } = await run("unzip", ["-t", archivePath]);
    expect(stdout).toContain("No errors detected");
  });

  it("aborts the stream when stored bytes disagree with the recorded checksum", async () => {
    const bytes = fakeMedia(4096, 9);
    const tampered: ZipEntry = { ...entryFor("bad.mov", bytes), crc32: 12345 };
    await expect(collect(createZipStream([tampered]))).rejects.toThrow(/CRC-32 mismatch/);
  });

  it("aborts when an entry is shorter than expected", async () => {
    const bytes = fakeMedia(4096, 10);
    const truncated: ZipEntry = { ...entryFor("short.mov", bytes), size: bytes.length + 10 };
    await expect(collect(createZipStream([truncated]))).rejects.toThrow(/expected/);
  });

  it("de-duplicates colliding filenames from different phones", () => {
    const taken = new Set<string>();
    expect(uniqueEntryName(taken, "IMG_0042.MOV")).toBe("IMG_0042.MOV");
    expect(uniqueEntryName(taken, "IMG_0042.MOV")).toBe("IMG_0042 (2).MOV");
    expect(uniqueEntryName(taken, "IMG_0042.MOV")).toBe("IMG_0042 (3).MOV");
    expect(uniqueEntryName(taken, "a/b/../c.mov")).toBe("a_b_.._c.mov");
  });
});
