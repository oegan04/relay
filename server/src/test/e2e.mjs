/**
 * End-to-end check against a running server.
 *
 * Uploads real media over HTTP the way the browser client does, then proves the
 * bytes that come back out are identical to the bytes that went in -- both from
 * the single-file endpoint and from the bulk ZIP.
 *
 *   node src/test/e2e.mjs http://127.0.0.1:8787 <admin-password> <file...>
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const [base, password, ...files] = process.argv.slice(2);
if (!base || !password || files.length === 0) {
  console.error("usage: node e2e.mjs <base-url> <admin-password> <file...>");
  process.exit(2);
}

let failures = 0;
function check(label, condition, detail = "") {
  const mark = condition ? "PASS" : "FAIL";
  if (!condition) failures += 1;
  console.log(`${mark}  ${label}${detail ? ` — ${detail}` : ""}`);
}

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");

async function api(path, init = {}, cookie = null) {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: {
      ...(init.body && typeof init.body === "string" ? { "content-type": "application/json" } : {}),
      ...(cookie ? { cookie } : {}),
      ...init.headers,
    },
  });
  return response;
}

const login = await api("/api/admin/session", { method: "POST", body: JSON.stringify({ password }) });
check("admin login", login.status === 200, `status ${login.status}`);
const cookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get("set-cookie") ?? "").split(";")[0];

const created = await api(
  "/api/admin/collections",
  { method: "POST", body: JSON.stringify({ name: "E2E run", instructions: "originals only" }) },
  cookie,
);
const { collection } = await created.json();
check("created upload link", created.status === 201 && Boolean(collection.uploadToken));
const token = collection.uploadToken;

const uploaded = [];

for (const file of files) {
  const bytes = await fsp.readFile(file);
  const name = path.basename(file);
  const digest = sha256(bytes);
  const started = Date.now();

  const begin = await api(`/api/portal/${token}/uploads`, {
    method: "POST",
    body: JSON.stringify({
      filename: name,
      size: bytes.length,
      contentType: name.endsWith(".MOV") ? "video/quicktime" : "image/png",
      capturedAt: Date.now(),
      sha256: null,
      uploaderName: "E2E",
      sourceHint: "files-app",
    }),
  });
  const beginBody = await begin.json();
  check(`${name}: session opened`, begin.status === 201, JSON.stringify(beginBody).slice(0, 120));
  const session = beginBody.upload;

  // Push chunks with the same bounded parallelism the browser client uses.
  const indices = [...Array(session.totalChunks).keys()];
  const inFlight = new Set();
  for (const index of indices) {
    const slice = bytes.subarray(index * session.chunkSize, Math.min((index + 1) * session.chunkSize, bytes.length));
    const task = api(`/api/portal/${token}/uploads/${session.id}/chunks/${index}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-chunk-sha256": sha256(slice) },
      body: slice,
    }).then((response) => {
      if (response.status !== 202) throw new Error(`chunk ${index} => ${response.status}`);
    });
    const tracked = task.finally(() => inFlight.delete(tracked));
    inFlight.add(tracked);
    if (inFlight.size >= 4) await Promise.race(inFlight);
  }
  await Promise.all(inFlight);

  const complete = await api(`/api/portal/${token}/uploads/${session.id}/complete`, {
    method: "POST",
    body: JSON.stringify({ sha256: digest }),
  });
  const result = await complete.json();
  check(`${name}: accepted`, complete.status === 201, JSON.stringify(result).slice(0, 160));
  check(`${name}: server digest matches device digest`, result.sha256 === digest);
  check(`${name}: marked verified`, result.integrity === "verified");

  const seconds = (Date.now() - started) / 1000;
  console.log(
    `      ${(bytes.length / 1_048_576).toFixed(1)} MiB in ${seconds.toFixed(2)}s ` +
      `(${(bytes.length / 1_048_576 / seconds).toFixed(1)} MiB/s over ${session.totalChunks} chunks)`,
  );

  uploaded.push({ name, bytes, digest, assetId: result.assetId });
}

// Re-uploading the same bytes should skip the transfer entirely.
const duplicate = await api(`/api/portal/${token}/uploads`, {
  method: "POST",
  body: JSON.stringify({
    filename: uploaded[0].name,
    size: uploaded[0].bytes.length,
    contentType: "video/quicktime",
    sha256: uploaded[0].digest,
    sourceHint: "files-app",
  }),
});
const duplicateBody = await duplicate.json();
check("duplicate upload skips the transfer", duplicateBody.status === "complete" && duplicateBody.deduplicated === true);

// Single-file download must be byte-identical.
for (const item of uploaded) {
  const response = await api(`/api/admin/assets/${item.assetId}/original`, {}, cookie);
  const downloaded = Buffer.from(await response.arrayBuffer());
  check(`${item.name}: download is byte-identical`, sha256(downloaded) === item.digest);
  check(`${item.name}: digest exposed in header`, response.headers.get("x-relay-sha256") === item.digest);
  check(`${item.name}: content type preserved`, Boolean(response.headers.get("content-type")));
}

// Ranged download, as a resumed transfer would do.
const first = uploaded[0];
const half = Math.floor(first.bytes.length / 2);
const head = await api(`/api/admin/assets/${first.assetId}/original`, { headers: { range: `bytes=0-${half - 1}` } }, cookie);
const tail = await api(`/api/admin/assets/${first.assetId}/original`, { headers: { range: `bytes=${half}-` } }, cookie);
const rejoined = Buffer.concat([Buffer.from(await head.arrayBuffer()), Buffer.from(await tail.arrayBuffer())]);
check("resumed (ranged) download reassembles exactly", sha256(rejoined) === first.digest);

// Bulk ZIP: valid archive, byte-identical contents, working manifest.
const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), "relay-e2e-"));
const zipPath = path.join(workDir, "bundle.zip");
const zipResponse = await api(`/api/admin/download.zip?collectionId=${collection.id}`, {}, cookie);
const zipBuffer = Buffer.from(await zipResponse.arrayBuffer());
await fsp.writeFile(zipPath, zipBuffer);
check("zip content-length was known up front", Number(zipResponse.headers.get("content-length")) === zipBuffer.length);
check(
  "zip is at least as large as its contents (stored, not compressed)",
  zipBuffer.length >= uploaded.reduce((sum, item) => sum + item.bytes.length, 0),
);

const test = await run("unzip", ["-t", zipPath]);
check("system unzip validates the archive", test.stdout.includes("No errors detected"));

await run("unzip", ["-q", zipPath, "-d", path.join(workDir, "out")]);
for (const item of uploaded) {
  const extracted = await fsp.readFile(path.join(workDir, "out", item.name));
  check(`${item.name}: extracted from zip byte-identical`, sha256(extracted) === item.digest);
}
const verified = await run("shasum", ["-a", "256", "-c", "checksums.sha256"], { cwd: path.join(workDir, "out") }).catch(
  (error) => ({ stdout: error.stdout ?? "" }),
);
check(
  "embedded manifest verifies with shasum",
  uploaded.every((item) => verified.stdout.includes(`${item.name}: OK`)),
);

// Background metadata should have landed by now. Compare it with what ffprobe
// says about the file on disk here, so the check works for any input.
await new Promise((resolve) => setTimeout(resolve, 2500));
const detail = await api(`/api/admin/assets/${uploaded[0].assetId}`, {}, cookie);
const { asset } = await detail.json();

const localProbe = await run("ffprobe", [
  "-v",
  "error",
  "-select_streams",
  "v:0",
  "-show_entries",
  "stream=codec_name,width,height",
  "-of",
  "json",
  files[0],
]).catch(() => null);
const localStream = localProbe ? JSON.parse(localProbe.stdout).streams?.[0] : undefined;

if (localStream) {
  check(
    `${uploaded[0].name}: server metadata matches the source file`,
    asset.videoCodec === localStream.codec_name &&
      asset.width === localStream.width &&
      asset.height === localStream.height,
    `server=${asset.videoCodec} ${asset.width}x${asset.height}, source=${localStream.codec_name} ${localStream.width}x${localStream.height}`,
  );
  check(`${uploaded[0].name}: codec preserved (no transcode)`, asset.videoCodec === localStream.codec_name);
  check(`${uploaded[0].name}: poster thumbnail generated`, asset.hasThumbnail === true);
} else {
  // Not decodable media: metadata is expected to fail without affecting the file.
  check("undecodable input still stored intact", asset.probeState === "failed" && asset.integrity === "verified");
}
check("original untouched by preview generation", asset.integrity === "verified");

const reverify = await api(`/api/admin/assets/${uploaded[0].assetId}/verify`, { method: "POST" }, cookie);
const reverifyBody = await reverify.json();
check("re-hash from disk still matches", reverifyBody.ok === true);

await fsp.rm(workDir, { recursive: true, force: true });
fs.writeSync(1, failures === 0 ? "\nALL CHECKS PASSED\n" : `\n${failures} CHECK(S) FAILED\n`);
process.exit(failures === 0 ? 0 : 1);
