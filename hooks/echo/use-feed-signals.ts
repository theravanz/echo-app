"use client";

import { useCallback, useEffect, useRef, type RefObject } from "react";
import {
  getChannelClient,
  type ChannelPostEvent,
  type FeedItem,
  type PostSignalItem,
} from "@/lib/channel-api";
import {
  ANON_ACCOUNT_KEY,
  VIEW_MIN_MS,
  VIEW_THRESHOLD,
  enqueueView,
  ensureHydrated,
  flushViews,
  hasClaimed,
  resetMemory,
} from "@/lib/channel-view-tracker";

const DWELL_THRESHOLD = 0.5;
const MAX_DWELL_MS = 30_000;
const MAX_QUEUE = 20;
const FLUSH_INTERVAL_MS = 5_000;
const FLUSH_DEBOUNCE_MS = 400;

interface CardSignalState {
  ratio: number;
  dwellStart: number | null;
  dwellAccum: number;
  dwellSent: boolean;
  viewSent: boolean;
  viewTimer: ReturnType<typeof setTimeout> | null;
}

export interface UseFeedSignalsOptions<T extends HTMLElement = HTMLElement> {
  /** Scroll container that hosts `[data-feed-card-id]` elements. */
  rootRef: RefObject<T | null>;
  items: FeedItem[];
  activeTab?: string | number;
  enabled?: boolean;
  userId?: string | null;
}

export interface UseFeedSignalsReturn {
  /** Finalize active dwell timers and send the buffered batch now. */
  flush: () => void;
  /** Queue a signal (view/dwell/reaction/share/click); `immediate` bypasses the queue. */
  sendSignal: (postId: string, event: ChannelPostEvent, immediate?: boolean) => void;
  /** Send `hide` immediately. */
  sendHide: (postId: string, reason?: string) => void;
}

function createCardState(): CardSignalState {
  return {
    ratio: 0,
    dwellStart: null,
    dwellAccum: 0,
    dwellSent: false,
    viewSent: false,
    viewTimer: null,
  };
}

function isDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

/**
 * Visibility and dwell tracking for feed cards.
 *
 * - `view` after a card is at least 60% visible for one second — once per post
 *   per account (memory + SQLCipher via the shared channel view tracker + server);
 * - `dwell_time` measured while a card is at least 50% visible and the document
 *   is visible, capped at 30 s and sent once per card on leave/tab hide/pagehide;
 * - non-view events are buffered (max 20) and flushed as a batch at most once per 5 s;
 * - `hide` is sent immediately with keepalive.
 */
export function useFeedSignals<T extends HTMLElement = HTMLElement>(
  options: UseFeedSignalsOptions<T>,
): UseFeedSignalsReturn {
  const { rootRef, items, activeTab = "feed", enabled = true, userId = null } = options;
  const accountKey = userId ?? ANON_ACCOUNT_KEY;

  const cardsRef = useRef<Map<string, CardSignalState>>(new Map());
  const dwellSentPostsRef = useRef<Set<string>>(new Set());
  const queueRef = useRef<PostSignalItem[]>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastFlushAtRef = useRef(0);
  const enabledRef = useRef(enabled);
  const userIdRef = useRef<string | null>(userId);
  const accountKeyRef = useRef<string>(accountKey);
  const prevAccountRef = useRef<string | null>(null);
  const prevTabRef = useRef<string | number>(activeTab);

  enabledRef.current = enabled;
  userIdRef.current = userId;
  accountKeyRef.current = accountKey;

  const getCard = useCallback((postId: string): CardSignalState => {
    let card = cardsRef.current.get(postId);
    if (!card) {
      card = createCardState();
      card.viewSent = hasClaimed(accountKeyRef.current, postId);
      card.dwellSent = dwellSentPostsRef.current.has(postId);
      cardsRef.current.set(postId, card);
    }
    return card;
  }, []);

  const flushQueue = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    if (queueRef.current.length === 0) return;
    const batch = queueRef.current.splice(0, queueRef.current.length);
    const client = getChannelClient();
    if (!client) return;
    lastFlushAtRef.current = Date.now();
    void client.postEventsBatch(batch, { keepalive: true });
  }, []);

  const scheduleFlush = useCallback(
    (delay = FLUSH_DEBOUNCE_MS) => {
      if (flushTimerRef.current) return;
      const elapsed = Date.now() - lastFlushAtRef.current;
      const wait = Math.max(delay, FLUSH_INTERVAL_MS - elapsed, 0);
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        flushQueue();
      }, wait);
    },
    [flushQueue],
  );

  const enqueue = useCallback(
    (postId: string, event: ChannelPostEvent, immediate = false) => {
      if (!postId || !enabledRef.current) return;
      const client = getChannelClient();
      if (!client) return;
      if (immediate) {
        void client.postEvent(postId, event, { keepalive: true });
        return;
      }
      if (queueRef.current.length >= MAX_QUEUE) {
        // Drop the oldest queued signal rather than growing the buffer.
        queueRef.current.shift();
      }
      queueRef.current.push({ postId, event });
      scheduleFlush();
    },
    [scheduleFlush],
  );

  const finalizeCardDwell = useCallback(
    (postId: string, card: CardSignalState) => {
      if (card.dwellStart !== null) {
        card.dwellAccum += Math.max(0, Date.now() - card.dwellStart);
        card.dwellStart = null;
      }
      if (card.dwellSent) {
        card.dwellAccum = 0;
        return;
      }
      const dwellMs = Math.min(MAX_DWELL_MS, Math.round(card.dwellAccum));
      if (dwellMs <= 0) return;
      // Personal signals require an authenticated user.
      if (!userIdRef.current) {
        card.dwellAccum = Math.min(MAX_DWELL_MS, card.dwellAccum);
        return;
      }
      card.dwellSent = true;
      card.dwellAccum = 0;
      dwellSentPostsRef.current.add(postId);
      enqueue(postId, {
        type: "dwell_time",
        metadata: { dwell_ms: dwellMs },
      });
    },
    [enqueue],
  );

  const finalizeAllCards = useCallback(() => {
    for (const [postId, card] of cardsRef.current.entries()) {
      finalizeCardDwell(postId, card);
    }
  }, [finalizeCardDwell]);

  const clearViewTimer = useCallback((card: CardSignalState) => {
    if (card.viewTimer) {
      clearTimeout(card.viewTimer);
      card.viewTimer = null;
    }
  }, []);

  const startViewTimer = useCallback(
    (postId: string, card: CardSignalState) => {
      if (card.viewSent && !hasClaimed(accountKeyRef.current, postId)) {
        // Отправка не удалась и claim снят — можно повторить при следующем показе.
        card.viewSent = false;
      }
      if (card.viewTimer || card.viewSent || !enabledRef.current) return;
      if (hasClaimed(accountKeyRef.current, postId)) {
        card.viewSent = true;
        return;
      }
      card.viewTimer = setTimeout(() => {
        card.viewTimer = null;
        if (
          enabledRef.current &&
          isDocumentVisible() &&
          card.ratio >= VIEW_THRESHOLD &&
          !card.viewSent
        ) {
          const currentAccount = accountKeyRef.current;
          const claimed = enqueueView(postId, {
            accountKey: currentAccount,
            userId: userIdRef.current,
          });
          if (claimed || hasClaimed(currentAccount, postId)) card.viewSent = true;
        }
      }, VIEW_MIN_MS);
    },
    [],
  );

  // Account switch: drop the old account's in-memory claims (persisted keys
  // stay per-user), sync card flags and hydrate the new account.
  useEffect(() => {
    const previous = prevAccountRef.current;
    if (previous && previous !== accountKey) {
      resetMemory(previous);
      for (const [postId, card] of cardsRef.current.entries()) {
        clearViewTimer(card);
        card.viewSent = hasClaimed(accountKey, postId);
        if (
          !card.viewSent &&
          enabledRef.current &&
          isDocumentVisible() &&
          card.ratio >= VIEW_THRESHOLD
        ) {
          startViewTimer(postId, card);
        }
      }
    }
    prevAccountRef.current = accountKey;
    void ensureHydrated(accountKey);
  }, [accountKey, clearViewTimer, startViewTimer]);

  // Observe rendered feed cards inside the scroll container.
  useEffect(() => {
    const root = rootRef.current;
    if (!enabled || !root || typeof IntersectionObserver === "undefined") return;

    const observer = new IntersectionObserver(
      (entries) => {
        const now = Date.now();
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const postId = el.dataset.feedCardId;
          if (!postId) continue;
          const card = getCard(postId);
          card.ratio = entry.isIntersecting ? entry.intersectionRatio : 0;

          const viewVisible =
            entry.isIntersecting &&
            entry.intersectionRatio >= VIEW_THRESHOLD &&
            isDocumentVisible();
          if (viewVisible) {
            startViewTimer(postId, card);
          } else {
            clearViewTimer(card);
          }

          const dwellVisible =
            entry.isIntersecting &&
            entry.intersectionRatio >= DWELL_THRESHOLD &&
            isDocumentVisible() &&
            Boolean(userIdRef.current);
          if (dwellVisible) {
            if (card.dwellStart === null && !card.dwellSent) {
              card.dwellStart = now;
            }
          } else if (card.dwellStart !== null) {
            card.dwellAccum += Math.max(0, now - card.dwellStart);
            card.dwellStart = null;
            finalizeCardDwell(postId, card);
          }
        }
      },
      { root, threshold: [0, 0.5, 0.6, 1] },
    );

    const currentIds = new Set<string>();
    root.querySelectorAll<HTMLElement>("[data-feed-card-id]").forEach((el) => {
      const postId = el.dataset.feedCardId;
      if (!postId) return;
      currentIds.add(postId);
      getCard(postId);
      observer.observe(el);
    });

    // Cards removed from the DOM (hidden post/tab change) finalize their dwell.
    for (const [postId, card] of Array.from(cardsRef.current.entries())) {
      if (currentIds.has(postId)) continue;
      clearViewTimer(card);
      finalizeCardDwell(postId, card);
      cardsRef.current.delete(postId);
    }

    return () => observer.disconnect();
  }, [
    items,
    activeTab,
    enabled,
    rootRef,
    getCard,
    startViewTimer,
    clearViewTimer,
    finalizeCardDwell,
  ]);

  // Finalize on tab switch: every card is sent at most once per session.
  useEffect(() => {
    if (prevTabRef.current === activeTab) return;
    prevTabRef.current = activeTab;
    for (const card of cardsRef.current.values()) clearViewTimer(card);
    finalizeAllCards();
    cardsRef.current.clear();
    flushQueue();
    flushViews();
  }, [activeTab, clearViewTimer, finalizeAllCards, flushQueue, flushViews]);

  // Visibility/page lifecycle: pause timers on hidden, flush with keepalive.
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        for (const card of cardsRef.current.values()) clearViewTimer(card);
        finalizeAllCards();
        flushQueue();
        flushViews();
        return;
      }
      // Resume tracking when the tab becomes visible again.
      const now = Date.now();
      for (const [postId, card] of cardsRef.current.entries()) {
        if (card.ratio >= VIEW_THRESHOLD) startViewTimer(postId, card);
        if (
          card.ratio >= DWELL_THRESHOLD &&
          !card.dwellSent &&
          card.dwellStart === null &&
          userIdRef.current
        ) {
          card.dwellStart = now;
        }
      }
    };

    const handlePageHide = () => {
      finalizeAllCards();
      flushQueue();
      flushViews();
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("beforeunload", handlePageHide);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("beforeunload", handlePageHide);
    };
  }, [clearViewTimer, finalizeAllCards, flushQueue, flushViews, startViewTimer]);

  // Unmount: finalize active dwell and flush buffered signals.
  useEffect(() => {
    return () => {
      for (const card of cardsRef.current.values()) clearViewTimer(card);
      finalizeAllCards();
      flushQueue();
      flushViews();
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      cardsRef.current.clear();
    };
  }, [clearViewTimer, finalizeAllCards, flushQueue, flushViews]);

  const flush = useCallback(() => {
    finalizeAllCards();
    flushQueue();
    flushViews();
  }, [finalizeAllCards, flushQueue, flushViews]);

  const sendSignal = useCallback(
    (postId: string, event: ChannelPostEvent, immediate = false) => {
      if (!postId) return;
      if (event.type === "view") {
        if (!enabledRef.current) return;
        const currentAccount = accountKeyRef.current;
        const claimed = enqueueView(postId, {
          accountKey: currentAccount,
          userId: userIdRef.current,
        });
        const card = cardsRef.current.get(postId);
        if (card && (claimed || hasClaimed(currentAccount, postId))) {
          card.viewSent = true;
        }
        return;
      }
      if (!userIdRef.current) return;
      enqueue(postId, event, immediate);
    },
    [enqueue],
  );

  const sendHide = useCallback(
    (postId: string, reason = "not_interested") => {
      if (!postId || !userIdRef.current) return;
      enqueue(postId, { type: "hide", metadata: { reason } }, true);
    },
    [enqueue],
  );

  return { flush, sendSignal, sendHide };
}
