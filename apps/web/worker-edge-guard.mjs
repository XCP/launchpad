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

const EDGE_HTML_MAX_TTL = 300;
const EDGE_HTML_MIN_TTL = 15;
const EDGE_HTML_CACHE_ORIGIN = "https://xcp.fun";

function parseSMaxAge(cacheControl) {
  if (!cacheControl) return 0;
  const lower = cacheControl.toLowerCase();
  if (lower.includes("no-store") || lower.includes("private") || lower.includes("no-cache")) return 0;
  const match = /(?:^|,\s*)s-maxage=(\d+)/i.exec(cacheControl);
  return match ? Number(match[1]) : 0;
}

function isCacheableDocumentRequest(request, url) {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") return false;
  const pathname = url.pathname;
  if (
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/admin") ||
    pathname.startsWith("/.well-known/") ||
    pathname.startsWith("/wallet-app/") ||
    pathname.startsWith("/j/") ||
    pathname.startsWith("/i/")
  ) {
    return false;
  }
  if (url.searchParams.has("_rsc")) return false;
  const headers = request.headers;
  if (
    headers.has("cookie") ||
    headers.has("authorization") ||
    headers.has("rsc") ||
    headers.has("next-router-prefetch") ||
    headers.has("next-router-segment-prefetch") ||
    headers.has("next-action") ||
    headers.has("x-prerender-revalidate") ||
    headers.has("x-nextjs-prerender")
  ) {
    return false;
  }
  return true;
}

function edgeHtmlCacheKey(url) {
  const canonical = new URL(url.pathname, EDGE_HTML_CACHE_ORIGIN);
  if (url.search) {
    const entries = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of entries) canonical.searchParams.append(k, v);
  }
  canonical.searchParams.set("__edge_html", "1");
  return new Request(canonical.toString(), { method: "GET" });
}

/**
 * Wrap the OpenNext Worker handler with the edge probe short-circuit,
 * canonical `caches.default` caching for read-only JSON `/api/*` endpoints
 * (`/api/price`, `/api/btc-history`, `/api/xcp-history`, `/api/xcp-dispensers`),
 * and anonymous public HTML caching via `caches.default`.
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

        const cache = typeof caches !== "undefined" ? caches.default : null;
        const htmlKey = cache && url && isCacheableDocumentRequest(request, url) ? edgeHtmlCacheKey(url) : null;
        if (htmlKey) {
          const hit = await cache.match(htmlKey).catch(() => undefined);
          if (hit) {
            const headers = new Headers(hit.headers);
            const origCc = headers.get("x-edge-orig-cc");
            headers.delete("x-edge-orig-cc");
            if (origCc) headers.set("cache-control", origCc);
            else headers.set("cache-control", "public, max-age=0, must-revalidate");
            headers.set("x-edge-html-cache", "HIT");
            if (!headers.has("vary")) {
              headers.set("vary", "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch");
            }
            if (method === "HEAD") {
              await hit.body?.cancel().catch(() => undefined);
              return new Response(null, { status: hit.status, headers });
            }
            return new Response(hit.body, { status: hit.status, headers });
          }

          const response = await handler.fetch(request, env, ctx);
          if (
            method === "GET" &&
            response.status === 200 &&
            !response.headers.has("set-cookie") &&
            response.headers.get("x-nextjs-cache") !== "STALE"
          ) {
            const sMaxAge = parseSMaxAge(response.headers.get("cache-control"));
            const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
            if (sMaxAge >= EDGE_HTML_MIN_TTL && contentType.includes("text/html")) {
              const ttl = Math.min(sMaxAge, EDGE_HTML_MAX_TTL);
              const storedHeaders = new Headers(response.headers);
              const origCc = response.headers.get("cache-control");
              if (origCc) storedHeaders.set("x-edge-orig-cc", origCc);
              storedHeaders.set("cache-control", `public, max-age=${ttl}`);
              storedHeaders.delete("vary");
              const stored = new Response(response.clone().body, {
                status: response.status,
                headers: storedHeaders,
              });
              ctx.waitUntil(cache.put(htmlKey, stored).catch(() => undefined));
            }
          }
          return response;
        }
      }

      return handler.fetch(request, env, ctx);
    },
  };
}
