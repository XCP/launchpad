import type { NextConfig } from "next";
import { initOpenNextCloudflareForDev } from "@opennextjs/cloudflare";

// Makes wrangler-simulated bindings (R2) available in `next dev`.
void initOpenNextCloudflareForDev();

const nextConfig: NextConfig = {
  async headers() {
    return [
      { source: "/.well-known/:path*", headers: [{ key: "Access-Control-Allow-Origin", value: "*" }] },
      { source: "/.well-known/wallet-app.json", headers: [{ key: "Content-Type", value: "application/json; charset=utf-8" }] },
      { source: "/wallet-app/:path*", headers: [{ key: "Access-Control-Allow-Origin", value: "*" }] },
    ];
  },
  reactCompiler: true,
  /**
   * How long one page may take to prerender, in seconds.
   *
   * The default is 60, and that default is why this build used to fail. Every
   * server-rendered read here goes to a public Counterparty node that throttles
   * hard, so the client queues its reads and waits when the node says 429.
   * Waiting is the correct behaviour — measured, useful throughput against that
   * node collapses to zero above two concurrent requests, so asking harder
   * returns nothing. But patience is charged against this budget, and at 60
   * seconds a page that was merely waiting its turn was killed as if it had
   * hung. The build then failed on a page whose data was about to arrive.
   *
   * Three minutes is generous for a page that normally renders in ten seconds.
   * It is a ceiling for the throttled case, not a target.
   */
  staticPageGenerationTimeout: 180,
  // Cap parallel SSG workers so multi-core builds don't stampede /node/v2's
  // 300 req/min public rate limit (throughput peaks at <=2 concurrent reads).
  experimental: {
    cpus: 2,
  },
  // NOTE: `expireTime` does nothing on this deployment target — see the note
  // in open-next.config.ts. It was tried here first, and it is inert.
  // The XCP-69 predicate is shared with apps/api so the two never derive
  // different verdicts; Next doesn't transpile workspace packages by default.
  transpilePackages: ["@launchpad/xcp69", "@launchpad/chat"],
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "cdn.xcp.io" },
    ],
  },
  /**
   * One canonical origin.
   *
   * The worker answers on both xcp.fun and launchpad.me-bbe.workers.dev, and
   * people do end up on the second one — a creator was signing against it
   * without realising. That split matters beyond tidiness: a wallet
   * connection proof is bound to the origin that requested it, so a session
   * started on one host and continued on the other has a proof that cannot
   * validate. Same site, two identities.
   *
   * 308 rather than a temporary redirect: the method is preserved, and this
   * is a permanent statement about which host is the real one. Any path and
   * query ride along, so a shared workers.dev link still lands where it meant
   * to.
   */
  async redirects() {
    const fromWorkersDev = [
      { type: "host" as const, value: "launchpad.me-bbe.workers.dev" },
    ];
    return [
      // Two rules, not one. `/:path*` matches zero segments as well, and with
      // an ABSOLUTE destination Next has nothing to substitute for the empty
      // match — the bare root redirected to the literal `https://xcp.fun/:path*`.
      // `/:path+` requires at least one segment; the root gets its own rule.
      {
        source: "/",
        has: fromWorkersDev,
        destination: "https://xcp.fun/",
        permanent: true,
      },
      {
        source: "/:path+",
        has: fromWorkersDev,
        destination: "https://xcp.fun/:path+",
        permanent: true,
      },
    ];
  },
  // Clean metadata URLs. /j and /i remain permanent aliases — LAUNCHCOIN's
  // on-chain description points at /j/, and descriptions lock forever.
  async rewrites() {
    return [
      { source: "/:asset([A-Z0-9]+)\\.json", destination: "/j/:asset.json" },
      { source: "/full/:asset", destination: "/i/:asset" },
    ];
  },
};

export default nextConfig;
