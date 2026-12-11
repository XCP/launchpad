"use client";

import { useState } from "react";
import useSWR from "swr";
import { HeroTokenImage, TokenImage } from "@/components/token-image";
import { Dialog } from "@/components/ui/dialog";
import { fetchBlockTimestamp } from "@/lib/api/explorer";

import { SOCIAL_ICONS } from "@/app/[lang]/[asset]/_components/launch-metadata";
import { FOCUS } from "@/components/ui/tokens";
import { timeAgo, monthYear } from "@/lib/chain-time";
import { useLocale, useT } from "@/lib/i18n/client";
import { msg } from "@/lib/i18n/t";
import { LazyLink } from "@/components/lazy-link";
import { PHASE_PATHS } from "@/lib/launch-directory";
import type { LaunchPhase } from "@/lib/xcp69";

export function ShareButton({
  asset,
  headline,
  subline,
}: {
  asset: string;
  headline: string;
  subline: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const url = `https://xcp.fun/${asset}`;
  const text = t("{asset}: {headline} on xcp.fun", { asset, headline });

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`flex h-8 items-center gap-1.5 rounded-full border border-purple-200 dark:border-purple-800 bg-purple-50 dark:bg-purple-950/40 px-3 text-[11px] font-medium text-purple-600 dark:text-purple-400 transition-colors hover:border-purple-600 hover:bg-purple-600 hover:text-white ${FOCUS}`}
      >
        <svg viewBox="0 0 24 24" className="size-3 fill-current">
          <path d="M18 16.08a2.9 2.9 0 0 0-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.5.47 1.17.77 1.91.77a2.8 2.8 0 1 0-2.8-2.8c0 .24.04.47.09.7L8.11 9.97A2.8 2.8 0 0 0 3.4 12a2.8 2.8 0 0 0 4.71 2.03l7.12 4.16c-.05.21-.08.43-.08.65a2.73 2.73 0 1 0 2.85-2.76Z" />
        </svg>
        {t("Share")}
      </button>

      <Dialog open={open} onOpenChange={setOpen} title={t("Share this launch")}>
        <div className="px-2 pb-2">
          <p className="mb-3 text-xs text-gray-500 dark:text-gray-400">
            {t("Copy the link, or post it straight to X.")}
          </p>

          {/* What the link looks like when it unfurls. */}
          <div className="flex items-center gap-3 rounded-2xl border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/60 p-3">
            <TokenImage
              asset={asset}
              large
              className="size-16 shrink-0 rounded-xl bg-gray-100 dark:bg-gray-800 object-cover"
            />
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-gray-900 dark:text-gray-100">
                {asset}
              </div>
              <div className="truncate text-xs text-gray-600 dark:text-gray-400">{headline}</div>
              <div className="mt-0.5 truncate text-[11px] text-gray-400 dark:text-gray-500">
                {subline}
              </div>
              <div className="mt-0.5 truncate text-[10px] text-gray-400 dark:text-gray-500">
                xcp.fun/{asset}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(url).then(
                () => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1800);
                },
                () => {},
              );
            }}
            className={`mt-3 flex w-full items-center justify-center gap-2 rounded-2xl bg-purple-600 px-5 py-3.5 font-medium text-white transition-all hover:bg-purple-500 active:scale-[0.99] ${FOCUS}`}
          >
            {copied ? t("Link copied") : t("Copy link")}
          </button>
          <a
            href={`https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(url)}`}
            target="_blank"
            rel="noreferrer"
            className={`mt-2 flex w-full items-center justify-center gap-2 rounded-2xl bg-gray-900 dark:bg-gray-100 px-5 py-3.5 font-medium text-white dark:text-gray-900 transition-all hover:bg-gray-700 dark:hover:bg-gray-300 active:scale-[0.99] ${FOCUS}`}
          >
            <svg viewBox="0 0 24 24" className="size-3.5 fill-current">
              <path d={SOCIAL_ICONS.twitter!.path} />
            </svg>
            {t("Share on X")}
          </a>
        </div>
      </Dialog>
    </>
  );
}

/* ---------- launch status + age ---------- */

const STATUS_STYLES: Record<string, { label: string; className: string }> = {
  scheduled: {
    label: msg("Scheduled"),
    className: "border-blue-200 dark:border-blue-800 bg-blue-50 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300",
  },
  minting: {
    label: msg("Minting"),
    className: "border-green-200 dark:border-green-800 bg-green-50 dark:bg-green-950/40 text-green-700 dark:text-green-400",
  },
  graduated: {
    label: msg("Graduated"),
    className: "border-purple-200 dark:border-purple-800 bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300",
  },
  // Gray, not amber or red: this one isn't a warning or a loss to flag,
  // it's just over — every participant got their XCP back.
  refunded: {
    label: msg("💀 RIP"),
    className: "border-gray-200 dark:border-gray-800 bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400",
  },
};

const MINTED_OUT = {
  label: msg("Minted out"),
  className: "border-gray-200 dark:border-gray-800 bg-gray-100 dark:bg-gray-800 text-gray-600 dark:text-gray-400",
};

/** Lifecycle pill beside the asset name - the first thing a visitor needs:
 *  can I act now, is it coming, or is it over? */
export function StatusPill({
  phase,
  hasPool,
}: {
  phase: LaunchPhase;
  hasPool: boolean;
}) {
  const t = useT();
  // A classic fairminter that sold out has no pool to graduate into; calling
  // that "graduated" would overstate it.
  const style =
    (phase === "graduated" && !hasPool ? null : STATUS_STYLES[phase]) ??
    MINTED_OUT;
  const className = `rounded-full border px-2 py-0.5 text-[11px] font-medium ${style.className}`;
  const content = (
    <>
      {t(style.label)}
      {/* A sale in progress should look like it's in progress. */}
      {phase === "minting" && (
        <span aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <span
              key={i}
              className="animate-pulse motion-reduce:animate-none"
              style={{ animationDelay: `${i * 250}ms` }}
            >
              .
            </span>
          ))}
        </span>
      )}
    </>
  );
  return style === MINTED_OUT
    ? <span className={className}>{content}</span>
    : <LazyLink href={PHASE_PATHS[phase]} className={`${className} transition-opacity hover:opacity-75 ${FOCUS}`}>{content}</LazyLink>;
}

/** How long ago the launch itself was announced, linked to the fairminter
 *  transaction. Pairs with the issuer address: who, and when. */
export function AnnouncedAgo({
  blockIndex,
  txHash,
}: {
  blockIndex: number;
  txHash: string;
}) {
  const t = useT();
  const unconfirmed = blockIndex >= 9_999_999;
  const { data: at } = useSWR(
    unconfirmed ? null : ["block-time", blockIndex],
    () => fetchBlockTimestamp(blockIndex),
    { revalidateOnFocus: false },
  );
  if (!unconfirmed && !at) return null;
  return (
    <a
      href={`https://xcp.io/tx/${txHash}`}
      target="_blank"
      rel="noreferrer"
      className="ml-2 text-[13px] text-gray-400 dark:text-gray-500 underline-offset-2 hover:underline"
    >
      {unconfirmed ? t("unconfirmed") : timeAgo(at!, t)}
    </a>
  );
}

/** Relative time since a block, for facts with no single transaction to
 *  point at the way an announcement has — a refund settles as a ledger
 *  event inside the deadline block, not a transaction of its own. */
export function BlockAgo({ blockIndex }: { blockIndex: number }) {
  const t = useT();
  const { data: at } = useSWR(
    ["block-time", blockIndex],
    () => fetchBlockTimestamp(blockIndex),
    { revalidateOnFocus: false },
  );
  return <>{at ? timeAgo(at, t) : "—"}</>;
}

/** "Aug 2026" for a block — a calendar fact, not a relative one, for a
 *  headline that reads as a record rather than a live countdown. */
export function BlockMonthYear({ blockIndex }: { blockIndex: number }) {
  const locale = useLocale();
  const { data: at } = useSWR(
    ["block-time", blockIndex],
    () => fetchBlockTimestamp(blockIndex),
    { revalidateOnFocus: false },
  );
  return <>{at ? monthYear(at, locale) : "—"}</>;
}

/* ---------- artwork ---------- */

/**
 * The poster art: the card's own art panel on a phone, a compact identity
 * square above `sm`, full-size in a dialog on click. The shared Dialog brings
 * focus trapping, Escape, and scroll lock.
 *
 * A launch link posted somewhere gets opened on a phone, and the art is the
 * whole first impression — so at mobile widths it stops being a picture
 * sitting inside the card's padding and becomes the top OF the card, exactly
 * the way the launch cards on the homepage read. Not viewport-wide: the card
 * keeps its own margins, and the art fills it to the border.
 *
 * COUPLED to the card's mobile `p-6`: the negative margins cancel that
 * padding, and the top radius matches the card's `rounded-3xl` so the corners
 * sit on top of the border rather than inside it. If the card's padding or
 * radius changes, these change with it.
 */
export function ArtLightbox({ asset }: { asset: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={t("View {asset} artwork full size", { asset })}
        className={`group -mx-6 -mt-6 w-[calc(100%+3rem)] shrink-0 cursor-zoom-in overflow-hidden rounded-t-3xl sm:mx-0 sm:mt-0 sm:w-auto sm:rounded-2xl ${FOCUS}`}
      >
        <HeroTokenImage
          asset={asset}
          className={`aspect-square w-full rounded-t-3xl bg-gray-100 dark:bg-gray-800 object-cover transition-transform sm:aspect-auto sm:size-[5.5rem] sm:w-auto sm:rounded-2xl sm:shadow-sm sm:group-hover:scale-[1.03]`}
        />
      </button>
      <Dialog open={open} onOpenChange={setOpen} title={asset} variant="lightbox">
        <HeroTokenImage
          asset={asset}
          className="block h-auto w-auto max-h-[85dvh] max-w-[min(92vw,42rem)] rounded-2xl shadow-2xl"
        />
      </Dialog>
    </>
  );
}
