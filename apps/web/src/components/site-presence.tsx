"use client";

import { useEffect, useRef, useState } from "react";
import { Hint } from "@/components/ui/tooltip";
import { useT } from "@/lib/i18n/client";
import { useChatContext } from "@/providers/chat-context";

const WS_BASE = "wss://api.xcp.fun";
const MAX_BACKOFF_MS = 30_000;
const VISITOR_KEY = "xcpfun:visitor:v1";

/**
 * Hide the badge below this many people.
 *
 * "2 online" reads as an empty room and works against the thing the badge is
 * for. Zero means always show; raise it to 5 or 10 to only surface the number
 * once it flatters. Deliberately a constant and not a setting — this is a
 * judgement about the number, not a preference.
 */
const MIN_TO_SHOW = 0;

/**
 * An opaque id that is stable across this browser's tabs, so three tabs count
 * as one person rather than three.
 *
 * It is a random value with nothing derived from the visitor in it, it is sent
 * only to the presence room, and the server holds it only for as long as the
 * socket is open — it is a deduplication key, not a profile. Falls back to a
 * per-tab value when storage is unavailable (private mode, storage disabled),
 * which degrades to the old tab-counting behaviour rather than failing.
 */
function visitorId(): string {
  try {
    const existing = localStorage.getItem(VISITOR_KEY);
    if (existing) return existing;
    const fresh = crypto.randomUUID();
    localStorage.setItem(VISITOR_KEY, fresh);
    return fresh;
  } catch {
    return crypto.randomUUID();
  }
}

/**
 * How many people have xcp.fun open right now, anywhere on the site — one
 * WebSocket to a single fixed Durable Object (see apps/api's SitePresence),
 * not per-launch: expected traffic is low enough that a per-page count would
 * mostly read 0 or 1, which says nothing. Renders nothing until the first
 * count arrives, and nothing again if the socket never manages to connect —
 * this is ambience, not a feature anything else depends on.
 */
export function SitePresenceBadge() {
  const t = useT();
  const { visible, toggleChat } = useChatContext();
  const [count, setCount] = useState<number | null>(null);
  const attemptRef = useRef(0);

  useEffect(() => {
    let socket: WebSocket | null = null;
    let stopped = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const id = visitorId();

    const scheduleRetry = () => {
      if (stopped) return;
      const attempt = Math.min(attemptRef.current + 1, 6);
      attemptRef.current = attempt;
      const delay =
        Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** attempt) * (0.75 + Math.random() * 0.25);
      retryTimer = setTimeout(connect, delay);
    };

    const connect = () => {
      if (stopped) return;
      let ws: WebSocket;
      try {
        ws = new WebSocket(`${WS_BASE}/ws/presence`);
      } catch {
        scheduleRetry();
        return;
      }
      socket = ws;
      ws.onopen = () => {
        if (stopped || socket !== ws) return;
        attemptRef.current = 0;
        // Identify immediately: until this lands the room counts this socket
        // as its own anonymous visitor. Sent on every reconnect too, since a
        // reconnect is a new socket with no memory of the old one.
        ws.send(JSON.stringify({ type: "hello", id }));
      };
      ws.onmessage = (event) => {
        if (stopped || socket !== ws) return;
        try {
          const msg = JSON.parse(event.data as string);
          if (msg.type === "count") setCount(msg.count);
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        socket = null;
        setCount(null);
        scheduleRetry();
      };
      ws.onerror = () => ws.close();
    };

    connect();
    return () => {
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      socket?.close();
    };
  }, []);

  const showCount = count !== null && count >= MIN_TO_SHOW;

  return (
    <div className="chat-presence-badge fixed left-4 z-40">
      <Hint
        content={showCount
          ? t(
              "People with xcp.fun open right now, including you. Several tabs from the same browser count once. Closing the tab removes you.",
            )
          : t("Open chat")}
      >
        <button
          type="button"
          onClick={toggleChat}
          aria-expanded={visible}
          aria-label={visible ? t("Close chat") : t("Open chat")}
          className="modal-pop inline-flex min-h-9 cursor-pointer items-center gap-2 rounded-full border border-gray-200 bg-white/95 px-3 py-2 text-xs font-medium text-gray-600 shadow-lg backdrop-blur transition-all hover:border-purple-300 hover:text-gray-900 active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-purple-500 dark:border-gray-800 dark:bg-gray-900/95 dark:text-gray-300 dark:hover:border-purple-700 dark:hover:text-gray-100"
        >
          {showCount && (
            <>
              <span className="inline-flex items-center gap-1.5">
                <span aria-hidden className="size-2 rounded-full bg-green-500" />
                <span className="tabular-nums">{t("{count} online", { count })}</span>
              </span>
              <span aria-hidden className="h-3 w-px bg-gray-200 dark:bg-gray-700" />
            </>
          )}
          <span className="inline-flex items-center gap-1 font-semibold text-gray-800 dark:text-gray-100">
            <span aria-hidden>💬</span>
            <span>{t("Chat")}</span>
          </span>
        </button>
      </Hint>
    </div>
  );
}
