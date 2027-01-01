import { getCloudflareContext } from "@opennextjs/cloudflare";

/**
 * The canonical, permanent URLs baked into on-chain descriptions. The
 * description field locks at launch close, so these must be stable forever —
 * they are the production domain regardless of where the app runs today.
 */
export const METADATA_ORIGIN = "https://xcp.fun";
export const metadataJsonUrl = (asset: string) => `${METADATA_ORIGIN}/${asset}.json`;
export const metadataImageUrl = (asset: string) => `${METADATA_ORIGIN}/full/${asset}`;

/**
 * True 48x48 icon at a clean permanent URL; the /icon route performs the
 * Cloudflare image transformation internally. Resized bytes differ from
 * the original, so this entry carries no content hash.
 */
export const metadataIconUrl = (asset: string) =>
  `${METADATA_ORIGIN}/icon/${asset}`;

/** Minimal structural R2 types — avoids a workers-types dependency. */
interface R2ObjectMeta {
  /** Changes on every write. What /i/[asset] versions its resize source
   *  with, so a replaced picture cannot be served from a transform cached
   *  against the old one. */
  etag?: string;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
}
interface R2Object extends R2ObjectMeta {
  body: ReadableStream;
}
export interface R2Bucket {
  head(key: string): Promise<R2ObjectMeta | null>;
  get(key: string): Promise<R2Object | null>;
  get(
    key: string,
    options: { onlyIf: { etagMatches: string } },
  ): Promise<R2ObjectMeta | R2Object | null>;
  put(
    key: string,
    value: ArrayBuffer | string,
    options?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ): Promise<unknown>;
}

export interface MetadataArtLocation {
  kind: "original" | "mirror";
  key: string;
  etag?: string;
}

interface DescriptionDbStatement {
  bind(...values: unknown[]): DescriptionDbStatement;
  run(): Promise<unknown>;
}

interface DescriptionDb {
  prepare(query: string): DescriptionDbStatement;
}

export async function getMetadataRuntime() {
  const { env, ctx } = await getCloudflareContext({ async: true });
  const bucket = (env as Record<string, unknown>).METADATA as R2Bucket | undefined;
  if (!bucket) throw new Error("METADATA R2 binding not available");
  return { bucket, ctx };
}

export async function getMetadataBucket(): Promise<R2Bucket> {
  return (await getMetadataRuntime()).bucket;
}

/** Keep D1's display copy in step with an owner-authorized metadata edit.
 *  Creation is intentionally not mirrored here: the fairminter row does not
 *  exist yet, so the API indexer's one-time worklist picks it up after the
 *  transaction appears on-chain. */
export async function updateIndexedDescription(asset: string, description: string): Promise<void> {
  const { env } = await getCloudflareContext({ async: true });
  const db = (env as Record<string, unknown>).DB as DescriptionDb | undefined;
  if (!db) return;
  const prose = description.replace(/\s+/g, " ").trim().slice(0, 2_000);
  await db
    .prepare(
      `UPDATE launches SET display_description = ?1
        WHERE asset = ?2 AND display_description IS NOT ?1`,
    )
    .bind(prose, asset)
    .run();
}

type CloudflareCacheStorage = CacheStorage & { default?: Cache };
const METADATA_CACHE_ORIGIN = "https://launchpad.me-bbe.workers.dev";

export function getMetadataEdgeCache(): Cache | null {
  const runtime = globalThis as typeof globalThis & { caches?: CloudflareCacheStorage };
  return runtime.caches?.default ?? null;
}

export function metadataCacheKey(pathname: string): Request {
  return new Request(`${METADATA_CACHE_ORIGIN}${pathname}`, { method: "GET" });
}

/**
 * Stored image bytes are replaceable at `i/<ASSET>`, so the public pathname
 * is not an immutable cache identity. R2's etag is: it changes on every put.
 *
 * Keep the version in the PATH of our private Cache API key. Apart from being
 * unambiguous, this avoids depending on query-string cache behavior configured
 * outside this Worker. An edit can leave the old entry behind harmlessly; no
 * request for the new etag can ever match it.
 *
 * The `_image-version` namespace replaced `_image-object` when the fill path
 * became version-validated ({@link readVersionedImage}). The older namespace
 * was filled by an unconditional GET issued after a separate ownership
 * lookup, so an edit landing between the two could file the replacement's
 * bytes under the previous etag — an entry nothing could ever evict. Those
 * entries age out on their own; nothing reads them any more.
 */
export function metadataImageCacheKey(asset: string, etag: string): Request {
  return metadataCacheKey(
    `/_image-version/${encodeURIComponent(asset.toUpperCase())}/${encodeURIComponent(etag)}`,
  );
}

/**
 * Does the client already hold the response this validator names?
 *
 * The image routes served no validator at all, so a browser whose five
 * minutes were up had no way to ask "still this one?" and downloaded every
 * card again: production showed zero conditional requests. An ETag built
 * from the R2 etag (which changes on every write) plus whatever else shaped
 * the bytes lets that visit cost a 304 and no body.
 */
export function clientHoldsVersion(request: Request, etag: string): boolean {
  const header = request.headers.get("if-none-match");
  if (!header) return false;
  return header
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === etag || tag === "*");
}

export function notModified(etag: string, cacheControl: string): Response {
  return new Response(null, {
    status: 304,
    headers: {
      etag,
      "cache-control": cacheControl,
      "access-control-allow-origin": "*",
    },
  });
}

/** One exact version of a stored image, from {@link readVersionedImage}. */
export interface VersionedImage {
  body: ReadableStream;
  /** As stored; null when the writer recorded none. Callers pick the default. */
  contentType: string | null;
  cacheStatus: "HIT" | "MISS";
}

/** The entry is keyed by etag, so the bytes cannot change under it. */
const VERSIONED_IMAGE_CACHE_CONTROL = "public, max-age=31536000, immutable";

/**
 * Read the bytes of exactly one object version, reusing them across requests.
 *
 * A miss is a conditional GET against the version itself, not a HEAD and then
 * a GET. Two calls can straddle an owner's edit; one call cannot, so what is
 * stored under an etag is always the body that carried it. R2 answers a failed
 * precondition with metadata and no body, which still counts as an object
 * that exists: an original whose version has moved on is not a reason to let
 * a mirror answer for it. Only an absent key lets the next candidate be tried,
 * which keeps the original-before-mirror precedence ownership resolution uses.
 *
 * Returns null when no candidate carries this version. The caller decides
 * whether that is a 404 or a reason to re-resolve.
 */
export async function readVersionedImage(
  bucket: R2Bucket,
  cache: Cache | null,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  asset: string,
  etag: string,
  keys: string[],
): Promise<VersionedImage | null> {
  const cacheKey = metadataImageCacheKey(asset, etag);
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached?.body) {
    return {
      body: cached.body,
      contentType: cached.headers.get("content-type"),
      cacheStatus: "HIT",
    };
  }

  let object: R2ObjectMeta | R2Object | null = null;
  for (const key of keys) {
    object = await bucket.get(key, { onlyIf: { etagMatches: etag } });
    if (object) break;
  }
  if (!object || !("body" in object)) return null;
  if (object.etag !== etag) {
    ctx.waitUntil(object.body.cancel().catch(() => undefined));
    return null;
  }

  const contentType = object.httpMetadata?.contentType ?? null;
  const [serve, store] = object.body.tee();
  if (cache) {
    const headers = new Headers({ "cache-control": VERSIONED_IMAGE_CACHE_CONTROL });
    if (contentType) headers.set("content-type", contentType);
    ctx.waitUntil(
      cache.put(cacheKey, new Response(store, { headers })).catch(() => undefined),
    );
  } else {
    ctx.waitUntil(store.cancel().catch(() => undefined));
  }
  return { body: serve, contentType, cacheStatus: "MISS" };
}

/** A path-versioned source for Cloudflare Image transformations. The etag is
 * deliberately a path segment, not a query parameter: cache rules are allowed
 * to ignore queries, but two object versions must never share a source URL. */
export function metadataImageSourceUrl(asset: string, etag: string): string {
  return `${METADATA_ORIGIN}/image-source/${encodeURIComponent(asset.toUpperCase())}/${encodeURIComponent(etag)}`;
}

const ART_LOCATION_TTL = 300;
const ART_LOCATION_KIND = "x-metadata-art-kind";
const ART_LOCATION_ETAG = "x-metadata-art-etag";

export function metadataArtLocationCacheKey(asset: string): Request {
  return metadataCacheKey(`/_art-location/${encodeURIComponent(asset.toUpperCase())}`);
}

/**
 * Drop a remembered location whose version the object no longer carries.
 *
 * The editor evicts this entry on the edge that handled the edit; every other
 * edge keeps its copy for up to five minutes. A version-validated read that
 * comes back empty is proof this edge is one of those, so forget the entry
 * now rather than serving the previous version's answer until it expires.
 */
export function forgetMetadataArtLocation(
  cache: Cache | null,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  asset: string,
): void {
  if (!cache) return;
  ctx.waitUntil(cache.delete(metadataArtLocationCacheKey(asset)).catch(() => false));
}

/**
 * Resolve whether launch art is our original, a mirrored copy, or absent.
 *
 * Asset chips and Telegram previews ask for the same missing assets repeatedly.
 * Without this short edge entry each request performs one or two R2 HEADs just
 * to rediscover the same answer. Five minutes matches the existing redirect
 * and mirror TTLs, while owner edits explicitly evict this key below.
 */
export async function resolveMetadataArtLocation(
  bucket: R2Bucket,
  cache: Cache | null,
  ctx: { waitUntil(promise: Promise<unknown>): void },
  asset: string,
): Promise<MetadataArtLocation | null> {
  const normalized = asset.toUpperCase();
  const cacheKey = metadataArtLocationCacheKey(normalized);
  const cached = await cache?.match(cacheKey).catch(() => undefined);
  if (cached) {
    const kind = cached.headers.get(ART_LOCATION_KIND);
    if (kind === "none") return null;
    if (kind === "original" || kind === "mirror") {
      const etag = cached.headers.get(ART_LOCATION_ETAG) ?? undefined;
      return {
        kind,
        key: `${kind === "original" ? "i" : "m"}/${normalized}`,
        ...(etag ? { etag } : {}),
      };
    }
  }

  const original = await bucket.head(`i/${normalized}`);
  const mirror = original ? null : await bucket.head(`m/${normalized}`);
  const stored = original ?? mirror;
  const kind = original ? "original" : mirror ? "mirror" : "none";
  if (cache) {
    const headers = new Headers({
      "cache-control": `public, max-age=${ART_LOCATION_TTL}`,
      [ART_LOCATION_KIND]: kind,
    });
    if (stored?.etag) headers.set(ART_LOCATION_ETAG, stored.etag);
    ctx.waitUntil(
      cache
        .put(cacheKey, new Response(null, { headers }))
        .catch(() => undefined),
    );
  }
  if (!stored || kind === "none") return null;
  return {
    kind,
    key: `${kind === "original" ? "i" : "m"}/${normalized}`,
    ...(stored.etag ? { etag: stored.etag } : {}),
  };
}

/**
 * Evict the edge-cached copies of a launch's metadata after an owner edits
 * it. Without this, "Saved. Cached pages may take a minute to refresh" was a
 * promise the cache never kept: the JSON and the image are served with a
 * one-year shared TTL on the assumption that they are written once, and the
 * editor is the one path that makes that false. Pass the same pathnames the
 * serving routes build their keys from.
 *
 * Best-effort by design — a failed delete leaves a stale edge entry that
 * expires on its own, which is not worth failing a completed write over.
 */
export async function purgeMetadataCache(pathnames: string[]): Promise<void> {
  const cache = getMetadataEdgeCache();
  if (!cache) return;
  const keys = pathnames.flatMap((pathname) => {
    const art = pathname.match(/^\/i\/([^/?]+)/);
    return art?.[1]
      ? [
          metadataCacheKey(pathname),
          metadataArtLocationCacheKey(decodeURIComponent(art[1])),
        ]
      : [metadataCacheKey(pathname)];
  });
  await Promise.all(
    keys.map((key) =>
      cache.delete(key).catch(() => false),
    ),
  );
}
