"use client";

import { useMemo, useState } from "react";
import { TokenImage } from "@/components/token-image";
import { FOCUS } from "@/components/ui/tokens";
import { useSiteRingOrder } from "@/hooks/use-site-ring";
import { useT } from "@/lib/i18n/client";
import { useNumbers } from "@/lib/i18n/numbers";

export interface CommunitySite {
  asset: string;
  name: string;
  host: string;
  href: string;
  description: string;
}

const INITIAL_VISIBLE = 4;

/**
 * Verified ecosystem websites linked from graduated XCP-69 launches. Default
 * order reflects current market cap; on the homepage `useSiteRingOrder()`
 * re-sorts them live by graduated token market cap.
 */
export const COMMUNITY_SITES: readonly CommunitySite[] = [
  {
    asset: "HONDACIVIC",
    name: "HONDACIVIC Garage",
    host: "milliondollarbillboard.net/garage",
    href: "https://milliondollarbillboard.net/garage",
    description: "Burn HONDACIVIC to build your Civic and race every Bitcoin day on the block hash.",
  },
  {
    asset: "XCPETS",
    name: "XCPETS",
    host: "xcpets.fun",
    href: "https://xcpets.fun/",
    description: "Burn-to-play 8-bit pixel pets on Counterparty rolled from Bitcoin block hashes.",
  },
  {
    asset: "FAKEDIVIDEND",
    name: "FAKEDIVIDEND Inc.",
    host: "milliondollarbillboard.net/inc",
    href: "https://milliondollarbillboard.net/inc",
    description: "A real dividend on Bitcoin every quarter — the dividend is fake. Every holder gets a title.",
  },
  {
    asset: "SEISMONSTER",
    name: "SEIS.MONSTER",
    host: "seis.monster/xcp",
    href: "https://seis.monster/xcp/",
    description: "Kinetic ASCII & seismic data musification driven by live USGS earthquake feeds.",
  },
  {
    asset: "STOLEYERGIRL",
    name: "DJPEPE.WTF",
    host: "djpepe.wtf",
    href: "https://djpepe.wtf/",
    description: "Official meme archive, asset market, and community hub for DJPEPE on Counterparty.",
  },
  {
    asset: "EVOLVEDPEPE",
    name: "PepeDust",
    host: "pepedust.com",
    href: "https://pepedust.com/",
    description: "The PepeDust gallery & official store — collections, timeline, and live dispensers.",
  },
  {
    asset: "MEMENOME",
    name: "MEMENOME",
    host: "genxsixnine.ankle.website",
    href: "https://genxsixnine.ankle.website/chopsavvs/memenome",
    description: "Memecoin genetics — every fairmint wallet generates a unique animated organism.",
  },
];

export function findCommunitySite(asset: string | null | undefined): CommunitySite | null {
  if (!asset) return null;
  const upper = asset.toUpperCase();
  return COMMUNITY_SITES.find((site) => site.asset === upper) ?? null;
}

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

function EcosystemSiteCard({
  href,
  title,
  subtitle,
  description,
  asset,
  emoji,
}: {
  href: string;
  title: string;
  subtitle: string;
  description: string;
  asset?: string;
  emoji?: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      data-site-ring-asset={asset ?? "OPRETURN"}
      className={`group flex flex-col justify-between gap-2.5 rounded-2xl border border-gray-200 bg-white p-3.5 transition-colors hover:border-gray-300 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-gray-700 ${FOCUS}`}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {asset ? (
            <TokenImage
              asset={asset}
              className="size-9 shrink-0 rounded-lg border border-gray-200 object-cover dark:border-gray-800"
            />
          ) : (
            <span
              aria-hidden="true"
              className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-gray-50 text-base dark:border-gray-800 dark:bg-gray-950"
            >
              {emoji ?? "🐐"}
            </span>
          )}
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold leading-tight text-gray-900 dark:text-gray-100">
              {title}
            </div>
            <div className="truncate text-[11px] text-gray-500 dark:text-gray-400">
              {subtitle}
            </div>
          </div>
        </div>
        <span
          aria-hidden="true"
          className="shrink-0 text-xs text-gray-400 transition-colors group-hover:text-gray-700 dark:text-gray-500 dark:group-hover:text-gray-200"
        >
          ↗
        </span>
      </div>
      <p className="line-clamp-2 text-xs leading-snug text-gray-600 dark:text-gray-400">
        {description}
      </p>
    </a>
  );
}

/**
 * Contextual cards beneath desktop chat on token pages: always shows
 * opreturn.art first, plus the token's own community site below it when one
 * exists (1–2 cards total, no full list).
 */
export function TokenSidebarCards({ asset }: { asset?: string }) {
  const t = useT();
  const site = findCommunitySite(asset);

  return (
    <div className="space-y-2.5">
      <EcosystemSiteCard
        href="https://opreturn.art/"
        title="opreturn.art"
        subtitle={t("Trading Data")}
        description={t("Order books, pool depth & live XCP-69 trade tapes")}
        emoji="🐐"
      />
      {site && (
        <EcosystemSiteCard
          href={site.href}
          title={site.name}
          subtitle={site.host}
          description={site.description}
          asset={site.asset}
        />
      )}
    </div>
  );
}

/**
 * Unified stack of ecosystem cards beneath homepage desktop chat: opreturn.art
 * first, followed by community token sites ordered live by graduated market
 * cap. Shows 4 cards by default with a toggle to reveal all sites.
 */
export function ChatSiteRing() {
  const t = useT();
  const num = useNumbers();
  const ranks = useSiteRingOrder();
  const [expanded, setExpanded] = useState(false);

  const ordered = useMemo(() => sortCommunitySites(COMMUNITY_SITES, ranks), [ranks]);
  const totalCount = 1 + ordered.length;
  const visibleSites = expanded ? ordered : ordered.slice(0, INITIAL_VISIBLE - 1);

  return (
    <div className="space-y-2.5">
      <EcosystemSiteCard
        href="https://opreturn.art/"
        title="opreturn.art"
        subtitle={t("Trading Data")}
        description={t("Order books, pool depth & live XCP-69 trade tapes")}
        emoji="🐐"
      />
      {visibleSites.map((site) => (
        <EcosystemSiteCard
          key={site.asset}
          href={site.href}
          title={site.name}
          subtitle={site.host}
          description={site.description}
          asset={site.asset}
        />
      ))}
      {ordered.length > INITIAL_VISIBLE - 1 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className={`flex h-9 w-full items-center justify-center rounded-xl border border-gray-200 bg-white text-xs font-medium text-gray-600 transition-colors hover:border-gray-300 hover:text-gray-900 dark:border-gray-800 dark:bg-gray-900 dark:text-gray-300 dark:hover:border-gray-700 dark:hover:text-gray-100 ${FOCUS}`}
        >
          {expanded
            ? t("Show fewer")
            : t("Show all {n} sites", { n: num.commas(totalCount) })}
        </button>
      )}
    </div>
  );
}
