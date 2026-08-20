import { useCallback, useEffect, useMemo, useState } from "react";
import { adminApi, manifestUrl, thumbnailUrl, zipUrl } from "../lib/api.js";
import type { AssetDto, CollectionDto } from "../lib/types.js";
import { formatBytes, formatDuration } from "../lib/format.js";
import { useRevalidateOnFocus } from "../lib/useRevalidate.js";
import { AssetDrawer } from "./AssetDrawer.js";

type View = "all" | "flagged" | "starred" | "trash";

export function LibraryPage(): React.ReactElement {
  const initialCollection = useMemo(() => new URLSearchParams(window.location.search).get("collection") ?? "", []);

  const [collections, setCollections] = useState<CollectionDto[]>([]);
  const [collectionId, setCollectionId] = useState(initialCollection);
  const [kind, setKind] = useState("");
  const [view, setView] = useState<View>("all");
  const [search, setSearch] = useState("");
  const [assets, setAssets] = useState<AssetDto[]>([]);
  const [totals, setTotals] = useState({ total: 0, totalBytes: 0 });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void adminApi.collections().then((result) => setCollections(result.collections));
  }, []);

  const query = useMemo(
    () => ({
      collectionId: collectionId || undefined,
      kind: kind || undefined,
      flagged: view === "flagged" || undefined,
      starred: view === "starred" || undefined,
      trash: view === "trash" || undefined,
      search: search.trim() || undefined,
    }),
    [collectionId, kind, view, search],
  );

  const load = useCallback(() => {
    setLoading(true);
    void adminApi
      .assets({ ...query, limit: 500 })
      .then((result) => {
        setAssets(result.assets);
        setTotals({ total: result.total, totalBytes: result.totalBytes });
        setSelected((previous) => new Set([...previous].filter((id) => result.assets.some((asset) => asset.id === id))));
      })
      .finally(() => setLoading(false));
  }, [query]);

  useEffect(load, [load]);
  useRevalidateOnFocus(load);

  const selectedAssets = assets.filter((asset) => selected.has(asset.id));
  const selectedBytes = selectedAssets.reduce((sum, asset) => sum + asset.size, 0);
  const downloadQuery = selected.size > 0 ? { ids: [...selected].join(",") } : { ...query, limit: undefined };

  function toggle(id: string): void {
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <main className="shell stack">
      <div className="filters">
        <select value={collectionId} onChange={(event) => setCollectionId(event.target.value)}>
          <option value="">All upload links</option>
          {collections.map((collection) => (
            <option key={collection.id} value={collection.id}>
              {collection.name}
            </option>
          ))}
        </select>
        <select value={kind} onChange={(event) => setKind(event.target.value)}>
          <option value="">Video and photos</option>
          <option value="video">Video only</option>
          <option value="image">Photos only</option>
          <option value="other">Other files</option>
        </select>
        <select value={view} onChange={(event) => setView(event.target.value as View)}>
          <option value="all">Everything</option>
          <option value="flagged">Quality warnings</option>
          <option value="starred">Starred</option>
          <option value="trash">Trash</option>
        </select>
        <input
          type="search"
          value={search}
          placeholder="Filename, sender or note"
          onChange={(event) => setSearch(event.target.value)}
        />
        <button type="button" className="ghost" onClick={load}>
          Refresh
        </button>
      </div>

      <div className="spread">
        <p className="dim">
          {totals.total.toLocaleString()} {totals.total === 1 ? "file" : "files"} · {formatBytes(totals.totalBytes)}
          {loading ? " · loading…" : ""}
        </p>
        <div className="row">
          <button
            type="button"
            className="ghost"
            onClick={() => setSelected(new Set(assets.map((asset) => asset.id)))}
            disabled={assets.length === 0}
          >
            Select all
          </button>
          <button type="button" className="ghost" onClick={() => setSelected(new Set())} disabled={selected.size === 0}>
            Clear
          </button>
        </div>
      </div>

      {assets.length === 0 && !loading ? (
        <p className="empty">
          {view === "trash" ? "Trash is empty." : "Nothing here yet. Share an upload link to start collecting originals."}
        </p>
      ) : (
        <div className="grid">
          {assets.map((asset) => (
            <Tile
              key={asset.id}
              asset={asset}
              selected={selected.has(asset.id)}
              onToggle={() => toggle(asset.id)}
              onOpen={() => setOpenId(asset.id)}
            />
          ))}
        </div>
      )}

      {assets.length > 0 ? (
        <div className="selectionbar">
          <strong>
            {selected.size > 0
              ? `${selected.size} selected · ${formatBytes(selectedBytes)}`
              : `Whole view · ${totals.total} files · ${formatBytes(totals.totalBytes)}`}
          </strong>
          <a className="btn primary" href={zipUrl(downloadQuery)} download>
            Download originals (.zip)
          </a>
          <a className="btn" href={manifestUrl(downloadQuery)} download>
            Checksum manifest
          </a>
          <span className="faint">
            Stored uncompressed — originals come out byte for byte.
            {selected.size === 0 && totals.total > 2000
              ? " Only the first 2000 files are included; narrow the filters or select files to download the rest."
              : ""}
          </span>
        </div>
      ) : null}

      {openId ? (
        <AssetDrawer
          assetId={openId}
          onClose={() => setOpenId(null)}
          onChanged={() => {
            load();
          }}
        />
      ) : null}
    </main>
  );
}

function Tile({
  asset,
  selected,
  onToggle,
  onOpen,
}: {
  asset: AssetDto;
  selected: boolean;
  onToggle: () => void;
  onOpen: () => void;
}): React.ReactElement {
  const extension = asset.filename.includes(".") ? asset.filename.split(".").pop()!.toUpperCase() : asset.kind;

  return (
    <div className="tile" aria-pressed={selected}>
      <button
        type="button"
        className="thumb"
        style={{ border: 0, background: "none", padding: 0 }}
        onClick={onToggle}
        onDoubleClick={onOpen}
        title={selected ? "Deselect" : "Select"}
      >
        {asset.hasThumbnail ? (
          <img src={thumbnailUrl(asset.id)} alt="" loading="lazy" />
        ) : (
          <span className="placeholder">
            {extension}
            <br />
            no preview
          </span>
        )}
      </button>

      <div className="corner">
        {selected ? <span className="chip" style={{ color: "var(--accent)" }}>Selected</span> : null}
        {asset.recompressed ? (
          <span className="chip" style={{ color: "var(--warn)" }} title={asset.recompressedNote}>
            re-encoded?
          </span>
        ) : null}
        {asset.integrity === "corrupt" ? (
          <span className="chip" style={{ color: "var(--bad)" }}>
            corrupt
          </span>
        ) : null}
        {asset.starred ? <span className="chip">★</span> : null}
      </div>

      <div className="info">
        <span className="filename" title={asset.filename}>
          {asset.filename}
        </span>
        <span className="faint">
          {formatBytes(asset.size)}
          {asset.durationMs ? ` · ${formatDuration(asset.durationMs)}` : ""}
          {asset.videoCodec ? ` · ${asset.videoCodec.toUpperCase()}` : ""}
        </span>
        <button type="button" className="ghost" style={{ justifySelf: "start", padding: "2px 0" }} onClick={onOpen}>
          Details
        </button>
      </div>
    </div>
  );
}
