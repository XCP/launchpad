import { defineCloudflareConfig } from "@opennextjs/cloudflare";
import r2IncrementalCache from "@opennextjs/cloudflare/overrides/incremental-cache/r2-incremental-cache";
import { withRegionalCache } from "@opennextjs/cloudflare/overrides/incremental-cache/regional-cache";
import doQueue from "@opennextjs/cloudflare/overrides/queue/do-queue";
import queueCache from "@opennextjs/cloudflare/overrides/queue/queue-cache";
import type {
  CacheEntryType,
  CacheValue,
  IncrementalCache,
  WithLastModified,
} from "@opennextjs/aws/types/overrides.js";

/**
 * R2-backed incremental cache fronted by the colo's regional Cache API.
 *
 * - Skips R2 for Next's data cache (`cacheType === "fetch"`): server reads go
 *   through `LAUNCHPAD_API`, which already caches at Cloudflare's edge for $0.
 * - Reports young on-demand ISR renders as fresh on cold isolates using the
 *   stored `value.revalidate` so cold isolates don't fall back to 1s staleness.
 */
const store = withRegionalCache(r2IncrementalCache, { mode: "short-lived" });

const incrementalCache: IncrementalCache = {
  name: r2IncrementalCache.name,
  async get<CacheType extends CacheEntryType = "cache">(
    key: string,
    cacheType?: CacheType,
  ): Promise<WithLastModified<CacheValue<CacheType>> | null> {
    if (cacheType === "fetch") return null;
    const entry = await store.get(key, cacheType);
    if (!entry?.value || entry.lastModified === undefined) return entry;
    const revalidate = entry.value.revalidate;
    if (typeof revalidate !== "number" || revalidate <= 0) return entry;
    const now = Date.now();
    return now - entry.lastModified < revalidate * 1000 ? { ...entry, lastModified: now } : entry;
  },
  set: async (key, value, cacheType) => {
    if (cacheType === "fetch") return;
    await store.set(key, value, cacheType);
  },
  delete: (key) => store.delete(key),
};

export default defineCloudflareConfig({
  incrementalCache,
  queue: queueCache(doQueue, { regionalCacheTtlSec: 30, waitForQueueAck: true }),
});
