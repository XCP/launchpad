"use client";

import { useMemo } from "react";
import useSWR from "swr";
import { fetchLaunchPage } from "@/lib/api/launchpad-api";

const SITE_RING_KEY = "site-ring:graduated";
const REFRESH_MS = 5 * 60_000;

/**
 * Live market-cap rank order for graduated launches, backed by the same
 * edge-cached /v2/launches page the homepage reads. Returns `asset -> rank`
 * (0 = highest market cap), or null before the first response arrives.
 */
export function useSiteRingOrder(): ReadonlyMap<string, number> | null {
  const { data } = useSWR(
    SITE_RING_KEY,
    () => fetchLaunchPage("graduated", undefined, 50, 0),
    {
      revalidateOnFocus: false,
      refreshInterval: REFRESH_MS,
      dedupingInterval: 60_000,
    },
  );
  return useMemo(() => {
    if (!data?.rows?.length) return null;
    const ranks = new Map<string, number>();
    data.rows.forEach((row, index) => {
      const asset = row.fm?.asset;
      if (asset && !ranks.has(asset)) ranks.set(asset, index);
    });
    return ranks;
  }, [data]);
}
