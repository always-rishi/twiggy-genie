import type { NextConfig } from "next";

const apiUrl = (process.env.API_URL ?? "http://localhost:3000").replace(/\/$/, "");

const nextConfig: NextConfig = {
  // Disable compression so SSE/streaming responses are not buffered by the rewrite proxy.
  compress: false,
  async rewrites() {
    return [
      { source: "/api/:path*", destination: `${apiUrl}/api/:path*` },
    ];
  },
};

export default nextConfig;
