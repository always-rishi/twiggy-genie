"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ALLERGENS, CITIES, DIETS, apiFetch, fetchMe, formatError } from "@/lib/api";

export default function ProfilePage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [email, setEmail] = useState("");
  const [diet, setDiet] = useState("veg");
  const [city, setCity] = useState("Bengaluru");
  const [allergens, setAllergens] = useState<string[]>([]);
  const [budget, setBudget] = useState("");
  const [address, setAddress] = useState("");
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [msg, setMsg] = useState("");
  const [issues, setIssues] = useState<Array<{ dish_id: string; name: string; reason: string }>>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetchMe().then((me) => {
      if (!me) { router.replace("/login"); return; }
      const u = me.user;
      setEmail(u.email ?? "");
      setDiet(u.diet);
      setCity(u.city);
      setAllergens(u.allergens);
      setBudget(u.budget != null ? String(u.budget) : "");
      setAddress(u.address ?? "");
      setLat(String(u.lat));
      setLng(String(u.lng));
      setLoading(false);
    });
  }, [router]);

  const toggleAllergen = (a: string) =>
    setAllergens((prev) => (prev.includes(a) ? prev.filter((x) => x !== a) : [...prev, a]));

  async function onSave(e: React.FormEvent) {
    e.preventDefault();
    setError(""); setMsg(""); setIssues([]); setBusy(true);
    try {
      const payload: Record<string, unknown> = {
        diet, city, allergens, address,
        budget: budget.trim() ? Number(budget) : null,
      };
      if (lat.trim() && lng.trim()) { payload.lat = Number(lat); payload.lng = Number(lng); }
      const res = await apiFetch("/api/profile", { method: "PATCH", body: JSON.stringify(payload) });
      setLat(String(res.profile.lat));
      setLng(String(res.profile.lng));
      setIssues(res.cart_issues ?? []);
      setMsg(res.previews_invalidated > 0 ? `Saved. Invalidated ${res.previews_invalidated} pending preview(s).` : "Saved.");
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  async function onLogout() {
    try { await apiFetch("/api/auth/logout", { method: "POST" }); } finally { router.push("/login"); }
  }

  if (loading) return <main className="container"><p className="muted">Loading...</p></main>;

  return (
    <main className="container narrow">
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
          <h1 style={{ margin: 0 }}>Profile</h1>
          <button type="button" className="secondary" onClick={onLogout}>Log out</button>
        </div>
        <p className="muted">{email}</p>
        <form onSubmit={onSave}>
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
          <label htmlFor="address">Address</label>
          <input id="address" type="text" value={address} onChange={(e) => setAddress(e.target.value)} />
          <div className="row">
            <div style={{ flex: 1 }}>
              <label htmlFor="lat">Latitude</label>
              <input id="lat" type="number" step="any" value={lat} onChange={(e) => setLat(e.target.value)} />
            </div>
            <div style={{ flex: 1 }}>
              <label htmlFor="lng">Longitude</label>
              <input id="lng" type="number" step="any" value={lng} onChange={(e) => setLng(e.target.value)} />
            </div>
          </div>
          {error && <div className="error">{error}</div>}
          {msg && <p className="muted" style={{ color: "#0f766e" }}>{msg}</p>}
          {issues.length > 0 && (
            <div className="error">
              <strong>Items in your cart conflict with your updated profile:</strong>
              <ul>{issues.map((i) => <li key={i.dish_id}>{i.name}: {i.reason}</li>)}</ul>
            </div>
          )}
          <div style={{ marginTop: 16 }}>
            <button type="submit" disabled={busy}>{busy ? "Saving..." : "Save profile"}</button>
          </div>
        </form>
      </div>
    </main>
  );
}
