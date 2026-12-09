/**
 * Response plumbing shared by every read route: the router factory, the edge
 * cache in front of it, and the JSON envelope helper. No SQL lives here —
 * queries own their SQL in src/queries/<domain>.ts.
 */
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import type { Env } from "#api/env";

export type ReadApp = Hono<{ Bindings: Env }>;
export type Ctx = Context<{ Bindings: Env }>;

/**
 * Serve read routes from the colo's cache before running the handler.
 *
 * Every route here already sets `cache-control`, and that header was doing
 * half the job it looked like it was doing: a Worker on a custom domain runs
 * BEFORE the zone cache, so `public, max-age=60` was a browser-only
 * instruction. Responses never carried a cf-cache-status header at all,
 * because they never entered Cloudflare's cache. Every distinct visitor's
 * first call — and every call after their own browser cache lapsed — ran the
 * handler and queried D1.
 *
 * That is invisible at a hundred visitors a day and is exactly the wrong shape
 * for a launch. The site-wide index poll runs per open tab, so a thousand tabs
 * is a thousand independent handler invocations asking one database the same
 * question. With this, they collapse to roughly one origin request per colo
 * per TTL: the handler does not run on a hit, D1 is not touched, and a distant
 * visitor is answered locally instead of across an ocean.
 *
 * The cache is per-colo, not global — N warm caches rather than one — which is
 * the right trade here. Warming is proportional to how many places the traffic
 * comes from, not to how much of it there is.
 */
const CANONICAL_CACHE_ORIGIN = "https://api.xcp.fun";
const STATS_BLOCKS_PER_BUCKET = 144;

const copyParams = (
  src: URLSearchParams,
  dst: URLSearchParams,
  names: readonly string[],
  uppercase?: ReadonlySet<string>,
) => {
  for (const name of names) {
    const val = src.get(name);
    if (val === null || val === "") continue;
    dst.set(name, uppercase?.has(name) ? val.trim().toUpperCase() : val.trim());
  }
};

/**
 * Build a canonical edge-cache key for `/v2/*` read routes so arbitrary query
 * strings (`?utm_*`), shuffled parameters, mixed-case asset paths, or
 * irrelevant per-block heights cannot bust the colo cache straight to D1.
 *
 * Base58 `:source` path segments are NEVER case-folded (Bitcoin addresses are
 * case-sensitive).
 */
export function canonicalReadCacheKey(rawUrl: string): Request {
  const input = new URL(rawUrl);
  const rawPath =
    input.pathname.length > 1 ? input.pathname.replace(/\/+$/, "") : input.pathname;
  const parts = rawPath.split("/").filter(Boolean);
  const dst = new URLSearchParams();

  let pathname = rawPath;
  if (parts[0] === "v2") {
    const seg1 = parts[1];
    const seg2 = parts[2];
    const seg3 = parts[3];

    if (parts.length === 2 && seg1 === "launches") {
      const sort = input.searchParams.get("sort");
      const allowed =
        sort === "pace"
          ? ["limit", "offset", "per_phase", "phase", "sort", "tip", "unminted_by"]
          : ["limit", "offset", "per_phase", "phase", "sort", "unminted_by"];
      copyParams(input.searchParams, dst, allowed);
    } else if (parts.length === 2 && seg1 === "stats") {
      if (input.searchParams.get("activity") === "1") {
        dst.set("activity", "1");
      } else {
        // Bucket `height` to the exact 144-block window `/v2/stats` queries so
        // every new block does not bust the 300s cache entry.
        const height = Number(input.searchParams.get("height") ?? 0) || 0;
        const sinceBucket = Math.floor(
          Math.max(0, height - 28 * STATS_BLOCKS_PER_BUCKET) / STATS_BLOCKS_PER_BUCKET,
        );
        dst.set("bucket", String(sinceBucket));
      }
    } else if (parts.length === 2 && seg1 === "minters") {
      copyParams(input.searchParams, dst, ["limit", "offset", "source"]);
    } else if (
      parts.length === 3 &&
      seg1 === "launches" &&
      seg2 !== "tradeable" &&
      seg2 !== "index"
    ) {
      pathname = `/v2/launches/${seg2!.toUpperCase()}`;
    } else if (
      parts.length === 4 &&
      seg1 === "launches" &&
      (seg3 === "minters" || seg3 === "fees")
    ) {
      pathname = `/v2/launches/${seg2!.toUpperCase()}/${seg3}`;
      if (seg3 === "minters") copyParams(input.searchParams, dst, ["limit"]);
    } else if (parts.length === 3 && seg1 === "candles") {
      pathname = `/v2/candles/${seg2!.toUpperCase()}`;
      copyParams(input.searchParams, dst, ["limit", "resolution"]);
    } else if (
      parts.length === 4 &&
      (seg1 === "events" || seg1 === "mints") &&
      seg2 === "by"
    ) {
      copyParams(input.searchParams, dst, ["limit", "offset"]);
    } else if (parts.length === 4 && seg1 === "addresses" && seg3 === "summary") {
      copyParams(input.searchParams, dst, ["asset"], new Set(["asset"]));
    } else if (parts.length === 3 && seg1 === "activity") {
      if (seg2 === "trades") {
        copyParams(input.searchParams, dst, ["asset", "limit", "offset"], new Set(["asset"]));
      } else if (seg2 === "orders") {
        if (input.searchParams.get("live") === "1") dst.set("live", "1");
        copyParams(input.searchParams, dst, ["limit", "offset"]);
      } else if (
        seg2 === "mints" ||
        seg2 === "burns" ||
        seg2 === "launches" ||
        seg2 === "pools"
      ) {
        copyParams(input.searchParams, dst, ["limit", "offset"]);
      }
    }
  }

  dst.sort();
  const qs = dst.toString();
  return new Request(`${CANONICAL_CACHE_ORIGIN}${pathname}${qs ? `?${qs}` : ""}`, {
    method: "GET",
  });
}

const edgeCache: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  // Only cacheable `/v2/*` GETs — never WebSocket upgrades or non-read routes.
  if (
    c.req.method !== "GET" ||
    c.req.header("Upgrade")?.toLowerCase() === "websocket" ||
    !c.req.path.startsWith("/v2/") ||
    typeof caches === "undefined"
  ) {
    return next();
  }

  const cache = caches.default;
  const key = canonicalReadCacheKey(c.req.url);
  const hit = await cache.match(key);
  // Copied, not returned as-is. A Response handed back by the Cache API has
  // IMMUTABLE headers, and this middleware is not the outermost one — anything
  // wrapping it gets that response as `c.res` and may reasonably try to add a
  // header to it. Timing-Allow-Origin in src/index.ts does exactly that, which
  // meant every cache hit threw `Can't modify immutable headers` and was
  // served as a 500: the entry was fine, the handler never ran, and the site
  // saw a working first request followed by a dead one for the whole TTL.
  //
  // Rebuilding costs nothing — the body is passed through as a stream, not
  // read — and it fixes the whole class rather than that one header, so the
  // next middleware to touch a response does not have to know any of this.
  if (hit) return new Response(hit.body, hit);

  await next();

  // Errors are never cached: a 400 from a bad `resolution` and a 500 from a
  // transient D1 blip would both otherwise stick for the TTL, turning one bad
  // moment into a minute of them.
  const res = c.res;
  if (!res.ok) return;

  // Store only what explicitly asked for a positive cache lifetime. Never
  // cache `no-store` or `max-age=0`.
  const control = res.headers.get("cache-control");
  if (!control || /\bno-store\b/i.test(control)) return;
  const maxAge = /max-age=(\d+)/i.exec(control);
  if (!maxAge || Number(maxAge[1]) <= 0) return;

  // clone() because a body can only be read once, and the caller still needs
  // it. waitUntil so filling the cache never delays the response that filled
  // it.
  c.executionCtx.waitUntil(cache.put(key, res.clone()).catch(() => undefined));
};

export const router = (): ReadApp => {
  const app = new Hono<{ Bindings: Env }>();
  app.use("*", edgeCache);
  return app;
};

/** Envelope: { result, result_count? }. Cached at the edge by the middleware
 *  above, and in the browser by this header. */
export const J = (c: Ctx, body: unknown, ttl = 30) =>
  c.json(body, 200, {
    "cache-control": `public, max-age=${ttl}, stale-while-revalidate=${ttl}`,
    "access-control-allow-origin": "*",
  });
