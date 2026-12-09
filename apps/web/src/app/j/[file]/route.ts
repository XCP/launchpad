import {
  clientHoldsVersion,
  getMetadataEdgeCache,
  getMetadataRuntime,
  metadataCacheKey,
  notModified,
} from "@/lib/metadata";

// Cache API entries are local to a single Cloudflare PoP, so purgeMetadataCache
// only evicts the edge that handled the edit. Cap shared TTL at 5 minutes
// (matching ART_LOCATION_TTL) so cross-colo staleness after owner edits or
// two-pass inscription writes is bounded to 5 minutes instead of 1 year.
const JSON_CACHE_CONTROL = "public, max-age=60, s-maxage=300";

/** Serves the enhanced-asset-info JSON referenced by on-chain descriptions. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ file: string }> },
) {
  const { file } = await params;
  const asset = file.replace(/\.json$/i, "").toUpperCase();
  const cache = getMetadataEdgeCache();
  const cacheKey = metadataCacheKey(`/j/${encodeURIComponent(asset)}.json`);
  const cached = await cache?.match(cacheKey);
  if (cached) {
    const validator = cached.headers.get("etag");
    if (validator && clientHoldsVersion(request, validator)) {
      await cached.body?.cancel().catch(() => undefined);
      return notModified(validator, JSON_CACHE_CONTROL);
    }
    const headers = new Headers(cached.headers);
    headers.set("x-metadata-cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers });
  }

  const { bucket, ctx } = await getMetadataRuntime();
  const object = await bucket.get(`j/${asset}`);
  if (!object) return new Response("Not found", { status: 404 });
  const validator = object.etag ? `"${object.etag}"` : null;
  if (validator && clientHoldsVersion(request, validator)) {
    ctx.waitUntil(object.body.cancel().catch(() => undefined));
    return notModified(validator, JSON_CACHE_CONTROL);
  }
  const response = new Response(object.body, {
    headers: {
      "content-type": "application/json",
      "cache-control": JSON_CACHE_CONTROL,
      "access-control-allow-origin": "*",
      "x-content-type-options": "nosniff",
      "x-metadata-cache": "MISS",
      ...(validator ? { etag: validator } : {}),
    },
  });
  if (cache) ctx.waitUntil(cache.put(cacheKey, response.clone()).catch(() => undefined));
  return response;
}
