"use client";

import { FOCUS } from "@/components/ui/tokens";
import { useT } from "@/lib/i18n/client";

/**
 * Editorial callout for opreturn.art — an independent Counterparty / XCP-69
 * analytics site with order books, AMM pool depth, and live trade tapes.
 *
 * - `wide`: horizontal card for full-width slots such as /activity.
 * - `compact`: 2:1 card sized to sit beneath the 288px desktop chat sidebar.
 */
export function OpreturnBanner({
  variant = "wide",
  className = "",
}: {
  variant?: "wide" | "compact";
  className?: string;
}) {
  const t = useT();
  if (variant === "compact") {
    return (
      <a
        href="https://opreturn.art/"
        target="_blank"
        rel="noopener noreferrer"
        className={`group flex flex-col justify-between gap-2.5 rounded-2xl border border-gray-200 bg-white p-3.5 transition-colors hover:border-gray-300 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-gray-700 ${FOCUS} ${className}`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-gray-200 bg-gray-50 text-base dark:border-gray-800 dark:bg-gray-950"
            >
              🐐
            </span>
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold leading-tight text-gray-900 dark:text-gray-100">
                opreturn.art
              </div>
              <div className="truncate text-[11px] text-gray-500 dark:text-gray-400">
                {t("Trading Data")}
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
        <p className="text-xs leading-snug text-gray-600 dark:text-gray-400">
          {t("Order books, pool depth & live XCP-69 trade tapes")}
        </p>
      </a>
    );
  }

  return (
    <a
      href="https://opreturn.art/"
      target="_blank"
      rel="noopener noreferrer"
      className={`group flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white px-4 py-3 transition-colors hover:border-gray-300 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-gray-700 sm:flex-nowrap ${FOCUS} ${className}`}
    >
      <div className="flex min-w-0 items-center gap-3">
        <span
          aria-hidden="true"
          className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-gray-200 bg-gray-50 text-xl dark:border-gray-800 dark:bg-gray-950"
        >
          🐐
        </span>
        <div className="min-w-0">
          <div className="text-sm font-semibold text-gray-900 dark:text-gray-100">
            opreturn.art
          </div>
          <p className="text-xs text-gray-600 dark:text-gray-400">
            {t("Order books, pool depth & live XCP-69 trade tapes")}
          </p>
        </div>
      </div>
      <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-gray-900 px-3 py-1.5 text-xs font-medium text-white transition-colors group-hover:bg-gray-700 dark:bg-gray-100 dark:text-gray-900 dark:group-hover:bg-gray-300">
        <span>{t("Trading Data")}</span>
        <span aria-hidden="true">↗</span>
      </span>
    </a>
  );
}
