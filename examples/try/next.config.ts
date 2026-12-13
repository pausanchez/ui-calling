import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // ui-calling: screens open on phones through a tunnel (PUBLIC_URL). `next dev` refuses its own scripts to any
  // host but localhost unless it's listed here, and the screen stays blank.
  allowedDevOrigins: process.env.PUBLIC_URL ? [new URL(process.env.PUBLIC_URL).hostname] : [],
  // Nobody can frame the chat or a screen (clickjacking a public demo).
  async headers() {
    return [{ source: "/:path*", headers: [{ key: "X-Frame-Options", value: "DENY" }, { key: "Content-Security-Policy", value: "frame-ancestors 'none'" }] }];
  },
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
