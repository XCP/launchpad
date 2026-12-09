"use client";

import { useId } from "react";
import { ChatContent } from "@/components/chat-panel";
import { useT } from "@/lib/i18n/client";
import { useChatContext, useChatRoute } from "@/providers/chat-context";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500";

/**
 * Full-width inline compact chat panel for the homepage.
 * Shares the same room, collapse preference, draft, and WebSocket session
 * with active launch pages; collapsing closes the socket immediately.
 */
export function HomeChatBar() {
  const t = useT();
  const titleId = useId();
  useChatRoute("/", true);
  const chat = useChatContext();
  const { collapsed, setCollapsed } = chat;

  if (collapsed) {
    return (
      <div
        data-home-chat
        className="flex w-full items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white px-4 py-2.5 text-xs dark:border-gray-800 dark:bg-gray-900"
      >
        <span className="flex min-w-0 items-center gap-2 font-semibold text-gray-900 dark:text-gray-100">
          <span aria-hidden="true">💬</span>
          <span>{t("Chat")}</span>
        </span>
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-label={t("Open chat")}
          className={`shrink-0 rounded-full border border-gray-200 bg-gray-50 px-3 py-1 text-xs font-medium text-gray-700 transition-colors hover:border-purple-300 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:border-purple-700 dark:hover:text-gray-100 ${FOCUS}`}
        >
          {t("Open chat")}
        </button>
      </div>
    );
  }

  return (
    <section data-home-chat aria-labelledby={titleId} className="w-full">
      <ChatContent
        {...chat}
        variant="inline"
        titleId={titleId}
        close={
          <button
            type="button"
            aria-label={t("Collapse chat")}
            title={t("Collapse chat")}
            onClick={() => setCollapsed(true)}
            className={`flex size-8 items-center justify-center rounded text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 ${FOCUS}`}
          >
            ×
          </button>
        }
      />
    </section>
  );
}
