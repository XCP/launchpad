"use client";

import { useEffect, useId, useState } from "react";
import type { ChatMessage } from "@launchpad/chat";
import { ChatContent } from "@/components/chat-panel";
import { useT } from "@/lib/i18n/client";
import { useNumbers } from "@/lib/i18n/numbers";
import { useChatContext, useChatRoute } from "@/providers/chat-context";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500";
const PREVIEW_URL = "https://api.xcp.fun/v2/chat/preview";
const PREVIEW_POLL_MS = 30_000;
const TICKER_STEP_MS = 4_500;

interface ChatPreview {
  messages: ChatMessage[];
  count: number;
}

/**
 * Homepage chat bar: starts collapsed as a single-line preview bar showing
 * recent chat messages cycling by (via edge-cached GET /v2/chat/preview with
 * 0 WebSockets until clicked). Clicking expands inline into a taller wide chat
 * panel and connects the live WebSocket; closing returns to the preview bar.
 */
export function HomeChatBar() {
  const t = useT();
  const num = useNumbers();
  const titleId = useId();
  useChatRoute("/", true);
  const chat = useChatContext();
  const { homeOpen, setHomeOpen } = chat;
  const [preview, setPreview] = useState<ChatPreview | null>(null);
  const [tickerIndex, setTickerIndex] = useState(0);

  useEffect(() => {
    if (homeOpen) return;
    let active = true;
    const load = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const res = await fetch(PREVIEW_URL);
        if (!res.ok) return;
        const data = (await res.json()) as { result?: ChatPreview };
        if (!active || !data.result || !Array.isArray(data.result.messages)) return;
        setPreview(data.result);
      } catch {
        // Preview is decorative; clicking still opens live chat.
      }
    };
    void load();
    const poll = setInterval(() => void load(), PREVIEW_POLL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [homeOpen]);

  const previewMessages = preview?.messages ?? [];
  const messageCount = previewMessages.length;
  useEffect(() => {
    if (homeOpen || messageCount <= 1) return;
    const timer = setInterval(() => {
      setTickerIndex((i) => (i + 1) % messageCount);
    }, TICKER_STEP_MS);
    return () => clearInterval(timer);
  }, [homeOpen, messageCount]);

  if (!homeOpen) {
    const activePreview = messageCount > 0 ? previewMessages[tickerIndex % messageCount] : null;
    const previewCount = preview ? preview.count : null;
    return (
      <div data-home-chat className="w-full">
        <button
          type="button"
          onClick={() => setHomeOpen(true)}
          aria-label={t("Open chat")}
          className={`group flex w-full cursor-pointer items-center justify-between gap-3 rounded-2xl border border-gray-200 bg-white px-4 py-2.5 text-left text-xs transition-colors hover:border-purple-300 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-purple-700 ${FOCUS}`}
        >
          <span className="flex shrink-0 items-center gap-1.5 font-semibold text-gray-900 dark:text-gray-100">
            <span aria-hidden="true">💬</span>
            <span className="inline-flex items-baseline gap-1.5">
              <span>{t("Chat")}</span>
              {previewCount !== null && (
                <span
                  aria-label={t("Chat connections: {n}", { n: num.commas(previewCount) })}
                  className="text-[10px] font-normal leading-none tabular-nums text-gray-500 dark:text-gray-400"
                >
                  ({num.commas(previewCount)})
                </span>
              )}
            </span>
          </span>
          {activePreview ? (
            <span
              key={activePreview.id}
              data-home-chat-preview
              className="min-w-0 flex-1 truncate text-gray-600 dark:text-gray-300"
            >
              <span className="font-semibold text-gray-800 dark:text-gray-200">{activePreview.handle}</span>
              {": "}
              <span>{activePreview.text.replace(/\s+/g, " ")}</span>
            </span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          <span className="shrink-0 rounded-full border border-gray-200 bg-gray-50 px-3 py-1 text-xs font-medium text-gray-700 transition-colors group-hover:border-purple-300 group-hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:group-hover:border-purple-700 dark:group-hover:text-gray-100">
            {t("Open chat")}
          </span>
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
            onClick={() => setHomeOpen(false)}
            className={`flex size-8 items-center justify-center rounded text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-800 ${FOCUS}`}
          >
            ×
          </button>
        }
      />
    </section>
  );
}
