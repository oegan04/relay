import { createSHA256, sha256 } from "hash-wasm";
import { ApiError } from "../lib/api.js";
import type { UploadSession } from "../lib/types.js";

export type SourceHint = "photo-library" | "files-app" | "unknown";

export type ItemStatus = "queued" | "uploading" | "finalizing" | "done" | "error" | "canceled";

export interface UploadItem {
  id: string;
  file: File;
  name: string;
  size: number;
  status: ItemStatus;
  /** Bytes confirmed stored by the server. */
  sentBytes: number;
  /** Bytes read and folded into the running SHA-256. */
  readBytes: number;
  sourceHint: SourceHint;
  sha256: string | null;
  assetId: string | null;
  deduplicated: boolean;
  /** Non-fatal quality warning, e.g. the picker handed us a re-encoded copy. */
  warning: string | null;
  error: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  bytesPerSecond: number;
}

interface StoredSession {
  uploadId: string;
  sha256?: string;
}

const CHUNK_ATTEMPTS = 6;
const PARALLEL_CHUNKS = 4;
const CLIENT_ID_KEY = "relay.clientId";

/**
 * Stable per-browser id. It scopes resume to this device, so two people sending
 * identically named clips of the same length never land in the same session.
 */
function clientId(): string {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY);
    if (existing) return existing;
    const generated = crypto.randomUUID();
    localStorage.setItem(CLIENT_ID_KEY, generated);
    return generated;
  } catch {
    return "";
  }
}

function fingerprint(file: File): string {
  return `${file.name}|${file.size}|${file.lastModified}`;
}

function sessionKey(token: string, file: File): string {
  return `relay.session.${token}.${fingerprint(file)}`;
}

function readStoredSession(token: string, file: File): StoredSession | null {
  try {
    const raw = localStorage.getItem(sessionKey(token, file));
    return raw ? (JSON.parse(raw) as StoredSession) : null;
  } catch {
    return null;
  }
}

function writeStoredSession(token: string, file: File, value: StoredSession): void {
  try {
    localStorage.setItem(sessionKey(token, file), JSON.stringify(value));
  } catch {
    // Private browsing or a full quota: resume is a bonus, not a requirement.
  }
}

function clearStoredSession(token: string, file: File): void {
  try {
    localStorage.removeItem(sessionKey(token, file));
  } catch {
    // ignore
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolve once the browser reports a connection again. */
async function waitForNetwork(signal: AbortSignal): Promise<void> {
  if (navigator.onLine) return;
  await new Promise<void>((resolve) => {
    const done = () => {
      window.removeEventListener("online", done);
      signal.removeEventListener("abort", done);
      resolve();
    };
    window.addEventListener("online", done);
    signal.addEventListener("abort", done);
  });
}

/**
 * Browser-side uploader.
 *
 * The file is read once, in order: each slice is folded into a running SHA-256
 * and handed to a small pool of parallel PUTs. That gives one disk pass, a
 * checksum the server can hold us to, and enough concurrency to fill a mobile
 * uplink. Nothing is resized, re-encoded or re-containerised on the way out --
 * the exact bytes the picker handed us are the bytes that get sent.
 */
export class UploadEngine {
  private items: UploadItem[] = [];
  private listeners = new Set<() => void>();
  private controllers = new Map<string, AbortController>();
  private running = false;
  private counter = 0;

  constructor(
    private readonly token: string,
    private readonly uploader: { name: string; note: string } = { name: "", note: "" },
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): UploadItem[] => this.items;

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  private patch(id: string, patch: Partial<UploadItem>): void {
    const index = this.items.findIndex((item) => item.id === id);
    if (index === -1) return;
    const next = [...this.items];
    next[index] = { ...next[index]!, ...patch };
    this.items = next;
    this.emit();
  }

  setUploader(details: { name: string; note: string }): void {
    this.uploader.name = details.name;
    this.uploader.note = details.note;
  }

  add(files: File[], sourceHint: SourceHint): void {
    const existing = new Set(this.items.map((item) => fingerprint(item.file)));
    const added: UploadItem[] = [];
    for (const file of files) {
      if (existing.has(fingerprint(file))) continue;
      existing.add(fingerprint(file));
      this.counter += 1;
      // An empty file usually means the picker handed over a placeholder that
      // has not finished downloading, so say so instead of sending nothing.
      if (file.size === 0) {
        added.push({
          ...blankItem(`item-${this.counter}`, file, sourceHint),
          status: "error",
          error:
            "This file is empty. It may still be downloading from iCloud or Google Photos — open it on this device first, then add it again.",
        });
        continue;
      }
      added.push(blankItem(`item-${this.counter}`, file, sourceHint));
    }
    if (added.length === 0) return;
    this.items = [...this.items, ...added];
    this.emit();
    void this.run();
  }

  retry(id: string): void {
    const item = this.items.find((entry) => entry.id === id);
    if (!item || (item.status !== "error" && item.status !== "canceled")) return;
    // Retrying an empty file cannot help; it has to be picked again.
    if (item.file.size === 0) return;
    this.patch(id, { status: "queued", error: null, sentBytes: 0, readBytes: 0, startedAt: null });
    void this.run();
  }

  cancel(id: string): void {
    this.controllers.get(id)?.abort();
    const item = this.items.find((entry) => entry.id === id);
    if (item && (item.status === "queued" || item.status === "uploading" || item.status === "finalizing")) {
      this.patch(id, { status: "canceled" });
    }
  }

  remove(id: string): void {
    this.controllers.get(id)?.abort();
    this.items = this.items.filter((item) => item.id !== id);
    this.emit();
  }

  clearFinished(): void {
    this.items = this.items.filter((item) => item.status !== "done");
    this.emit();
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        const next = this.items.find((item) => item.status === "queued");
        if (!next) break;
        await this.process(next.id);
      }
    } finally {
      this.running = false;
    }
  }

  private async process(id: string): Promise<void> {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) return;

    const controller = new AbortController();
    this.controllers.set(id, controller);
    this.patch(id, { status: "uploading", startedAt: Date.now(), error: null, sentBytes: 0, readBytes: 0 });

    try {
      const cached = readStoredSession(this.token, item.file);
      const begun = await this.begin(item, cached?.sha256 ?? null, controller.signal);

      if (begun.kind === "deduplicated") {
        clearStoredSession(this.token, item.file);
        this.patch(id, {
          status: "done",
          deduplicated: true,
          sentBytes: item.size,
          readBytes: item.size,
          sha256: begun.sha256,
          assetId: begun.assetId,
          finishedAt: Date.now(),
        });
        return;
      }

      const session = begun.session;
      writeStoredSession(this.token, item.file, { uploadId: session.id, ...(cached?.sha256 ? { sha256: cached.sha256 } : {}) });

      const digest = await this.transfer(item, session, controller.signal);
      writeStoredSession(this.token, item.file, { uploadId: session.id, sha256: digest });

      this.patch(id, { status: "finalizing", sha256: digest });
      const result = await this.complete(session.id, digest, controller.signal);

      clearStoredSession(this.token, item.file);
      this.patch(id, {
        status: "done",
        assetId: result.assetId,
        sha256: result.sha256,
        sentBytes: item.size,
        finishedAt: Date.now(),
        warning: result.recompressed ? result.recompressedNote : null,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        this.patch(id, { status: "canceled" });
        return;
      }
      this.patch(id, { status: "error", error: describeError(error) });
    } finally {
      this.controllers.delete(id);
    }
  }

  private async begin(
    item: UploadItem,
    knownSha256: string | null,
    signal: AbortSignal,
  ): Promise<{ kind: "session"; session: UploadSession } | { kind: "deduplicated"; assetId: string; sha256: string }> {
    const response = await fetch(`/api/portal/${encodeURIComponent(this.token)}/uploads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      signal,
      body: JSON.stringify({
        filename: item.file.name,
        size: item.file.size,
        contentType: item.file.type,
        capturedAt: item.file.lastModified || null,
        sha256: knownSha256,
        uploaderName: this.uploader.name,
        uploaderNote: this.uploader.note,
        sourceHint: item.sourceHint,
        clientId: clientId(),
      }),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new ApiError(response.status, String(body.error ?? "begin_failed"), String(body.message ?? "Upload could not start"), body);
    }
    if (body.status === "complete") {
      return { kind: "deduplicated", assetId: String(body.assetId), sha256: String(body.sha256) };
    }
    return { kind: "session", session: body.upload as UploadSession };
  }

  /**
   * Read the file once in order, hashing every slice, while a bounded pool of
   * PUTs pushes the slices the server still needs.
   */
  private async transfer(item: UploadItem, session: UploadSession, signal: AbortSignal): Promise<string> {
    const hasher = await createSHA256();
    hasher.init();

    const alreadyStored = new Set(session.receivedChunks);
    let sent = session.receivedChunks.reduce(
      (total, index) => total + chunkLength(index, session, item.size),
      0,
    );
    this.patch(item.id, { sentBytes: sent });

    const inFlight = new Set<Promise<void>>();
    const rateWindow: Array<{ at: number; bytes: number }> = [];

    const trackRate = (bytes: number) => {
      const now = Date.now();
      rateWindow.push({ at: now, bytes });
      while (rateWindow.length > 0 && now - rateWindow[0]!.at > 8000) rateWindow.shift();
      const span = (now - (rateWindow[0]?.at ?? now)) / 1000;
      const total = rateWindow.reduce((sum, entry) => sum + entry.bytes, 0);
      this.patch(item.id, { bytesPerSecond: span > 0.5 ? total / span : 0 });
    };

    for (let index = 0; index < session.totalChunks; index += 1) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");

      const start = index * session.chunkSize;
      const end = Math.min(start + session.chunkSize, item.size);
      const slice = new Uint8Array(await item.file.slice(start, end).arrayBuffer());

      hasher.update(slice);
      this.patch(item.id, { readBytes: end });

      if (alreadyStored.has(index)) continue;

      const task = (async () => {
        await this.putChunk(session.id, index, slice, signal);
        sent += slice.byteLength;
        trackRate(slice.byteLength);
        this.patch(item.id, { sentBytes: sent });
      })();

      const tracked = task.finally(() => inFlight.delete(tracked));
      inFlight.add(tracked);
      if (inFlight.size >= PARALLEL_CHUNKS) await Promise.race(inFlight);
    }

    await Promise.all(inFlight);
    return hasher.digest("hex");
  }

  private async putChunk(
    uploadId: string,
    index: number,
    slice: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
  ): Promise<void> {
    const digest = await sha256(slice);
    let lastError: unknown = null;

    for (let attempt = 0; attempt < CHUNK_ATTEMPTS; attempt += 1) {
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      if (attempt > 0) {
        await waitForNetwork(signal);
        await sleep(Math.min(1000 * 2 ** (attempt - 1), 15_000));
      }
      try {
        const response = await fetch(
          `/api/portal/${encodeURIComponent(this.token)}/uploads/${uploadId}/chunks/${index}`,
          {
            method: "PUT",
            headers: { "content-type": "application/octet-stream", "x-chunk-sha256": digest },
            body: slice,
            signal,
          },
        );
        if (response.ok) return;
        const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        const error = new ApiError(
          response.status,
          String(body.error ?? "chunk_failed"),
          String(body.message ?? `Chunk ${index} failed`),
          body,
        );
        // 4xx other than a transport corruption is not going to fix itself.
        if (response.status < 500 && error.code !== "chunk_checksum_mismatch") throw error;
        lastError = error;
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof ApiError && error.status < 500 && error.code !== "chunk_checksum_mismatch") throw error;
        lastError = error;
      }
    }
    throw lastError ?? new Error(`Chunk ${index} could not be sent`);
  }

  private async complete(
    uploadId: string,
    digest: string,
    signal: AbortSignal,
  ): Promise<{ assetId: string; sha256: string; recompressed: boolean; recompressedNote: string }> {
    const response = await fetch(
      `/api/portal/${encodeURIComponent(this.token)}/uploads/${uploadId}/complete`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha256: digest }),
        signal,
      },
    );
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok) {
      throw new ApiError(response.status, String(body.error ?? "complete_failed"), String(body.message ?? "Upload could not be finalized"), body);
    }
    return {
      assetId: String(body.assetId),
      sha256: String(body.sha256),
      recompressed: body.recompressed === true,
      recompressedNote: String(body.recompressedNote ?? ""),
    };
  }
}

function blankItem(id: string, file: File, sourceHint: SourceHint): UploadItem {
  return {
    id,
    file,
    name: file.name,
    size: file.size,
    status: "queued",
    sentBytes: 0,
    readBytes: 0,
    sourceHint,
    sha256: null,
    assetId: null,
    deduplicated: false,
    warning: null,
    error: null,
    startedAt: null,
    finishedAt: null,
    bytesPerSecond: 0,
  };
}

function chunkLength(index: number, session: UploadSession, size: number): number {
  const start = index * session.chunkSize;
  return Math.max(0, Math.min(session.chunkSize, size - start));
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "checksum_mismatch") {
      return "The file changed while it was being sent, so it was not accepted. Try again.";
    }
    if (error.code === "too_large") return "This file is larger than the portal allows.";
    if (error.code === "empty_file") {
      return "This file is empty. It may still be downloading from iCloud or Google Photos — open it on this device first, then add it again.";
    }
    if (error.code === "collection_closed") return "This upload link has been closed.";
    return error.message;
  }
  if (error instanceof TypeError) return "Lost the connection. It will retry when you are back online.";
  return error instanceof Error ? error.message : "Something went wrong";
}
