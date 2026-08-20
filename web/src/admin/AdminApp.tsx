import { useCallback, useEffect, useState } from "react";
import { adminApi } from "../lib/api.js";
import { navigate, useLinkHandler, usePath } from "../lib/router.js";
import { LoginPage } from "./LoginPage.js";
import { CollectionsPage } from "./CollectionsPage.js";
import { LibraryPage } from "./LibraryPage.js";
import { ActivityPage } from "./ActivityPage.js";

export function AdminApp(): React.ReactElement {
  const path = usePath();
  const link = useLinkHandler();
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);

  const refresh = useCallback(() => {
    adminApi
      .session()
      .then((result) => setAuthenticated(result.authenticated))
      .catch(() => setAuthenticated(false));
  }, []);

  useEffect(refresh, [refresh]);

  if (authenticated === null) {
    return (
      <main className="shell">
        <div className="row">
          <span className="spinner" /> <span className="dim">Checking session…</span>
        </div>
      </main>
    );
  }

  if (!authenticated) return <LoginPage onSignedIn={refresh} />;

  const tab = path.startsWith("/admin/library") ? "library" : path.startsWith("/admin/activity") ? "activity" : "links";

  return (
    <>
      <header className="topbar">
        <div className="brand">
          relay <span>admin</span>
        </div>
        <nav className="tabs">
          <a href="/admin" onClick={link} aria-current={tab === "links" ? "page" : undefined}>
            Upload links
          </a>
          <a href="/admin/library" onClick={link} aria-current={tab === "library" ? "page" : undefined}>
            Library
          </a>
          <a href="/admin/activity" onClick={link} aria-current={tab === "activity" ? "page" : undefined}>
            Activity
          </a>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void adminApi.logOut().then(() => {
                setAuthenticated(false);
                navigate("/admin");
              });
            }}
          >
            Sign out
          </button>
        </nav>
      </header>

      {tab === "library" ? <LibraryPage /> : tab === "activity" ? <ActivityPage /> : <CollectionsPage />}
    </>
  );
}
