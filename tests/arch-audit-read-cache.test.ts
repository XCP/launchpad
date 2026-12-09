import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiReplayDb } from "./helpers/api-replay-db";

const NOW = Date.parse("2026-12-08T14:00:00Z");

describe("arch audit: /v2/mempool safety, /v2/prices, /v2/minters rollup, and edgeCache canonicalization", () => {
  let database: ReturnType<typeof apiReplayDb>;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    database = apiReplayDb();
  });

  afterEach(() => {
    database.raw.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubEdgeCache() {
    const entries = new Map<string, Response>();
    const put = vi.fn(async (req: Request, res: Response) => {
      entries.set(req.url, res.clone());
    });
    const match = vi.fn(async (req: Request) => entries.get(req.url)?.clone());
    vi.stubGlobal("caches", { default: { match, put } });
    const pending: Promise<unknown>[] = [];
    const executionCtx = {
      waitUntil(p: Promise<unknown>) {
        pending.push(p);
      },
      passThroughOnException() {},
    } as ExecutionContext;
    return { entries, put, match, executionCtx, flush: () => Promise.all(pending.splice(0)) };
  }

  it("returns 503 no-store on /v2/mempool and never edge-caches empty dispenses on upstream failure", async () => {
    const cache = stubEdgeCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.includes("/mempool/events/DISPENSE")) {
          return new Response("upstream busy", { status: 503 });
        }
        return Response.json({ result: [] });
      }),
    );

    const { launchesRoute } = await import("#api/read/launches");
    const res = await launchesRoute.fetch(
      new Request("https://api.xcp.fun/v2/mempool"),
      { DB: database.db } as never,
      cache.executionCtx,
    );
    await cache.flush();

    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("isolates /v2/mempool from cron cooldown so pending dispenses stay live", async () => {
    const cache = stubEdgeCache();
    const { recordCounterpartyCooldown } = await import("#api/integrations/cooldown");
    recordCounterpartyCooldown("600");

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.includes("/mempool/events/DISPENSE")) {
          return Response.json({
            result: [{ params: { dispenser_tx_hash: "d".repeat(64), dispense_quantity: 100000000 } }],
          });
        }
        return Response.json({ result: [] });
      }),
    );

    const { launchesRoute } = await import("#api/read/launches");
    const res = await launchesRoute.fetch(
      new Request("https://api.xcp.fun/v2/mempool"),
      { DB: database.db } as never,
      cache.executionCtx,
    );
    await cache.flush();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { dispenses: unknown[] } };
    expect(body.result.dispenses).toHaveLength(1);
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("does not edge-cache /v2/mempool when an optional feed fails", async () => {
    const cache = stubEdgeCache();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.includes("/mempool/events/OPEN_ORDER")) {
          return new Response("error", { status: 502 });
        }
        return Response.json({ result: [] });
      }),
    );

    const { launchesRoute } = await import("#api/read/launches");
    const res = await launchesRoute.fetch(
      new Request("https://api.xcp.fun/v2/mempool"),
      { DB: database.db } as never,
      cache.executionCtx,
    );
    await cache.flush();

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("serves consolidated dispenser-adjusted /v2/prices (60s edge cache) and returns 503 on outage", async () => {
    const cache = stubEdgeCache();
    let failAll = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (failAll) return new Response("down", { status: 503 });
        if (input.includes("api.xcp.io/v2/price")) {
          return Response.json({
            result: {
              btc: { usd: 80_000 },
              xcp: { usd: 2, day: "2026-12-08" },
              history: [
                { day: "2026-11-08", usd: 1, btc: 40_000 },
                { day: "2026-12-07", usd: 1.5, btc: 70_000 },
              ],
            },
          });
        }
        if (input.includes("/assets/XCP/dispensers")) {
          return Response.json({
            result: [
              {
                tx_hash: "disp1",
                give_quantity: 100_000_000,
                give_remaining: 100_000_000,
                satoshirate: 1_000,
              },
            ],
          });
        }
        if (input.includes("/mempool/events/DISPENSE")) {
          return Response.json({ result: [] });
        }
        throw new Error(`unexpected fetch ${input}`);
      }),
    );

    const { pricesRoute } = await import("#api/read/prices");
    const ok = await pricesRoute.fetch(
      new Request("https://api.xcp.fun/v2/prices?utm_source=noise"),
      {} as never,
      cache.executionCtx,
    );
    await cache.flush();

    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("public, max-age=60, stale-while-revalidate=60");
    expect(await ok.json()).toEqual({
      result: {
        btc: 80_000,
        xcp: 0.8,
        btc_usd_30d_ago: 40_000,
        xcp_usd_30d_ago: 1,
        xcp_usd_day_ago: 1.5,
      },
    });
    expect(cache.entries.has("https://api.xcp.fun/v2/prices")).toBe(true);

    // Outage returns 503 no-store (never cached).
    cache.entries.clear();
    cache.put.mockClear();
    failAll = true;
    const down = await pricesRoute.fetch(
      new Request("https://api.xcp.fun/v2/prices"),
      {} as never,
      cache.executionCtx,
    );
    await cache.flush();
    expect(down.status).toBe(503);
    expect(down.headers.get("cache-control")).toBe("no-store");
    expect(cache.put).not.toHaveBeenCalled();
  });

  it("backs /v2/minters with reward_accounts rollup when built and falls back when unbuilt", async () => {
    const raw = database.raw;
    raw.exec(`
      INSERT INTO launches (
        tx_hash, tx_index, asset, source, divisible, start_block, end_block,
        price, quantity_by_price, hard_cap, soft_cap, max_mint_per_tx,
        premint_quantity, burn_payment, lock_quantity, lock_description,
        conforming, status, phase, current_deadline_block, seen_at_block, updated_at
      ) VALUES ('l1', 1, 'COIN1', '1Creator', 1, 100, 1100, '1', '1', '100', '69', '10', '0', 0, 1, 1, 1, 'open', 'minting', 1100, 100, 1);
      INSERT INTO launch_mints (tx_hash, launch_tx, block_index, tx_index, source, earn_quantity, paid_quantity)
      VALUES ('m1', 'l1', 101, 1, '1Alice', '100', '500'),
             ('m2', 'l1', 102, 2, '1Alice', '100', '500'),
             ('m3', 'l1', 103, 3, '1Bob', '100', '1000');
    `);

    const { minterEarnings } = await import("#api/queries/launches");
    const { refreshRewardAccounts } = await import("#api/indexer/reward-rollup");

    // Unbuilt rollup falls back to live CTE.
    const live = await minterEarnings(database.db, 25);
    expect(live).toEqual([
      { source: "1Alice", mints: 2, launches: 1, paid: "1000" },
      { source: "1Bob", mints: 1, launches: 1, paid: "1000" },
    ]);

    // Build rollup, then confirm minterEarnings reads reward_accounts without touching launch_mints.
    await refreshRewardAccounts(database.db);
    const prepareSpy = vi.spyOn(database.db, "prepare");
    const rolled = await minterEarnings(database.db, 25);
    expect(rolled).toEqual(live);
    expect(prepareSpy.mock.calls.some(([sql]) => sql.includes("launch_mints"))).toBe(false);
    expect(prepareSpy.mock.calls.some(([sql]) => sql.includes("reward_accounts"))).toBe(true);
  });

  it("canonicalizes edgeCache keys, buckets /v2/stats height, and preserves Base58 address case", async () => {
    const { canonicalReadCacheKey } = await import("#api/read/respond");

    // Drops unknown params, sorts known params, normalizes host.
    expect(
      canonicalReadCacheKey("https://launchpad-api.workers.dev/v2/launches?sort=newest&phase=minting&utm_source=x&tip=999999").url,
    ).toBe("https://api.xcp.fun/v2/launches?phase=minting&sort=newest");

    // Keeps `tip` only for sort=pace.
    expect(
      canonicalReadCacheKey("https://api.xcp.fun/v2/launches?phase=minting&sort=pace&tip=965000&fbclid=1").url,
    ).toBe("https://api.xcp.fun/v2/launches?phase=minting&sort=pace&tip=965000");

    // Buckets /v2/stats?height= per 144 blocks and ignores height when activity=1.
    expect(canonicalReadCacheKey("https://api.xcp.fun/v2/stats?height=965000").url).toBe(
      canonicalReadCacheKey("https://api.xcp.fun/v2/stats?height=965010").url,
    );
    expect(canonicalReadCacheKey("https://api.xcp.fun/v2/stats?activity=1&height=965000").url).toBe(
      "https://api.xcp.fun/v2/stats?activity=1",
    );

    // Uppercases :asset while preserving Base58 :source case.
    expect(canonicalReadCacheKey("https://api.xcp.fun/v2/launches/pepe?junk=1").url).toBe(
      "https://api.xcp.fun/v2/launches/PEPE",
    );
    expect(
      canonicalReadCacheKey("https://api.xcp.fun/v2/mints/by/1AbCdEfGhIjKlMnOpQrStUvWxYz?limit=50&foo=bar").url,
    ).toBe("https://api.xcp.fun/v2/mints/by/1AbCdEfGhIjKlMnOpQrStUvWxYz?limit=50");
  });
});
