"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { apiFetch, fetchMe, setCsrfToken } from "@/lib/api";

export default function NavAuth() {
  const pathname = usePathname();
  const router = useRouter();
  const [signedIn, setSignedIn] = useState(false);

  useEffect(() => {
    let active = true;
    fetchMe().then((me) => { if (active) setSignedIn(Boolean(me)); });
    return () => { active = false; };
  }, [pathname]);

  async function onLogout() {
    try {
      await apiFetch("/api/auth/logout", { method: "POST" });
    } finally {
      setCsrfToken("");
      setSignedIn(false);
      router.push("/login");
    }
  }

  if (!signedIn) return <Link href="/login">Login</Link>;
  return <button type="button" className="nav-logout" onClick={onLogout}>Logout</button>;
}
