# relay

Collect photos and video from anyone's camera roll at **full original quality**, and download them
losslessly from an admin portal.

Send someone a link. They pick files from their phone. What lands on your disk is the same bytes that
were on theirs — verified by checksum, not by hope.

```
phone ──► /u/<token> ──► chunked, resumable, hashed ──► content-addressed store ──► /admin ──► original bytes
```

## Why files usually lose quality, and what relay does instead

| Where quality is normally lost | What relay does |
| --- | --- |
| Messaging apps re-encode video to a fraction of its bitrate | Nothing is transcoded, resized, or re-containerised at any point |
| The iOS photo picker re-encodes HEVC video and converts HEIC to JPEG | Steers uploaders to the Files app, and flags anything that looks like a converted copy |
| A dropped mobile connection restarts a multi-gigabyte upload | Chunked, resumable transfers pick up from the chunks already stored |
| "It downloaded fine" is assumed rather than checked | SHA-256 is computed on the device and re-computed from stored bytes before a file is accepted |
| ZIP downloads re-compress already-compressed media, slowly | Bulk downloads are stored (uncompressed) ZIP64 with a checksum manifest inside |

## Quick start

Requires Node 20.11+ and, optionally, `ffmpeg`/`ffprobe` for preview posters and technical metadata.

```bash
npm install
npm run build
RELAY_ADMIN_PASSWORD=choose-something-strong npm start
```

Open <http://localhost:8787/admin>, sign in, create an upload link, and share it. Without
`RELAY_ADMIN_PASSWORD`, the server generates a password and prints it once on first start.

For development, with the API and the client on separate ports:

```bash
npm run dev          # server on :8787, client on :5173 with /api proxied
```

## How the upload path works

1. **Pick.** The uploader offers the Files-app route first. On iOS, choosing video through the photo
   library lets the system re-encode it before JavaScript ever sees the file; the Files app hands over
   the original bytes untouched. The reasoning is spelled out on the page rather than hidden.
2. **Read once.** The file is read in order, and each slice is folded into a running SHA-256 while a
   pool of four parallel `PUT`s pushes the slices the server still needs. One disk pass on the phone,
   enough concurrency to fill the uplink.
3. **Land at an offset.** Each chunk streams straight to its byte offset in a sparse staging file, so
   parallel chunks need no reassembly pass and nothing larger than a socket buffer is buffered. Chunks
   may arrive in any order, and a chunk whose digest does not match is refused and simply overwritten
   on retry.
4. **Verify before publishing.** On finalize the server re-reads every staged byte and compares the
   digest with the one the device computed. A mismatch resets the session instead of publishing
   damaged footage.
5. **Store by content.** Accepted files are named by their own SHA-256, so the same clip sent by two
   guests is stored once — and if a device already knows the digest, the transfer is skipped entirely.
6. **Inspect, never modify.** `ffprobe` reads codec, resolution, duration and bitrate; `ffmpeg` writes
   a small JPEG poster to a separate file. Both open the original read-only, in the background, off
   the upload path.

Interrupted uploads resume in two ways: the browser remembers the session, and the server matches a
returning file by fingerprint and replies with the chunks it already holds.

## How the download path works

- **Single original** — exact bytes, original filename and content type, `Range` support so an
  interrupted multi-gigabyte download resumes, and the SHA-256 as both `ETag` and `X-Relay-Sha256`
  header so a recipient can verify what they got.
- **Bulk ZIP** — a stored (uncompressed) ZIP64 stream. Media is already compressed, so deflating it
  would only burn CPU and cap the transfer at the compressor's speed. Because entry sizes and CRCs are
  known in advance, the archive's exact `Content-Length` is sent up front and the browser shows real
  progress. Every entry's CRC-32 is re-checked as it streams; a mismatch aborts the response rather
  than handing over a plausible-looking archive of damaged footage.
- **Checksum manifest** — every archive contains `checksums.sha256`, and it is downloadable on its
  own. It is the real thing, so a recipient can prove the transfer was lossless offline:

  ```bash
  unzip "Ceremony 2026-08-20.zip" -d ceremony
  cd ceremony && shasum -a 256 -c checksums.sha256
  ```

- **On-demand re-verification** — the portal can re-read any stored original and confirm it still
  hashes to its own address, which catches bit rot on the storage underneath.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `RELAY_HOST` | `0.0.0.0` | Listen address |
| `RELAY_PORT` | `8787` | Listen port |
| `RELAY_DATA_DIR` | `./data` | SQLite database, staged chunks, stored originals, posters |
| `RELAY_ADMIN_PASSWORD` | generated | Admin password; hashed with scrypt, never stored in the clear |
| `RELAY_SESSION_SECRET` | random per boot | Signs the admin session cookie. Set it, or sessions drop on restart |
| `RELAY_CHUNK_SIZE` | `8388608` (8 MiB) | Bytes per chunk |
| `RELAY_MAX_FILE_SIZE` | `68719476736` (64 GiB) | Per-file ceiling |
| `RELAY_THUMBNAILS` | `true` | Generate preview posters with ffmpeg |
| `RELAY_PROBE_MEDIA` | `true` | Read technical metadata with ffprobe |
| `RELAY_TRUST_PROXY` | `false` | Trust `X-Forwarded-*`. Enable only behind a proxy you control |
| `RELAY_WEB_DIR` | `../web/dist` | Built client to serve |

## Deployment notes

- **Serve over HTTPS.** Share links and the admin session cookie are bearer credentials. The cookie is
  marked `Secure` automatically when the request arrives over HTTPS.
- **Raise your proxy's limits.** nginx defaults reject an 8 MiB chunk body; set
  `client_max_body_size` above `RELAY_CHUNK_SIZE` and raise the read/send timeouts. Buffering should be
  off (`proxy_request_buffering off`) so chunks stream to disk instead of through a temp file.
- **Give `RELAY_DATA_DIR` room.** A staged upload occupies its full size before it is committed, so
  plan for stored originals plus the largest concurrent uploads. Abandoned sessions are pruned after
  seven days, on start and on demand.
- **Back up the data directory as a unit.** `relay.sqlite` and `objects/` are meaningless apart: the
  database holds the metadata, the object store holds the bytes.

## Layout

```
server/src
  app.ts            Fastify wiring, error shape, static client, SPA fallback
  service.ts        Upload sessions, verification, dedupe, trash, metadata worker
  storage.ts        Sparse staging writes, content-addressed commit, verification
  checksums.ts      One-pass SHA-256 + CRC-32 over a file
  zip.ts            Streaming stored-only ZIP64 writer with exact size prediction
  download.ts       Range, ETag, and sandboxed inline previews
  routes-portal.ts  Public uploader API
  routes-admin.ts   Session, links, library, downloads, manifest, activity
web/src
  upload/engine.ts  Single-pass hashing with parallel chunk transfer and resume
  upload/guidance.ts Platform-specific advice, picker-conversion detection
  admin/            Links, library grid, asset detail, activity
```

## Tests

```bash
npm test                    # 35 server tests
```

They cover the guarantees that matter rather than the plumbing: out-of-order and interrupted chunks,
a corrupted chunk, a whole-file digest that disagrees with the device, dedupe, byte-exact downloads,
range requests, ZIP validity checked with the system `unzip`, a manifest checked with `shasum`,
detection of bit rot, and reference-counted deletion.

There is also an end-to-end script that runs against a live server with real media, asserting that
what comes out is byte-identical to what went in:

```bash
ffmpeg -f lavfi -i testsrc2=size=1920x1080:rate=30:duration=6 -c:v libx265 -tag:v hvc1 sample.MOV
node server/src/test/e2e.mjs http://127.0.0.1:8787 "$RELAY_ADMIN_PASSWORD" sample.MOV
```

## Limitations worth knowing

- Storage is the local filesystem. `server/src/storage.ts` is the only file that touches bytes, so an
  S3 or B2 driver is a contained change, but it is not written yet.
- One admin password, no multi-user roles or per-collection permissions.
- Detecting a picker-converted file is a heuristic: a generic name plus a converted container or
  codec. It is surfaced as a warning to re-send, never as a reason to reject a file.
- Browsers cannot decode HEIC or camera RAW, so those previews rely on the generated poster. The
  original is unaffected either way.
