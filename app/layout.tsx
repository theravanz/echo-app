import type { Metadata } from "next";
// Локальные Geist Sans / Geist Mono (те же шрифты, что в макете) — без обращения к
// fonts.gstatic.com на билде: офлайн/заблокированная сеть валила `next build`
// (Turbopack не мог скачать woff2 → Module not found в font CSS).
import { GeistSans } from "geist/font/sans";
import { GeistMono } from "geist/font/mono";
import "./globals.css";
import { LogBridge } from "@/components/echo/app/log-bridge";
import { UpdateManager } from "@/components/echo/app/update-manager";
import { Toaster } from "@/components/ui/sonner";
import { APP_DOMAIN } from "@/lib/app-url";
import { STARTUP_BG } from "@/lib/startup-bg";

export const viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 1,
  userScalable: false,
  viewportFit: "cover",
  // Android Chromium: клавиатура сжимает content viewport, а не панорамирует
  // всю страницу — header чата остаётся на месте.
  interactiveWidget: "resizes-content" as const,
};

export const metadata: Metadata = {
  metadataBase: new URL(APP_DOMAIN),
  title: "Echo",
  description: "Secure Encrypted Messenger",
  icons: {
    icon: "/logo1.png",
    apple: "/logo1.png",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable} h-full antialiased`}
      data-scroll-behavior="smooth"
    >
      <head>
        {/* Критический фон первого кадра: красит html/body до загрузки внешнего CSS,
            чтобы WebView не показал системный серый/белый кадр. */}
        <style
          dangerouslySetInnerHTML={{
            __html: `html, body { background: var(--background, ${STARTUP_BG}); color-scheme: dark; }`,
          }}
        />
      </head>
      <body className="min-h-full flex flex-col">
        {/* OTA: ловим CSP/hydration-ошибки до того, как React вызовет эффекты.
            Обычный same-origin <script> (не next/script): next/script вставляет
            inline-бутстрап, который после OTA блокируется CSP. */}
        <script src="/ota-startup-health.js" />
        {/* Мост console.* → logcat/Console (диагностика на устройстве). */}
        <LogBridge />
        {/* OTA: notifyReady на старте + тихая проверка manifest.json из Supabase. */}
        <UpdateManager />
        {children}
        {/* Один mounted-тостер на всё приложение: без него все toast() из
            sonner (ошибки файлов, «Файл больше 10 МБ» и пр.) не показываются. */}
        <Toaster position="top-center" richColors />
      </body>
    </html>
  );
}
