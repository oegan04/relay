import { useCallback, useEffect, useState } from "react";
import { adminApi } from "../lib/api.js";
import type { EventRow, Stats } from "../lib/types.js";
import { formatBytes, formatDate } from "../lib/format.js";
import { useRevalidateOnFocus } from "../lib/useRevalidate.js";

const LABELS: Record<string, string> = {
  "upload.complete": "Original received",
  "upload.deduplicated": "Duplicate skipped",
  "download.zip": "Bulk download",
  "asset.verify": "Integrity check",
  "asset.trash": "Moved to trash",
  "asset.purge": "Deleted permanently",
  "collection.create": "Upload link created",
  "collection.delete": "Upload link deleted",
  "collection.rotate_token": "Upload link rotated",
  "admin.login": "Admin signed in",
  "admin.login_failed": "Failed sign-in",
};

export function ActivityPage(): React.ReactElement {
  const [events, setEvents] = useState<EventRow[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);

  const load = useCallback(() => {
    void adminApi.events(200).then((result) => setEvents(result.events));
    void adminApi.stats().then(setStats);
  }, []);

  useEffect(load, [load]);
  useRevalidateOnFocus(load);

  return (
    <main className="shell stack">
      {stats ? (
        <div className="statgrid">
          <div className="stat">
            <b>{stats.collections}</b>
            <span>Upload links</span>
          </div>
          <div className="stat">
            <b>{stats.files.toLocaleString()}</b>
            <span>Originals</span>
          </div>
          <div className="stat">
            <b>{formatBytes(stats.storedBytes)}</b>
            <span>On disk</span>
          </div>
          <div className="stat">
            <b>{stats.trashed}</b>
            <span>In trash</span>
          </div>
        </div>
      ) : null}

      <section className="card stack">
        <h2>Activity</h2>
        {events.length === 0 ? (
          <p className="empty">Nothing has happened yet.</p>
        ) : (
          <table className="meta">
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <th scope="row" style={{ width: "34%" }}>
                    {formatDate(event.at)}
                  </th>
                  <td>
                    <strong>{LABELS[event.action] ?? event.action}</strong>
                    {event.detail ? <span className="dim"> — {event.detail}</span> : null}
                    <div className="faint">{event.actor}</div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </main>
  );
}
