import { Readable } from "node:stream";
import { crc32 } from "./checksums.js";

export interface ZipEntry {
  /** Path inside the archive. Must already be de-duplicated. */
  name: string;
  size: number;
  /** CRC-32 of the file, known up front so no data descriptors are needed. */
  crc32: number;
  modified: Date;
  open: () => Readable;
}

const LOCAL_HEADER_SIZE = 30;
const LOCAL_ZIP64_EXTRA_SIZE = 20;
const CENTRAL_HEADER_SIZE = 46;
const CENTRAL_ZIP64_EXTRA_SIZE = 28;
const ZIP64_EOCD_SIZE = 56;
const ZIP64_LOCATOR_SIZE = 20;
const EOCD_SIZE = 22;

const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;
/** Flag bit 11: file names are UTF-8. */
const FLAG_UTF8 = 0x0800;
/** ZIP 4.5 -- required for the ZIP64 extra fields we always emit. */
const VERSION_ZIP64 = 45;

function nameBytes(name: string): Buffer {
  return Buffer.from(name, "utf8");
}

function dosDateTime(date: Date): { time: number; date: number } {
  // The DOS epoch starts in 1980 and has two-second resolution.
  const year = Math.max(1980, date.getFullYear());
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

/**
 * Exact byte length of the archive produced by {@link createZipStream}.
 *
 * Stored entries have no compression, so the total is fully known before a
 * single byte is read. That lets the portal send a real Content-Length and give
 * the operator an accurate progress bar on multi-gigabyte downloads.
 */
export function zipSize(entries: ZipEntry[]): number {
  let total = 0;
  for (const entry of entries) {
    const name = nameBytes(entry.name).length;
    total += LOCAL_HEADER_SIZE + name + LOCAL_ZIP64_EXTRA_SIZE + entry.size;
    total += CENTRAL_HEADER_SIZE + name + CENTRAL_ZIP64_EXTRA_SIZE;
  }
  return total + ZIP64_EOCD_SIZE + ZIP64_LOCATOR_SIZE + EOCD_SIZE;
}

function localHeader(entry: ZipEntry): Buffer {
  const name = nameBytes(entry.name);
  const { time, date } = dosDateTime(entry.modified);
  const header = Buffer.alloc(LOCAL_HEADER_SIZE);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(VERSION_ZIP64, 4);
  header.writeUInt16LE(FLAG_UTF8, 6);
  header.writeUInt16LE(0, 8); // stored, never deflated
  header.writeUInt16LE(time, 10);
  header.writeUInt16LE(date, 12);
  header.writeUInt32LE(entry.crc32 >>> 0, 14);
  header.writeUInt32LE(U32_MAX, 18); // sizes live in the ZIP64 extra field
  header.writeUInt32LE(U32_MAX, 22);
  header.writeUInt16LE(name.length, 26);
  header.writeUInt16LE(LOCAL_ZIP64_EXTRA_SIZE, 28);

  const extra = Buffer.alloc(LOCAL_ZIP64_EXTRA_SIZE);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(16, 2);
  extra.writeBigUInt64LE(BigInt(entry.size), 4);
  extra.writeBigUInt64LE(BigInt(entry.size), 12);

  return Buffer.concat([header, name, extra]);
}

function centralHeader(entry: ZipEntry, localOffset: number): Buffer {
  const name = nameBytes(entry.name);
  const { time, date } = dosDateTime(entry.modified);
  const header = Buffer.alloc(CENTRAL_HEADER_SIZE);
  header.writeUInt32LE(0x02014b50, 0);
  header.writeUInt16LE((3 << 8) | VERSION_ZIP64, 4); // made by unix
  header.writeUInt16LE(VERSION_ZIP64, 6);
  header.writeUInt16LE(FLAG_UTF8, 8);
  header.writeUInt16LE(0, 10);
  header.writeUInt16LE(time, 12);
  header.writeUInt16LE(date, 14);
  header.writeUInt32LE(entry.crc32 >>> 0, 16);
  header.writeUInt32LE(U32_MAX, 20);
  header.writeUInt32LE(U32_MAX, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt16LE(CENTRAL_ZIP64_EXTRA_SIZE, 30);
  header.writeUInt16LE(0, 32); // comment length
  header.writeUInt16LE(0, 34); // disk number start
  header.writeUInt16LE(0, 36); // internal attributes
  header.writeUInt32LE(0o644 << 16, 38); // unix mode in the high word
  header.writeUInt32LE(U32_MAX, 42);

  const extra = Buffer.alloc(CENTRAL_ZIP64_EXTRA_SIZE);
  extra.writeUInt16LE(0x0001, 0);
  extra.writeUInt16LE(24, 2);
  extra.writeBigUInt64LE(BigInt(entry.size), 4);
  extra.writeBigUInt64LE(BigInt(entry.size), 12);
  extra.writeBigUInt64LE(BigInt(localOffset), 20);

  return Buffer.concat([header, name, extra]);
}

function endOfCentralDirectory(count: number, centralSize: number, centralOffset: number): Buffer {
  const zip64 = Buffer.alloc(ZIP64_EOCD_SIZE);
  zip64.writeUInt32LE(0x06064b50, 0);
  zip64.writeBigUInt64LE(BigInt(ZIP64_EOCD_SIZE - 12), 4);
  zip64.writeUInt16LE((3 << 8) | VERSION_ZIP64, 12);
  zip64.writeUInt16LE(VERSION_ZIP64, 14);
  zip64.writeUInt32LE(0, 16);
  zip64.writeUInt32LE(0, 20);
  zip64.writeBigUInt64LE(BigInt(count), 24);
  zip64.writeBigUInt64LE(BigInt(count), 32);
  zip64.writeBigUInt64LE(BigInt(centralSize), 40);
  zip64.writeBigUInt64LE(BigInt(centralOffset), 48);

  const locator = Buffer.alloc(ZIP64_LOCATOR_SIZE);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeUInt32LE(0, 4);
  locator.writeBigUInt64LE(BigInt(centralOffset + centralSize), 8);
  locator.writeUInt32LE(1, 16);

  const eocd = Buffer.alloc(EOCD_SIZE);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Math.min(count, U16_MAX), 8);
  eocd.writeUInt16LE(Math.min(count, U16_MAX), 10);
  eocd.writeUInt32LE(Math.min(centralSize, U32_MAX), 12);
  eocd.writeUInt32LE(Math.min(centralOffset, U32_MAX), 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([zip64, locator, eocd]);
}

/**
 * Stream a ZIP64 archive of stored (uncompressed) entries.
 *
 * Media files are already compressed, so deflating them would burn CPU for no
 * gain and slow the download to the speed of the compressor. Storing them means
 * the archive is a byte-for-byte container of the originals, and every entry's
 * CRC-32 is re-checked as it streams: a mismatch aborts the response instead of
 * silently handing over damaged footage.
 */
export function createZipStream(entries: ZipEntry[]): Readable {
  async function* generate(): AsyncGenerator<Buffer> {
    let offset = 0;
    const central: Buffer[] = [];

    for (const entry of entries) {
      const header = localHeader(entry);
      yield header;
      central.push(centralHeader(entry, offset));
      offset += header.length;

      let running = 0;
      let written = 0;
      for await (const chunk of entry.open()) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        running = crc32(buffer, running);
        written += buffer.length;
        yield buffer;
      }

      if (written !== entry.size) {
        throw new Error(`${entry.name}: expected ${entry.size} bytes, read ${written}`);
      }
      if ((running >>> 0) !== (entry.crc32 >>> 0)) {
        throw new Error(`${entry.name}: CRC-32 mismatch, stored bytes do not match the recorded checksum`);
      }
      offset += written;
    }

    const centralSize = central.reduce((sum, buffer) => sum + buffer.length, 0);
    for (const buffer of central) yield buffer;
    yield endOfCentralDirectory(entries.length, centralSize, offset);
  }

  return Readable.from(generate());
}

/** Make archive entry names unique, e.g. two phones both sending IMG_0042.MOV. */
export function uniqueEntryName(taken: Set<string>, filename: string): string {
  const safe = filename.replace(/[/\\]+/g, "_").replace(/^\.+/, "_") || "file";
  if (!taken.has(safe)) {
    taken.add(safe);
    return safe;
  }
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const ext = dot > 0 ? safe.slice(dot) : "";
  for (let n = 2; ; n += 1) {
    const candidate = `${stem} (${n})${ext}`;
    if (!taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }
}
