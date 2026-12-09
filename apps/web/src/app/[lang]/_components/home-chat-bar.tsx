"use client";

import { useEffect, useId, useState } from "react";
import { ChatContent, ChatPanel } from "@/components/chat-panel";
import { useT } from "@/lib/i18n/client";
import { useNumbers } from "@/lib/i18n/numbers";
import { useChatContext, useChatRoute } from "@/providers/chat-context";

const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500";
const PREVIEW_URL = "https://api.xcp.fun/v2/chat/preview";
const PREVIEW_POLL_MS = 30_000;

/**
 * Homepage chat launcher & fixed bottom-center overlay dock.
 *
 * When closed (default): renders the familiar bottom-right `💬 Chat` pill
 * matching a collapsed token-page chat (0 WebSockets open; reads the live count
 * from edge-cached GET /v2/chat/preview).
 *
 * When opened: docks the wide inline chat panel as a fixed bottom-center
 * overlay so visitors can chat while continuing to browse launches behind it.
 * State (`homeOpen`) is independent of the token-page sidebar collapse state.
 */
export function HomeChatBar() {
  const t = useT();
  const num = useNumbers();
  const titleId = useId();
  useChatRoute("/", true);
  const chat = useChatContext();
  const { desktop, homeOpen, setHomeOpen } = chat;
  const [previewCount, setPreviewCount] = useState<number | null>(null);

  useEffect(() => {
    if (!desktop || homeOpen) return;
    let active = true;
    const load = async () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      try {
        const res = await fetch(PREVIEW_URL);
        if (!res.ok) return;
        const data = (await res.json()) as { result?: { count?: unknown } };
        if (!active || typeof data.result?.count !== "number") return;
        setPreviewCount(data.result.count);
      } catch {
        // Count is decorative; clicking still opens live chat.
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
  }, [desktop, homeOpen]);

  useEffect(() => {
    if (!desktop || !homeOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setHomeOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [desktop, homeOpen, setHomeOpen]);

  if (!desktop) {
    return (
      <div data-home-chat>
        <ChatPanel />
      </div>
    );
  }

  return (
    <div data-home-chat>
      {!homeOpen ? (
        <button
          type="button"
          onClick={() => setHomeOpen(true)}
          aria-label={t("Open chat")}
          className={`chat-bubble fixed right-4 z-40 inline-flex min-h-10 items-center gap-1.5 rounded-full border border-gray-200 bg-white/95 px-3 py-2 text-xs font-semibold text-gray-700 shadow-lg backdrop-blur transition-colors hover:border-purple-300 hover:text-gray-900 dark:border-gray-800 dark:bg-gray-900/95 dark:text-gray-200 dark:hover:border-purple-700 dark:hover:text-gray-100 ${FOCUS}`}
        >
          <span aria-hidden="true">💬</span>
          <span className="inline-flex items-baseline gap-1">
            <span>{t("Chat")}</span>
            {previewCount !== null && previewCount > 0 && (
              <span
                aria-label={t("Chat connections: {n}", { n: num.commas(previewCount) })}
                className="text-[10px] font-normal leading-none tabular-nums text-gray-500 dark:text-gray-400"
              >
                ({num.commas(previewCount)})
              </span>
            )}
          </span>
        </button>
      ) : (
        <section
          data-home-chat-dock
          aria-labelledby={titleId}
          className="chat-home-dock modal-pop fixed inset-x-3 z-50 mx-auto max-w-4xl rounded-2xl shadow-2xl sm:inset-x-6"
        >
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
      )}
    </div>
  );
}
