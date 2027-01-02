import { execSync } from "node:child_process";
import { createRequire } from "node:module";
import type { NextConfig } from "next";
import { PRODUCTION_HOSTS } from "./src/server/public-origin";

const loadPlugin = createRequire(`${process.cwd()}/package.json`);
const { ClientPackagesPlugin } = loadPlugin("./scripts/client-packages-plugin.cjs") as {
  ClientPackagesPlugin: new () => { apply(compiler: unknown): void };
};

function buildSha() {
  const fromEnv = (process.env.CONDOLA_BUILD_SHA || process.env.CONDOLA_COMMIT || process.env.CF_PAGES_COMMIT_SHA || "").trim();
  if (fromEnv) return fromEnv.slice(0, 7);
  try {
    return execSync("git rev-parse --short=7 HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

const NO_STORE = [{ key: "Cache-Control", value: "private, no-store" }];
const INVITE_HEADERS = [...NO_STORE, { key: "Referrer-Policy", value: "no-referrer" }];
const sha = buildSha();

const nextConfig: NextConfig = {
  // Next dev logs raw request URLs. Suppress LIFF navigation (including encoded
  // SDK redirect state) rather than let a bearer handoff reach the request log.
  logging: { incomingRequests: { ignore: [/^(?:https?:\/\/[^/]+)?\/(?:[tvo]\/)?liff(?:\/sheet)?\/?\?/i, /[?&]handoff=/i] } },
  env: {
    NEXT_PUBLIC_BUILD_SHA: sha,
    NEXT_PUBLIC_COMMIT: sha,
  },
  experimental: {
    serverActions: {
      bodySizeLimit: "8mb",
      allowedOrigins: [...PRODUCTION_HOSTS],
    },
  },
  webpack: (config, { isServer }) => {
    if (isServer) {
      config.resolve.alias = {
        ...config.resolve.alias,
        "heic-convert": false,
        "heic-convert/browser": false,
        "heic-decode": false,
        "libheif-js": false,
      };
    } else {
      config.resolve.alias = {
        ...config.resolve.alias,
        "libheif-js": false,
        "libheif-js/wasm-bundle": false,
      };
      if (config.mode === "production") {
        config.plugins.push(new ClientPackagesPlugin());
      }
    }
    config.module.rules.push({
      test: /\.md$/,
      type: "asset/source",
    });
    return config;
  },
  async headers() {
    return [
      { source: "/login", headers: NO_STORE },
      { source: "/signup/:path*", headers: NO_STORE },
      { source: "/forgot", headers: NO_STORE },
      { source: "/reset", headers: NO_STORE },
      { source: "/reset/:path*", headers: NO_STORE },
      { source: "/auth/:path*", headers: NO_STORE },
      { source: "/join", headers: INVITE_HEADERS },
      { source: "/accept/:path*", headers: INVITE_HEADERS },
      { source: "/m/team", headers: INVITE_HEADERS },
      { source: "/m/owner-groups", headers: INVITE_HEADERS },
      { source: "/m/units/:unitId/invite/:path*", headers: INVITE_HEADERS },
      // B-102 INV-ROOM: a room's own invite, and the all-rooms list (links and QR codes on screen).
      { source: "/m/rooms/:roomId/invite/:path*", headers: INVITE_HEADERS },
      { source: "/m/units/:unitId/room-invites", headers: INVITE_HEADERS },
    ];
  },
};

export default nextConfig;
