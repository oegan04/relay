import { useEffect, useState } from "react";
import { adminApi, originalUrl, thumbnailUrl } from "../lib/api.js";
import type { AssetDto } from "../lib/types.js";
import { formatBitrate, formatBytes, formatDate, formatDuration, formatResolution } from "../lib/format.js";

export function AssetDrawer({
  assetId,
  onClose,
  onChanged,
}: {
  assetId: string;
  onClose: () => void;
  onChanged: () => void;
}): React.ReactElement {
  const [asset, setAsset] = useState<AssetDto | null>(null);
  const [verify, setVerify] = useState<{ ok: boolean; actual: string | null } | null>(null);
  const [verifying, setVerifying] = useState(false);

  useEffect(() => {
    void adminApi.asset(assetId).then((result) => setAsset(result.asset));
  }, [assetId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function update(next: AssetDto): void {
    setAsset(next);
    onChanged();
  }

  return (
    <div
      className="drawer"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="panel">
        <div className="spread">
          <h2 style={{ wordBreak: "break-all" }}>{asset?.filename ?? "Loading…"}</h2>
          <button type="button" className="ghost" onClick={onClose}>
            Close
          </button>
        </div>

        {!asset ? (
          <span className="spinner" />
        ) : (
          <>
            <Preview asset={asset} />

            <div className="row wrap">
              <span className={`badge ${asset.integrity === "verified" ? "good" : asset.integrity === "corrupt" ? "bad" : "warn"}`}>
                {asset.integrity === "verified"
                  ? "Checksum verified"
                  : asset.integrity === "corrupt"
                    ? "Stored bytes changed"
                    : "No device checksum"}
              </span>
              {asset.recompressed ? <span className="badge warn">Possibly re-encoded</span> : null}
              {asset.deletedAt ? <span className="badge">In trash</span> : null}
            </div>

            {asset.recompressed && asset.recompressedNote ? <p className="notice warn">{asset.recompressedNote}</p> : null}

            <div className="row wrap">
              <a href={originalUrl(asset.id)}>
                <button type="button" className="primary">
                  Download original ({formatBytes(asset.size)})
                </button>
              </a>
              <button
                type="button"
                onClick={() => {
                  setVerifying(true);
                  void adminApi
                    .verify(asset.id)
                    .then((result) => {
                      setVerify(result);
                      return adminApi.asset(asset.id).then((fresh) => update(fresh.asset));
                    })
                    .finally(() => setVerifying(false));
                }}
                disabled={verifying}
              >
                {verifying ? "Re-hashing…" : "Verify stored bytes"}
              </button>
              <button
                type="button"
                onClick={() => void adminApi.star(asset.id, !asset.starred).then((result) => update(result.asset))}
              >
                {asset.starred ? "Unstar" : "Star"}
              </button>
            </div>

            {verify ? (
              <p className={`notice ${verify.ok ? "" : "bad"}`}>
                {verify.ok
                  ? "Re-read from disk and the digest still matches the bytes the device sent."
                  : `Stored bytes now hash to ${verify.actual ?? "nothing"} — this file no longer matches what was uploaded.`}
              </p>
            ) : null}

            <table className="meta">
              <tbody>
                <Row label="Size">{formatBytes(asset.size)} ({asset.size.toLocaleString()} bytes)</Row>
                <Row label="Type">{asset.contentType}</Row>
                {asset.kind === "video" || asset.width ? (
                  <Row label="Resolution">{formatResolution(asset.width, asset.height)}</Row>
                ) : null}
                {asset.durationMs ? <Row label="Duration">{formatDuration(asset.durationMs)}</Row> : null}
                {asset.videoCodec ? <Row label="Video codec">{asset.videoCodec}</Row> : null}
                {asset.audioCodec ? <Row label="Audio codec">{asset.audioCodec}</Row> : null}
                {asset.bitRate ? <Row label="Bitrate">{formatBitrate(asset.bitRate)}</Row> : null}
                <Row label="SHA-256">
                  <span className="mono" style={{ wordBreak: "break-all" }}>
                    {asset.sha256}
                  </span>
                </Row>
                <Row label="Device checksum">
                  {asset.clientSha256 === null
                    ? "not provided"
                    : asset.clientSha256 === asset.sha256
                      ? "matches"
                      : "differs"}
                </Row>
                <Row label="Captured">{formatDate(asset.capturedAt)}</Row>
                <Row label="Uploaded">{formatDate(asset.uploadedAt)}</Row>
                {asset.uploaderName ? <Row label="Sent by">{asset.uploaderName}</Row> : null}
                {asset.uploaderNote ? <Row label="Note">{asset.uploaderNote}</Row> : null}
                <Row label="Last downloaded">{formatDate(asset.downloadedAt)}</Row>
              </tbody>
            </table>

            <div className="row wrap">
              {asset.deletedAt ? (
                <>
                  <button type="button" onClick={() => void adminApi.restore(asset.id).then((result) => update(result.asset))}>
                    Restore
                  </button>
                  <button
                    type="button"
                    className="danger"
                    onClick={() => {
                      if (!window.confirm(`Permanently delete ${asset.filename}? The stored bytes go with it.`)) return;
                      void adminApi.purge(asset.id).then(() => {
                        onChanged();
                        onClose();
                      });
                    }}
                  >
                    Delete permanently
                  </button>
                </>
              ) : (
                <button type="button" className="danger" onClick={() => void adminApi.trash(asset.id).then((result) => update(result.asset))}>
                  Move to trash
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Previews are deliberately second-class: video streams inline from the stored
 * original, and photos use the generated poster because browsers cannot decode
 * HEIC or camera RAW. Either way the stored file is only ever read.
 */
function Preview({ asset }: { asset: AssetDto }): React.ReactElement {
  const [failed, setFailed] = useState(false);

  if (asset.kind === "video" && !failed) {
    return (
      <video
        className="preview"
        controls
        preload="metadata"
        poster={asset.hasThumbnail ? thumbnailUrl(asset.id) : undefined}
        src={originalUrl(asset.id, { inline: true })}
        onError={() => setFailed(true)}
      />
    );
  }
  if (asset.hasThumbnail) {
    return <img className="preview" src={thumbnailUrl(asset.id)} alt={asset.filename} />;
  }
  return (
    <p className="notice">
      No preview available for this format. The original downloads unchanged.
      {failed ? " This browser cannot play the original codec, which is expected for HEVC and ProRes." : ""}
    </p>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }): React.ReactElement {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>{children}</td>
    </tr>
  );
}
