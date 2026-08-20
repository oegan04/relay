import { useLinkHandler, usePath } from "./lib/router.js";
import { UploaderPage } from "./upload/UploaderPage.js";
import { AdminApp } from "./admin/AdminApp.js";

export function App(): React.ReactElement {
  const path = usePath();

  const uploader = /^\/u\/([^/]+)\/?$/.exec(path);
  if (uploader) return <UploaderPage token={decodeURIComponent(uploader[1]!)} />;
  if (path.startsWith("/admin")) return <AdminApp />;
  return <LandingPage />;
}

function LandingPage(): React.ReactElement {
  const link = useLinkHandler();
  return (
    <main className="shell narrow stack" style={{ paddingTop: 64 }}>
      <div className="brand">
        relay <span>originals, intact</span>
      </div>
      <h1>Collect full-quality video and photos from any phone.</h1>
      <p className="dim">
        Send someone an upload link. Whatever they pick from their camera roll arrives byte for byte, checksummed on the
        device and re-checked on arrival, ready to download losslessly from the admin portal.
      </p>

      <section className="card stack">
        <h2>How it stays lossless</h2>
        <ul className="steps">
          <li>No transcoding, resizing or metadata stripping — the stored file is the file that was picked.</li>
          <li>SHA-256 computed on the device and verified against the stored bytes before anything is published.</li>
          <li>Chunked, resumable transfers so a dropped signal costs seconds, not a whole clip.</li>
          <li>Bulk downloads arrive as an uncompressed ZIP with a checksum manifest you can verify offline.</li>
        </ul>
      </section>

      <div>
        <a href="/admin" onClick={link}>
          <button type="button" className="primary">
            Open the admin portal
          </button>
        </a>
      </div>
    </main>
  );
}
