import type { Metadata } from "next";
import Link from "next/link";
import NavAuth from "./NavAuth";
import "./globals.css";

export const metadata: Metadata = {
  title: "Twiggy Genie",
  description: "Order food safely with Twiggy Genie",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="nav">
          <Link href="/chat" className="brand">Twiggy Genie</Link>
          <nav className="nav-links">
            <Link href="/chat">Chat</Link>
            <Link href="/profile">Profile</Link>
            <Link href="/tokens">MCP Tokens</Link>
            <NavAuth />
          </nav>
        </header>
        {children}
      </body>
    </html>
  );
}
