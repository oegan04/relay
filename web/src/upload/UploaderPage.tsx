import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { portalApi, ApiError } from "../lib/api.js";
import type { PortalInfo } from "../lib/types.js";
import { formatBytes, formatEta, formatRate, shortDigest } from "../lib/format.js";
import { UploadEngine, type SourceHint, type UploadItem } from "./engine.js";
import { assessPick, detectPlatform, guidanceFor, type PickWarning } from "./guidance.js";

export function UploaderPage({ token }: { token: string }): React.ReactElement {
  const [info, setInfo] = useState<PortalInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const platform = useMemo(detectPlatform, []);
  const guidance = useMemo(() => guidanceFor(platform), [platform]);

  const engine = useMemo(() => new UploadEngine(token), [token]);
  const items = useSyncExternalStore(engine.subscribe, engine.getSnapshot);

  const [name, setName] = useState(() => localStorage.getItem("relay.uploader.name") ?? "");
  const [note, setNote] = useState("");
  const [pickWarnings, setPickWarnings] = useState<PickWarning[]>([]);
  const [dragging, setDragging] = useState(false);

  const filesInput = useRef<HTMLInputElement>(null);
  const photosInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    portalApi
      .info(token)
      .then(setInfo)
      .catch((error: unknown) =>
        setLoadError(error instanceof ApiError ? error.message : "This upload link could not be opened"),
      );
  }, [token]);

  useEffect(() => {
    engine.setUploader({ name, note });
    localStorage.setItem("relay.uploader.name", name);
  }, [engine, name, note]);

  const active = items.some((item) => item.status === "uploading" || item.status === "finalizing");

  useEffect(() => {
    if (!active) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [active]);

  function accept(fileList: FileList | null, source: SourceHint): void {
    const files = Array.from(fileList ?? []);
    if (files.length === 0) return;
    const warnings = files
      .map((file) => assessPick(file, source, platform))
      .filter((warning): warning is PickWarning => warning !== null);
    setPickWarnings(warnings);
    engine.add(files, source);
  }

  if (loadError) {
    return (
      <main className="shell narrow stack">
        <div className="card stack">
          <h1>Link unavailable</h1>
          <p className="dim">{loadError}</p>
          <p className="faint">Ask whoever sent you this link for a new one.</p>
        </div>
      </main>
    );
  }

  if (!info) {
    return (
      <main className="shell narrow">
        <div className="row">
          <span className="spinner" /> <span className="dim">Opening upload link…</span>
        </div>
      </main>
    );
  }

  const totals = summarize(items);

  return (
    <main className="shell narrow stack">
      <header className="stack" style={{ gap: 8 }}>
        <span className="badge good">Full quality · nothing re-encoded</span>
        <h1>{info.collection.name}</h1>
        {info.collection.instructions ? <p className="dim">{info.collection.instructions}</p> : null}
      </header>

      {info.collection.closed ? (
        <div className="notice warn">This link is closed, so new uploads are not being accepted.</div>
      ) : null}

      <section className="card stack">
        <h2>{guidance.title}</h2>
        <ol className="steps">
          {guidance.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
        <p className="faint">{guidance.footnote}</p>
      </section>

      <section
        className={`dropzone${dragging ? " hot" : ""}`}
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          accept(event.dataTransfer.files, "files-app");
        }}
      >
        <button
          type="button"
          className="primary big"
          disabled={info.collection.closed}
          onClick={() => filesInput.current?.click()}
        >
          Choose from Files
        </button>
        <button
          type="button"
          className="big"
          disabled={info.collection.closed}
          onClick={() => photosInput.current?.click()}
        >
          Choose from photo library
        </button>
        <p className="faint">
          {platform === "ios"
            ? "The photo library route is quicker, but iOS may re-encode video and convert HEIC photos. Anything it touches gets flagged so it can be re-sent."
            : "Up to " + formatBytes(info.limits.maxFileSize) + " per file. Large files resume automatically if the connection drops."}
        </p>

        {/* No accept filter: iOS then offers Browse, which returns the untouched original. */}
        <input
          ref={filesInput}
          type="file"
          multiple
          hidden
          onChange={(event) => {
            accept(event.target.files, "files-app");
            event.target.value = "";
          }}
        />
        <input
          ref={photosInput}
          type="file"
          multiple
          accept="image/*,video/*"
          hidden
          onChange={(event) => {
            accept(event.target.files, "photo-library");
            event.target.value = "";
          }}
        />
      </section>

      {pickWarnings.length > 0 ? (
        <div className="notice warn stack">
          <strong>Quality warning</strong>
          {pickWarnings.map((warning) => (
            <p key={warning.filename}>
              <code>{warning.filename}</code> — {warning.message}
            </p>
          ))}
        </div>
      ) : null}

      <section className="card stack">
        <label className="field">
          Your name (optional)
          <input type="text" value={name} placeholder="So the recipient knows who sent these" onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="field">
          Note (optional)
          <textarea value={note} placeholder="Anything the recipient should know" onChange={(event) => setNote(event.target.value)} />
        </label>
      </section>

      {items.length > 0 ? (
        <section className="stack">
          <div className="spread">
            <h2>
              {totals.done} of {items.length} sent
            </h2>
            {totals.done > 0 && !active ? (
              <button type="button" className="ghost" onClick={() => engine.clearFinished()}>
                Clear finished
              </button>
            ) : null}
          </div>

          {active ? (
            <div className="stack" style={{ gap: 6 }}>
              <div className="progress">
                <span style={{ width: `${totals.percent}%` }} />
              </div>
              <p className="faint">
                {formatBytes(totals.sentBytes)} of {formatBytes(totals.totalBytes)} · {formatRate(totals.rate)}
                {totals.eta ? ` · ${totals.eta}` : ""}
              </p>
            </div>
          ) : null}

          <div className="queue">
            {items.map((item) => (
              <QueueRow key={item.id} item={item} engine={engine} />
            ))}
          </div>
        </section>
      ) : null}

      <footer className="faint">
        Each file is hashed on this device and re-hashed on arrival. If a single byte differs, it is rejected rather than
        stored.
      </footer>
    </main>
  );
}

function QueueRow({ item, engine }: { item: UploadItem; engine: UploadEngine }): React.ReactElement {
  const percent = item.size === 0 ? 100 : Math.min(100, Math.round((item.sentBytes / item.size) * 100));

  return (
    <article className="queue-item">
      <div className="spread">
        <span className="name">{item.name}</span>
        <StatusBadge item={item} />
      </div>

      <div className={`progress${item.status === "done" ? " done" : item.status === "error" ? " bad" : ""}`}>
        <span style={{ width: `${item.status === "done" ? 100 : percent}%` }} />
      </div>

      <div className="spread">
        <span className="faint">
          {item.status === "done"
            ? `${formatBytes(item.size)} · ${item.deduplicated ? "already on the server" : "delivered"} · ${shortDigest(item.sha256)}`
            : `${formatBytes(item.sentBytes)} / ${formatBytes(item.size)}${
                item.bytesPerSecond > 0 ? ` · ${formatRate(item.bytesPerSecond)}` : ""
              }`}
        </span>
        <span className="row" style={{ gap: 4 }}>
          {item.status === "error" || item.status === "canceled" ? (
            <button type="button" className="ghost" onClick={() => engine.retry(item.id)}>
              Retry
            </button>
          ) : null}
          {item.status === "uploading" || item.status === "queued" ? (
            <button type="button" className="ghost" onClick={() => engine.cancel(item.id)}>
              Cancel
            </button>
          ) : (
            <button type="button" className="ghost" onClick={() => engine.remove(item.id)}>
              Remove
            </button>
          )}
        </span>
      </div>

      {item.error ? <p className="notice bad">{item.error}</p> : null}
      {item.warning ? <p className="notice warn">{item.warning}</p> : null}
    </article>
  );
}

function StatusBadge({ item }: { item: UploadItem }): React.ReactElement {
  if (item.status === "done") {
    return <span className="badge good">{item.deduplicated ? "Already there" : "Verified"}</span>;
  }
  if (item.status === "error") return <span className="badge bad">Failed</span>;
  if (item.status === "canceled") return <span className="badge">Canceled</span>;
  if (item.status === "finalizing") return <span className="badge">Verifying…</span>;
  if (item.status === "uploading") return <span className="badge">Sending…</span>;
  return <span className="badge">Queued</span>;
}

function summarize(items: UploadItem[]): {
  done: number;
  sentBytes: number;
  totalBytes: number;
  percent: number;
  rate: number;
  eta: string;
} {
  const relevant = items.filter((item) => item.status !== "canceled");
  const totalBytes = relevant.reduce((sum, item) => sum + item.size, 0);
  const sentBytes = relevant.reduce((sum, item) => sum + (item.status === "done" ? item.size : item.sentBytes), 0);
  const rate = relevant.reduce((sum, item) => sum + item.bytesPerSecond, 0);
  const remaining = Math.max(0, totalBytes - sentBytes);
  return {
    done: items.filter((item) => item.status === "done").length,
    sentBytes,
    totalBytes,
    percent: totalBytes === 0 ? 0 : Math.min(100, Math.round((sentBytes / totalBytes) * 100)),
    rate,
    eta: rate > 0 ? formatEta(remaining / rate) : "",
  };
}
