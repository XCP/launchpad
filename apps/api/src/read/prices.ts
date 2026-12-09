import { fetchMarketPrices } from "#api/integrations/price";
import { J, router } from "#api/read/respond";

export const pricesRoute = router();

/**
 * Consolidated BTC/USD + dispenser-adjusted XCP/USD mark and reference closes.
 *
 * Served behind the colo edge cache (60s) so SSR pages across all 11 locales
 * and browser tabs share one tiny JSON response instead of fanning out 3
 * upstream requests (including the ~500 KB api.xcp.io/v2/price payload and
 * 10s-revalidated mempool dispenses) per render/tab.
 *
 * Returns 503 no-store if both spots fail so transient upstream outages are
 * never edge-cached as null prices.
 */
pricesRoute.get("/v2/prices", async (c) => {
  const result = await fetchMarketPrices();
  if (result.btc === null && result.xcp === null) {
    return c.json(
      { error: "prices unavailable" },
      503,
      {
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    );
  }
  return J(c, { result }, 60);
});
