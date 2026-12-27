"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { apiFetch, formatError, setCsrfToken } from "@/lib/api";
import BrandLogo from "../BrandLogo";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await apiFetch("/api/auth/login", { method: "POST", body: JSON.stringify({ email, password }) });
      setCsrfToken(res.csrf_token);
      router.push("/chat");
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="container narrow">
      <div className="card">
        <div style={{ marginBottom: 16 }}>
          <BrandLogo size="md" />
        </div>
        <h1>Log in to your account</h1>
        <form onSubmit={onSubmit}>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <label htmlFor="password">Password</label>
          <input id="password" type="password" required value={password} onChange={(e) => setPassword(e.target.value)} />
          {error && <div className="error">{error}</div>}
          <div style={{ marginTop: 16 }}>
            <button type="submit" disabled={busy}>{busy ? "Logging in..." : "Log in"}</button>
          </div>
        </form>
        <p className="muted" style={{ marginTop: 16 }}>No account? <Link href="/signup">Sign up</Link></p>
      </div>
    </main>
  );
}
