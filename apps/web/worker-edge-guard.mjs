const APPLE_TOUCH_ICON = /^\/apple-touch-icon(?:-[^/]+)?\.png$/;
const MSTILE_ICON = /^\/mstile-[^/]+\.png$/;

/**
 * Short-circuit requests that can never match a real xcp.fun route before they
 * enter Next.js SSR, R2 incremental cache, or DOQueueHandler revalidation.
 *
 * Production Workers telemetry showed browsers probing `/favicon.ico` and
 * automated scanners probing `*.php` / `/wp-*` / `/.env` burning 200-500 ms of
 * CPU each and queuing 404 revalidations that hit the 30 s waitUntil ceiling.
 */
export function shortCircuitEdgeRequest(request) {
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return null;
  }

  const pathname = url.pathname.toLowerCase();
  const method = request.method.toUpperCase();

  if (pathname === "/favicon.ico" && (method === "GET" || method === "HEAD")) {
    return new Response(null, {
      status: 308,
      headers: {
        location: "/icon.svg",
        "cache-control": "public, max-age=86400, immutable",
      },
    });
  }

  const isNonExistentProbe =
    pathname.endsWith(".php") ||
    pathname === "/wp-admin" ||
    pathname.startsWith("/wp-admin/") ||
    pathname.startsWith("/wp-content/") ||
    pathname.startsWith("/wp-includes/") ||
    pathname.startsWith("/wordpress/") ||
    pathname === "/.env" ||
    pathname.startsWith("/.env.") ||
    pathname === "/.git" ||
    pathname.startsWith("/.git/") ||
    pathname.startsWith("/.svn/") ||
    pathname.startsWith("/.hg/") ||
    pathname === "/.ds_store" ||
    pathname === "/browserconfig.xml" ||
    pathname === "/safari-pinned-tab.svg" ||
    APPLE_TOUCH_ICON.test(pathname) ||
    MSTILE_ICON.test(pathname);

  if (isNonExistentProbe) {
    return new Response(method === "HEAD" ? null : "Not Found", {
      status: 404,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "public, max-age=3600",
        "x-content-type-options": "nosniff",
      },
    });
  }

  return null;
}

const BTC_HISTORY_ALLOWED_DAYS = new Set([1, 7, 30, 365]);

/**
 * Canonical URL for read-only `/api/*` JSON routes whose responses carry
 * `s-maxage`. Because Workers execute ahead of Cloudflare's zone cache,
 * `s-maxage` alone is inert without an explicit `caches.default` layer, and
 * uncanonicalized query strings would let scanners bypass the cache.
 */
function canonicalCachedApiUrl(url) {
  const pathname = url.pathname.toLowerCase().replace(/\/+$/, "");
  if (pathname === "/api/price") return `${url.origin}/api/price`;
  if (pathname === "/api/xcp-dispensers") return `${url.origin}/api/xcp-dispensers`;
  if (pathname === "/api/btc-history") {
    const requested = Number(url.searchParams.get("days") ?? 30);
    const days = BTC_HISTORY_ALLOWED_DAYS.has(requested) ? requested : 30;
    return `${url.origin}/api/btc-history?days=${days}`;
  }
  if (pathname === "/api/xcp-history") {
    const days = Math.min(
      400,
      Math.max(1, Math.trunc(Number(url.searchParams.get("days") ?? 60)) || 60),
    );
    return `${url.origin}/api/xcp-history?days=${days}`;
  }
  return null;
}

/**
 * Wrap the OpenNext Worker handler with the edge probe short-circuit and
 * canonical `caches.default` caching for read-only JSON `/api/*` endpoints
 * (`/api/price`, `/api/btc-history`, `/api/xcp-history`, `/api/xcp-dispensers`).
 */
export function wrapWorkerHandler(handler) {
  return {
    ...handler,
    async fetch(request, env, ctx) {
      const quick = shortCircuitEdgeRequest(request);
      if (quick) return quick;

      const method = request.method.toUpperCase();
      if (method === "GET" || method === "HEAD") {
        let url;
        try {
          url = new URL(request.url);
        } catch {
          url = null;
        }
        const canonicalUrl = url ? canonicalCachedApiUrl(url) : null;
        if (canonicalUrl) {
          const cache = typeof caches !== "undefined" ? caches.default : null;
          const cacheKey = new Request(canonicalUrl, { method: "GET" });
          if (cache) {
            const hit = await cache.match(cacheKey);
            if (hit) {
              if (method === "HEAD") {
                await hit.body?.cancel().catch(() => undefined);
                return new Response(null, { status: hit.status, headers: hit.headers });
              }
              return hit;
            }
          }

          const upstreamRequest =
            request.url === canonicalUrl && method === "GET"
              ? request
              : new Request(canonicalUrl, { method: "GET", headers: request.headers });
          const response = await handler.fetch(upstreamRequest, env, ctx);
          const cc = (response.headers.get("cache-control") ?? "").toLowerCase();
          if (cache && response.ok && !cc.includes("no-store") && /(?:s-maxage|max-age)=[1-9]/.test(cc)) {
            ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => undefined));
          }
          if (method === "HEAD") {
            await response.body?.cancel().catch(() => undefined);
            return new Response(null, { status: response.status, headers: response.headers });
          }
          return response;
        }
      }

      return handler.fetch(request, env, ctx);
    },
  };
}
