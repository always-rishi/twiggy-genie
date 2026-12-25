"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { apiFetch, fetchMe, formatError } from "@/lib/api";

type TokenRow = { id: string; label: string; created_at: number; revoked_at: number | null };

export default function TokensPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [tokens, setTokens] = useState<TokenRow[]>([]);
  const [label, setLabel] = useState("desktop");
  const [newToken, setNewToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function load() {
    const res = await apiFetch<{ tokens: TokenRow[] }>("/api/tokens");
    setTokens(res.tokens);
  }

  useEffect(() => {
    fetchMe().then(async (me) => {
      if (!me) { router.replace("/login"); return; }
      await load();
      setLoading(false);
    });
  }, [router]);

  async function onCreate(e: React.FormEvent) {
    e.preventDefault();
    setError(""); setNewToken(""); setBusy(true);
    try {
      const res = await apiFetch<{ token: string }>("/api/tokens", { method: "POST", body: JSON.stringify({ label }) });
      setNewToken(res.token);
      await load();
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onRevoke(id: string) {
    setError("");
    try {
      await apiFetch(`/api/tokens/${id}`, { method: "DELETE" });
      await load();
    } catch (err) {
      setError(formatError(err));
    }
  }

  if (loading) return <main className="container"><p className="muted">Loading...</p></main>;

  return (
    <main className="container">
      <div className="card">
        <h1>MCP Tokens</h1>
        <p className="muted">Create bearer tokens to connect Claude Desktop, Cursor, or MCP Inspector to <code>/mcp</code>. Tokens are shown once.</p>
        <form onSubmit={onCreate} className="row" style={{ marginTop: 12 }}>
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Token label" style={{ maxWidth: 260 }} required />
          <button type="submit" disabled={busy}>{busy ? "Creating..." : "Create token"}</button>
        </form>
        {newToken && (
          <div className="card" style={{ marginTop: 12, background: "#f0fdfa" }}>
            <div className="muted">Copy this token now — it will not be shown again:</div>
            <div className="trace-item">{newToken}</div>
          </div>
        )}
        {error && <div className="error">{error}</div>}
      </div>

      <div className="card">
        <h2>Your tokens</h2>
        {tokens.length === 0 ? <p className="muted">No tokens yet.</p> : (
          <table>
            <thead><tr><th>Label</th><th>Created</th><th>Status</th><th /></tr></thead>
            <tbody>
              {tokens.map((t) => (
                <tr key={t.id}>
                  <td>{t.label}</td>
                  <td>{new Date(t.created_at).toLocaleString()}</td>
                  <td>{t.revoked_at ? "Revoked" : "Active"}</td>
                  <td>{!t.revoked_at && <button className="danger" onClick={() => onRevoke(t.id)}>Revoke</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </main>
  );
}
