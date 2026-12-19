// app/page.tsx
'use client';

import { useState, useEffect, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { AnimatePresence } from 'framer-motion';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import WelcomeScreen from './components/WelcomeScreen';
import { STARTUP_BG } from '@/lib/startup-bg';
import { resolveLocalIdentity } from '@/lib/db';

/** Небольшой таймаут get_current, чтобы D-Bus-зависание не держало старт. */
const DEEP_LINK_BOOTSTRAP_TIMEOUT_MS = 1500;

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function getInitialDeepLinkUsername(): Promise<string | null> {
  try {
    const deepLinkUrls = await withTimeout(
      invoke<string[]>('plugin:deep-link|get_current'),
      DEEP_LINK_BOOTSTRAP_TIMEOUT_MS,
    );
    if (deepLinkUrls && deepLinkUrls.length > 0) {
      const match = deepLinkUrls[0].match(/echomes:\/\/(?:@)?(.+)$/);
      if (match && match[1]) return match[1];
    }
  } catch {
    // Плагин недоступен, cold start без ссылки, или таймаут
  }
  return null;
}

type BootstrapState =
  | { kind: 'booting' }
  | { kind: 'welcome' }
  | { kind: 'uncertain'; error?: string };

export default function Home() {
  const router = useRouter();
  const [bootstrap, setBootstrap] = useState<BootstrapState>({ kind: 'booting' });
  const [attempt, setAttempt] = useState(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    let cancelled = false;

    const init = async () => {
      // Deep-link и локальная личность определяются параллельно.
      // resolveLocalIdentity() не ходит в сеть и не вызывает auth.getSession().
      const [deepLinkUsername, identity] = await Promise.all([
        getInitialDeepLinkUsername(),
        resolveLocalIdentity(),
      ]);
      if (cancelled || !isMountedRef.current) return;

      // Неопределённость (SQLCipher timeout/IPC error) — не «нет сессии»:
      // остаёмся на тёмном экране с повтором, не уводим на /auth.
      if (identity.source === 'error') {
        console.warn('[Bootstrap] local identity unresolved:', identity.error);
        setBootstrap({ kind: 'uncertain', error: identity.error });
        return;
      }

      const userId = identity.userId;

      // Маршрутизация: deep-link имеет приоритет.
      // replace — чтобы кнопка «Назад» не возвращала на стартовый `/`.
      if (deepLinkUsername) {
        if (userId) {
          router.replace('/app?chat=' + deepLinkUsername);
        } else {
          router.replace('/auth?returnTo=/app?chat=' + deepLinkUsername);
        }
        return;
      }
      if (userId) {
        router.replace('/app');
        return;
      }

      // Нет личности и нет deep-link — WelcomeScreen (офлайн без личности
      // не пускает в /app, но и не редиректит молча на /auth).
      setBootstrap({ kind: 'welcome' });
    };

    init();

    return () => {
      cancelled = true;
      isMountedRef.current = false;
    };
  }, [router, attempt]);

  // Deep link listener — warm start (echomes://...): приложение уже открыто
  useEffect(() => {
    let unlisten: (() => void) | null = null;

    (async () => {
      try {
        const fn = await listen<string[]>('deep-link://new-url', async (event) => {
          console.log('[DeepLink] Cold start received:', event.payload);
          
          // В Tauri v2 payload — это уже массив строк
          const urls = Array.isArray(event.payload) ? event.payload : [event.payload];
          const url = urls[0];
          if (!url) return;

          const match = url.match(/echomes:\/\/(?:@)?([^/?#\s]+)/);
          if (match && match[1] && isMountedRef.current) {
            router.replace('/app?chat=' + match[1]);
          }
        });
        unlisten = fn;
      } catch {
        // Ignore if run outside Tauri or plugin is missing
      }
    })();

    return () => {
      if (unlisten) unlisten();
    };
  }, [router]);

  return (
    <main
      className="relative h-screen w-full overflow-hidden flex items-center justify-center"
      style={{ backgroundColor: STARTUP_BG }}
    >
      {bootstrap.kind === 'welcome' && (
        <AnimatePresence>
          <WelcomeScreen onComplete={() => router.replace('/auth')} />
        </AnimatePresence>
      )}
      {bootstrap.kind === 'uncertain' && (
        <div className="flex flex-col items-center gap-4 px-6 text-center">
          <p className="text-sm text-white/60">
            Не удалось проверить локальные данные. Попробуйте ещё раз.
          </p>
          <button
            type="button"
            onClick={() => {
              setBootstrap({ kind: 'booting' });
              setAttempt((n) => n + 1);
            }}
            className="rounded-full border border-white/15 bg-white/5 px-5 py-2 text-sm text-white/90 transition-colors hover:bg-white/10"
          >
            Повторить
          </button>
        </div>
      )}
    </main>
  );
}