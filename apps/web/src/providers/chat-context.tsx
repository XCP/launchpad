"use client";

import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import type { ChatMessage } from "@launchpad/chat";
import { useChat, useChatCollapsed, useChatIdentity, useChatModeration } from "@/hooks/use-chat";
import { useLocale } from "@/lib/i18n/client";
import { localePath } from "@/lib/i18n/locales";
import { useWallet } from "@/lib/wallet/wallet-context";
import { useSession } from "@/providers/session-context";

const DESKTOP_QUERY = "(min-width: 1024px)";
const subscribeDesktop = (listener: () => void) => {
  const query = window.matchMedia(DESKTOP_QUERY);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
};
const desktopSnapshot = () => window.matchMedia(DESKTOP_QUERY).matches;

export interface ChatDraftMemory {
  draft: string;
  request: { text: string; address: string; id: string } | null;
  cooldownUntil: number;
  error: string | null;
}

type Registration = { asset: string; inline: boolean };
type ChatContextValue = ReturnType<typeof useChatState>;
const ChatContext = createContext<ChatContextValue | null>(null);
// LaunchView only reports whether it mounts an inline desktop sidebar slot;
// incoming chat frames should not make the market view rerender.
const ChatRouteContext = createContext<((asset: string, inline: boolean) => () => void) | null>(null);

function useChatState() {
  const router = useRouter();
  const locale = useLocale();
  const [, startNavigation] = useTransition();
  const desktop = useSyncExternalStore(subscribeDesktop, desktopSnapshot, () => false);
  // Site-wide floating modal/sheet state: starts closed so passive visitors and
  // crawlers open zero chat WebSockets. Persists across client-side navigations
  // because ChatProvider lives in the locale layout.
  const [open, setOpen] = useState(false);
  const [collapsed, setCollapsed] = useChatCollapsed();
  const registration = useRef<Registration | null>(null);
  const [hasInlineSlot, setHasInlineSlot] = useState(false);
  const registerRoute = useCallback((asset: string, inline: boolean) => {
    const current = { asset, inline };
    registration.current = current;
    setHasInlineSlot(inline);
    return () => {
      if (registration.current !== current) return;
      registration.current = null;
      setHasInlineSlot(false);
    };
  }, []);

  // Desktop active launch pages show the inline right sidebar when not collapsed.
  // Everywhere else (non-launch desktop pages, refunded launches, and all mobile
  // viewports), chat opens in the floating modal/sheet when `open` is true.
  // Child layout effects batch unregister + register in the same commit, so
  // `visible` stays continuously true across active launch navigations.
  const expanded = desktop && hasInlineSlot && !collapsed;
  const floatingOpen = open && !expanded;
  const visible = expanded || floatingOpen;
  const active = visible;

  const returnFocus = useRef<HTMLElement | null>(null);

  const openChat = useCallback(() => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      returnFocus.current = document.activeElement;
    }
    if (desktop && registration.current?.inline) {
      setCollapsed(false);
    } else {
      setOpen(true);
      if (desktop) setCollapsed(false);
    }
  }, [desktop, setCollapsed]);

  const restoreFocus = useCallback(() => {
    const target = returnFocus.current;
    returnFocus.current = null;
    if (target?.isConnected) {
      target.focus();
      return true;
    }
    return false;
  }, []);

  const closeChat = useCallback(() => {
    setOpen(false);
    if (desktop && registration.current?.inline) {
      setCollapsed(true);
    }
  }, [desktop, setCollapsed]);

  const toggleChat = useCallback(() => {
    if (visible) closeChat();
    else openChat();
  }, [visible, openChat, closeChat]);

  const navigateAsset = useCallback((href: string) => {
    startNavigation(() => router.push(localePath(locale, href)));
  }, [router, locale]);

  const [drafts, setDrafts] = useState<Record<string, ChatDraftMemory>>({});
  const rememberDraft = useCallback((address: string, update: Partial<ChatDraftMemory>) => {
    setDrafts((previous) => {
      const before = previous[address] ?? { draft: "", request: null, cooldownUntil: 0, error: null };
      const next = { ...before, ...update };
      return before.draft === next.draft && before.request === next.request && before.cooldownUntil === next.cooldownUntil && before.error === next.error
        ? previous : { ...previous, [address]: next };
    });
  }, []);
  const wallet = useWallet();
  const session = useSession();
  const address = wallet.status === "connected" && wallet.address && session.address === wallet.address ? wallet.address : null;
  const room = useChat(active);
  const { identity, rememberIdentity, markBelowMinimum } = useChatIdentity(active, address, room.holderOnly);
  const acceptMessage = (message: ChatMessage) => {
    room.acceptMessage(message);
    if (address) rememberIdentity({ address, authorId: message.authorId, handle: message.handle });
  };
  const moderation = useChatModeration(identity, room.setHolderOnly);
  const [showBanned, setShowBanned] = useState(false);
  const holderOnly = room.holderOnly ?? identity?.holderOnly ?? false;
  const belowMinimum = holderOnly && identity?.holdsMinimum === false;
  return {
    ...room,
    holderOnly,
    belowMinimum,
    acceptMessage,
    identity,
    markBelowMinimum,
    moderation,
    showBanned,
    setShowBanned,
    desktop,
    hasInlineSlot,
    expanded,
    floatingOpen,
    visible,
    collapsed,
    setCollapsed,
    open,
    setOpen,
    openChat,
    closeChat,
    toggleChat,
    restoreFocus,
    drafts,
    rememberDraft,
    navigateAsset,
    registerRoute,
  };
}

/** The locale layout survives page changes; pages only own an optional inline slot. */
export function ChatProvider({ children }: { children: ReactNode }) {
  const value = useChatState();
  return <ChatRouteContext.Provider value={value.registerRoute}><ChatContext.Provider value={value}>{children}</ChatContext.Provider></ChatRouteContext.Provider>;
}

export function useChatContext() {
  const context = useContext(ChatContext);
  if (!context) throw new Error("ChatProvider is missing");
  return context;
}

/** Register whether a resolved launch mounts the inline desktop chat sidebar. */
export function useChatRoute(asset: string, inline: boolean) {
  const registerRoute = useContext(ChatRouteContext);
  if (!registerRoute) throw new Error("ChatProvider is missing");
  useLayoutEffect(() => registerRoute(asset, inline), [registerRoute, asset, inline]);
}
