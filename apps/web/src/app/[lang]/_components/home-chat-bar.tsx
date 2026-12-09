"use client";

import { useT } from "@/lib/i18n/client";
import { useChatContext } from "@/providers/chat-context";

/**
 * Compact homepage entry into the shared site-wide chat modal/drawer.
 * Opens zero chat sockets until clicked.
 */
export function HomeChatBar() {
  const t = useT();
  const { visible, openChat } = useChatContext();
  return (
    <button
      type="button"
      onClick={openChat}
      aria-expanded={visible}
      className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white px-4 py-3 text-left transition-colors hover:border-purple-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-purple-700"
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <span aria-hidden="true" className="text-base leading-none">💬</span>
        <span className="min-w-0">
          <span className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("Live chat")}</span>
          <span className="ms-2 hidden text-xs text-gray-500 sm:inline dark:text-gray-400">
            {t("Talk launches, ask questions, or drop a $TICKER")}
          </span>
        </span>
      </span>
      <span className="shrink-0 rounded-full border border-gray-200 bg-gray-50 px-3 py-1 text-xs font-medium text-gray-700 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200">
        {visible ? t("Chat open") : t("Open chat")}
      </span>
    </button>
  );
}
