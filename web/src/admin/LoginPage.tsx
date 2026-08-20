import { useState } from "react";
import { adminApi, ApiError } from "../lib/api.js";

export function LoginPage({ onSignedIn }: { onSignedIn: () => void }): React.ReactElement {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await adminApi.logIn(password);
      setPassword("");
      onSignedIn();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not sign in");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="shell narrow stack" style={{ paddingTop: 72 }}>
      <div className="brand" style={{ justifyContent: "center" }}>
        relay <span>admin</span>
      </div>
      <form className="card stack" onSubmit={submit}>
        <h1>Sign in</h1>
        <p className="dim">The admin portal holds every original that has been sent to your links.</p>
        <label className="field">
          Password
          <input
            type="password"
            value={password}
            autoComplete="current-password"
            autoFocus
            onChange={(event) => setPassword(event.target.value)}
          />
        </label>
        {error ? <p className="notice bad">{error}</p> : null}
        <button type="submit" className="primary" disabled={busy || password.length === 0}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
        <p className="faint">
          The password is set with <code>RELAY_ADMIN_PASSWORD</code>. Without one, the server prints a generated password
          on first start.
        </p>
      </form>
    </main>
  );
}
