"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ALLERGENS, CITIES, DIETS, apiFetch, formatError, setCsrfToken } from "@/lib/api";
import BrandLogo from "../BrandLogo";

export default function SignupPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [diet, setDiet] = useState("veg");
  const [city, setCity] = useState("Bengaluru");
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState("");
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const toggleAllergen = (a: string) =>
    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]));

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const payload: Record<string, unknown> = { email, password, diet, city, allergens, address };
      if (budget.trim()) payload.budget = Number(budget);
      const res = await apiFetch("/api/auth/signup", { method: "POST", body: JSON.stringify(payload) });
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
        <h1>Create an account</h1>
        <form onSubmit={onSubmit}>
          <label htmlFor="email">Email</label>
          <input id="email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
          <label htmlFor="password">Password (min 8 chars, max 72 bytes)</label>
          <input id="password" type="password" required minLength={8} value={password} onChange={(e) => setPassword(e.target.value)} />
          <label htmlFor="city">City</label>
          <select id="city" value={city} onChange={(e) => setCity(e.target.value)}>
            {CITIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <label htmlFor="diet">Diet</label>
          <select id="diet" value={diet} onChange={(e) => setDiet(e.target.value)}>
            {DIETS.map((d) => <option key={d} value={d}>{d}</option>)}
          </select>
          <label>Allergens</label>
          <div className="chip-group">
            {ALLERGENS.map((a) => (
              <label key={a} className="chip">
                <input type="checkbox" checked={allergens.includes(a)} onChange={() => toggleAllergen(a)} />
                {a}
              </label>
            ))}
          </div>
          <label htmlFor="budget">Default budget (₹, optional)</label>
          <input id="budget" type="number" min={1} value={budget} onChange={(e) => setBudget(e.target.value)} />
          <label htmlFor="address">Address (optional)</label>
          <input id="address" type="text" value={address} onChange={(e) => setAddress(e.target.value)} />
          {error && <div className="error">{error}</div>}
          <div style={{ marginTop: 16 }}>
            <button type="submit" disabled={busy}>{busy ? "Creating..." : "Sign up"}</button>
          </div>
        </form>
        <p className="muted" style={{ marginTop: 16 }}>Already have an account? <Link href="/login">Log in</Link></p>
      </div>
    </main>
  );
}
