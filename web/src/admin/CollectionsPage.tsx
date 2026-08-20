import { useCallback, useEffect, useState } from "react";
import { adminApi, ApiError } from "../lib/api.js";
import type { CollectionDto, Stats } from "../lib/types.js";
import { formatBytes, formatDate } from "../lib/format.js";
import { navigate } from "../lib/router.js";
import { useRevalidateOnFocus } from "../lib/useRevalidate.js";

export function CollectionsPage(): React.ReactElement {
  const [collections, setCollections] = useState<CollectionDto[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [name, setName] = useState("");
  const [instructions, setInstructions] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    void adminApi.collections().then((result) => setCollections(result.collections));
    void adminApi.stats().then(setStats);
  }, []);

  useEffect(load, [load]);
  useRevalidateOnFocus(load);

  async function create(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await adminApi.createCollection(name, instructions);
      setName("");
      setInstructions("");
      load();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not create the link");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell stack">
      {stats ? (
        <div className="statgrid">
          <div className="stat">
            <b>{stats.files.toLocaleString()}</b>
            <span>Originals held</span>
          </div>
          <div className="stat">
            <b>{formatBytes(stats.bytes)}</b>
            <span>Total size</span>
          </div>
          <div className="stat">
            <b>{formatBytes(stats.storedBytes)}</b>
            <span>On disk{stats.dedupedBytes > 0 ? ` · ${formatBytes(stats.dedupedBytes)} saved` : ""}</span>
          </div>
          <div className="stat">
            <b style={{ color: stats.flagged > 0 ? "var(--warn)" : undefined }}>{stats.flagged}</b>
            <span>Quality warnings</span>
          </div>
          <div className="stat">
            <b style={{ color: stats.unverified > 0 ? "var(--warn)" : undefined }}>{stats.unverified}</b>
            <span>Unverified</span>
          </div>
        </div>
      ) : null}

      <form className="card stack" onSubmit={create}>
        <h2>New upload link</h2>
        <p className="dim">
          Share the link with anyone who needs to send you footage. No account, no app, and nothing gets compressed on
          the way in.
        </p>
        <label className="field">
          Name
          <input type="text" value={name} placeholder="Ceremony — June 14" onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="field">
          Instructions shown to uploaders (optional)
          <textarea
            value={instructions}
            placeholder="Send the clips from the ceremony only, straight from your camera roll."
            onChange={(event) => setInstructions(event.target.value)}
          />
        </label>
        {error ? <p className="notice bad">{error}</p> : null}
        <div>
          <button type="submit" className="primary" disabled={busy || name.trim().length === 0}>
            Create link
          </button>
        </div>
      </form>

      {collections.length === 0 ? (
        <p className="empty">No upload links yet. Create one above to start collecting originals.</p>
      ) : (
        <div className="stack">
          {collections.map((collection) => (
            <CollectionCard key={collection.id} collection={collection} onChanged={load} />
          ))}
        </div>
      )}
    </main>
  );
}

function CollectionCard({
  collection,
  onChanged,
}: {
  collection: CollectionDto;
  onChanged: () => void;
}): React.ReactElement {
  const [copied, setCopied] = useState(false);
  const url = `${window.location.origin}${collection.uploadPath}`;

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      window.prompt("Copy this upload link", url);
    }
  }

  return (
    <section className="card stack">
      <div className="spread">
        <div>
          <h2>{collection.name}</h2>
          <p className="faint">
            Created {formatDate(collection.createdAt)}
            {collection.lastUploadAt ? ` · last upload ${formatDate(collection.lastUploadAt)}` : ""}
          </p>
        </div>
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          {collection.closed ? <span className="badge warn">Closed</span> : <span className="badge good">Open</span>}
          <span className="badge">
            {collection.assetCount ?? 0} files · {formatBytes(collection.totalBytes ?? 0)}
          </span>
        </div>
      </div>

      <div className="row wrap">
        <input type="text" readOnly value={url} onFocus={(event) => event.currentTarget.select()} />
        <button type="button" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy link"}
        </button>
      </div>

      <div className="row wrap">
        <button type="button" onClick={() => navigate(`/admin/library?collection=${collection.id}`)}>
          Open {collection.assetCount ?? 0} files
        </button>
        <button
          type="button"
          onClick={() => void adminApi.updateCollection(collection.id, { closed: !collection.closed }).then(onChanged)}
        >
          {collection.closed ? "Reopen" : "Close"}
        </button>
        <button
          type="button"
          onClick={() => {
            if (!window.confirm("Rotate the link? The current one stops working immediately.")) return;
            void adminApi.rotateToken(collection.id).then(onChanged);
          }}
        >
          Rotate link
        </button>
        <button
          type="button"
          className="danger"
          onClick={() => {
            if (
              !window.confirm(
                `Delete “${collection.name}” and its ${collection.assetCount ?? 0} originals? This cannot be undone.`,
              )
            ) {
              return;
            }
            void adminApi.deleteCollection(collection.id).then(onChanged);
          }}
        >
          Delete
        </button>
      </div>
    </section>
  );
}
