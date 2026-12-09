import { bestAskUsd } from "@launchpad/xcp69/dispenser-price";
import {
  fetchPendingXcpDispenses,
  fetchPendingXcpDispensesPublic,
  fetchXcpDispensers,
  fetchXcpDispensersPublic,
} from "#api/integrations/counterparty";

const PRICE_URL = "https://api.xcp.io/v2/price";

export interface DailyXcpUsd {
  day: string;
  usd: number;
}

export interface MarketPrices {
  btc: number | null;
  xcp: number | null;
  btc_usd_30d_ago: number | null;
  xcp_usd_30d_ago: number | null;
  xcp_usd_day_ago: number | null;
}

interface TickerSnapshot {
  xcp: number | null;
  btc: number | null;
  btcUsd30dAgo: number | null;
  xcpUsd30dAgo: number | null;
  xcpUsdDayAgo: number | null;
}

const EMPTY_TICKER: TickerSnapshot = {
  xcp: null,
  btc: null,
  btcUsd30dAgo: null,
  xcpUsd30dAgo: null,
  xcpUsdDayAgo: null,
};

/**
 * The explorer's aggregate feed. One request for both legs and historical
 * reference dates: BTC/USD converts a dispenser's sats into dollars, and the
 * explorer's own XCP mark is the fallback for when the book cannot price.
 */
async function fetchTicker(): Promise<TickerSnapshot> {
  try {
    const res = await fetch(PRICE_URL, {
      signal: AbortSignal.timeout(6_000),
      cf: { cacheTtl: 600, cacheEverything: true },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { ...EMPTY_TICKER };
    }
    const body = (await res.json()) as {
      result?: {
        xcp?: { usd?: unknown; day?: unknown };
        btc?: { usd?: unknown };
        history?: unknown[];
      };
    };
    const result = body.result;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
    const xcpDay = typeof result?.xcp?.day === "string" ? result.xcp.day : null;
    const xcpDayMs = xcpDay ? Date.parse(`${xcpDay}T00:00:00Z`) : NaN;
    const history: unknown[] | null = Array.isArray(result?.history) ? result.history : null;

    const rowDaysAgo = (days: number): { btc?: unknown; usd?: unknown } | null => {
      if (!history || !Number.isFinite(xcpDayMs)) return null;
      const target = new Date(xcpDayMs - days * 86_400_000).toISOString().slice(0, 10);
      for (let i = history.length - 1; i >= 0; i--) {
        const row = history[i];
        if (
          typeof row === "object" &&
          row !== null &&
          typeof (row as { day?: unknown }).day === "string" &&
          (row as { day: string }).day <= target &&
          num((row as { usd?: unknown }).usd) !== null
        ) {
          return row as { btc?: unknown; usd?: unknown };
        }
      }
      return null;
    };

    const monthAgoRow = rowDaysAgo(30);
    const dayAgoRow = rowDaysAgo(1);
    return {
      xcp: num(result?.xcp?.usd),
      btc: num(result?.btc?.usd),
      btcUsd30dAgo: num(monthAgoRow?.btc),
      xcpUsd30dAgo: num(monthAgoRow?.usd),
      xcpUsdDayAgo: num(dayAgoRow?.usd),
    };
  } catch {
    return { ...EMPTY_TICKER };
  }
}

/**
 * Consolidated market price snapshot for `GET /v2/prices` (edge-cached 60s).
 * Uses cron-isolated public Counterparty reads so indexer throttling cannot
 * suppress live dispenser pricing.
 */
export async function fetchMarketPrices(): Promise<MarketPrices> {
  const [ticker, dispensers, pending] = await Promise.all([
    fetchTicker(),
    fetchXcpDispensersPublic(),
    fetchPendingXcpDispensesPublic(),
  ]);
  return {
    btc: ticker.btc,
    xcp: bestAskUsd(dispensers, ticker.btc, pending) ?? ticker.xcp,
    btc_usd_30d_ago: ticker.btcUsd30dAgo,
    xcp_usd_30d_ago: ticker.xcpUsd30dAgo,
    xcp_usd_day_ago: ticker.xcpUsdDayAgo,
  };
}

/**
 * Decorative current XCP/USD context for Telegram trade totals.
 *
 * The cheapest vendable dispenser ask converted at BTC/USD — the same mark the
 * site prints, off the same shared predicate (`@launchpad/xcp69/dispenser-price`,
 * which carries the argument for why the ask and not the explorer's ticker).
 * An alert quoting a market cap a third below the one the /ASSET page shows
 * for the same launch is the inconsistency this exists to avoid. Falls back to
 * the explorer mark when the book is empty or BTC/USD is unavailable.
 *
 * Called only when a batch actually contains a new trade, once for the whole
 * batch. A quote failure must never hold up or suppress an on-chain alert, so
 * both legs swallow their own errors and null just drops the dollar figure.
 */
export async function fetchXcpUsd(): Promise<number | null> {
  const [ticker, dispensers, pending] = await Promise.all([
    fetchTicker(),
    fetchXcpDispensers(),
    fetchPendingXcpDispenses(),
  ]);
  return bestAskUsd(dispensers, ticker.btc, pending) ?? ticker.xcp;
}

/** Historical XCP/USD calendar for the one-time graduation-price backfill.
 * This is deliberately not part of the normal index loop: callers first
 * prove at least one launch is missing its baseline, so an empty worklist
 * performs no HTTP request and no JSON parse. */
export async function fetchXcpUsdHistory(): Promise<DailyXcpUsd[]> {
  try {
    const res = await fetch(PRICE_URL, {
      signal: AbortSignal.timeout(6_000),
      cf: { cacheTtl: 900, cacheEverything: true },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return [];
    }
    const body = (await res.json()) as {
      result?: { history?: { day?: unknown; usd?: unknown }[] };
    };
    return (body.result?.history ?? [])
      .filter(
        (row): row is { day: string; usd: number } =>
          typeof row.day === "string" &&
          typeof row.usd === "number" &&
          Number.isFinite(row.usd) &&
          row.usd > 0,
      )
      .map((row) => ({ day: row.day, usd: row.usd }));
  } catch {
    return [];
  }
}

/** Last known daily rate at or before a Unix timestamp. The explorer's
 * calendar is chronological, but choosing explicitly makes the result stable
 * if a day is absent rather than borrowing a future price. */
export function historicalXcpUsdAt(
  history: DailyXcpUsd[],
  unixSeconds: number,
): number | null {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return null;
  const day = new Date(unixSeconds * 1000).toISOString().slice(0, 10);
  let found: number | null = null;
  for (const row of history) {
    if (row.day <= day) found = row.usd;
    else break;
  }
  return found;
}
