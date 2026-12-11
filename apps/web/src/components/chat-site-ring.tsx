"use client";

import { useMemo } from "react";
import { TokenImage } from "@/components/token-image";
import { FOCUS } from "@/components/ui/tokens";
import { useSiteRingOrder } from "@/hooks/use-site-ring";
import { useT } from "@/lib/i18n/client";

export interface CommunitySite {
  asset: string;
  name: string;
  host: string;
  href: string;
}

/**
 * Ecosystem websites linked from graduated XCP-69 launches. Default order
 * reflects current market cap; at runtime `useSiteRingOrder()` re-sorts them
 * live by graduated token market cap.
 */
export const COMMUNITY_SITES: readonly CommunitySite[] = [
  {
    asset: "HONDACIVIC",
    name: "HONDACIVIC Garage",
    host: "milliondollarbillboard.net",
    href: "https://milliondollarbillboard.net/garage",
  },
  {
    asset: "XCPETS",
    name: "XCPETS",
    host: "xcpets.fun",
    href: "https://xcpets.fun/",
  },
  {
    asset: "FAKEDIVIDEND",
    name: "Fake Dividend Inc.",
    host: "milliondollarbillboard.net",
    href: "https://milliondollarbillboard.net/inc",
  },
  {
    asset: "SEISMONSTER",
    name: "SEIS.MONSTER",
    host: "seis.monster",
    href: "https://seis.monster/xcp/",
  },
  {
    asset: "STOLEYERGIRL",
    name: "DJPEPE.WTF",
    host: "djpepe.wtf",
    href: "https://djpepe.wtf/",
  },
  {
    asset: "EVOLVEDPEPE",
    name: "PepeDust",
    host: "pepedust.com",
    href: "https://pepedust.com/",
  },
  {
    asset: "MEMENOME",
    name: "MEMENOME",
    host: "ankle.website",
    href: "https://genxsixnine.ankle.website/chopsavvs/memenome",
  },
];

export function sortCommunitySites(
  sites: readonly CommunitySite[],
  ranks: ReadonlyMap<string, number> | null,
): CommunitySite[] {
  if (!ranks || ranks.size === 0) return [...sites];
  return [...sites].sort((a, b) => {
    const ra = ranks.get(a.asset) ?? Number.MAX_SAFE_INTEGER;
    const rb = ranks.get(b.asset) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

/**
 * Indie-web site ring beneath the desktop chat panel: opreturn.art on top,
 * followed by compact 40px banners for community token sites ordered by each
 * token's live market cap.
 */
export function ChatSiteRing() {
  const t = useT();
  const ranks = useSiteRingOrder();
  const ordered = useMemo(() => sortCommunitySites(COMMUNITY_SITES, ranks), [ranks]);

  return (
    <div className="space-y-2">
      <a
        href="https://opreturn.art/"
        target="_blank"
        rel="noopener noreferrer"
        className={`group flex h-11 items-center justify-between gap-2.5 rounded-xl border border-gray-200 bg-white px-2.5 transition-colors hover:border-gray-300 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-gray-700 ${FOCUS}`}
      >
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            aria-hidden="true"
            className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-gray-50 text-sm dark:border-gray-800 dark:bg-gray-950"
          >
            🐐
          </span>
          <div className="min-w-0">
            <div className="truncate text-xs font-semibold leading-tight text-gray-900 dark:text-gray-100">
              opreturn.art
            </div>
            <div className="truncate text-[10px] leading-tight text-gray-500 dark:text-gray-400">
              {t("Trading Data")}
            </div>
          </div>
        </div>
        <span
          aria-hidden="true"
          className="shrink-0 text-[11px] text-gray-400 transition-colors group-hover:text-gray-700 dark:text-gray-500 dark:group-hover:text-gray-200"
        >
          ↗
        </span>
      </a>

      <div className="space-y-1.5">
        <div className="px-1 text-[10px] font-medium uppercase tracking-wider text-gray-400 dark:text-gray-500">
          {t("Community sites")}
        </div>
        {ordered.map((site) => (
          <a
            key={site.asset}
            href={site.href}
            target="_blank"
            rel="noopener noreferrer"
            data-site-ring-asset={site.asset}
            className={`group flex h-10 items-center justify-between gap-2.5 rounded-xl border border-gray-200 bg-white px-2.5 transition-colors hover:border-gray-300 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-gray-700 ${FOCUS}`}
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <TokenImage
                asset={site.asset}
                className="size-6 shrink-0 rounded-md border border-gray-100 object-cover dark:border-gray-800"
              />
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold leading-tight text-gray-900 dark:text-gray-100">
                  {site.name}
                </div>
                <div className="truncate text-[10px] leading-tight text-gray-500 dark:text-gray-400">
                  {site.host}
                </div>
              </div>
            </div>
            <span
              aria-hidden="true"
              className="shrink-0 text-[11px] text-gray-400 transition-colors group-hover:text-gray-700 dark:text-gray-500 dark:group-hover:text-gray-200"
            >
              ↗
            </span>
          </a>
        ))}
      </div>
    </div>
  );
}
