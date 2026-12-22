[English](README.md) | [Русский](README.ru.md)

# Echo Messenger

Кроссплатформенный мессенджер со сквозным шифрованием (E2EE), голосовыми и видеозвонками, групповыми чатами, обновляемым по OTA фронтендом и FCM-пушами. Стек: Next.js 16 + React 19 + Tauri 2 (Rust) + Supabase.

> Статус: активная разработка, версия `0.3.3`. Полная история — в [CHANGELOG.md](CHANGELOG.md).

## Возможности

- **E2EE-сообщения** — X25519 + `crypto_box`, seed-фраза BIP-39; контент сообщений никогда не хранится в открытом виде.
- **Зашифрованная локальная БД** — весь файл `echo.db` зашифрован SQLCipher (device-bound ключ через Argon2id + HKDF-SHA256); отдельный слой Vault шифрует чувствительные строки (seed, токены, OTP).
- **Аутентификация** — Supabase Auth (телефон / email), ключи хранятся в зашифрованном Vault; 12-словный recovery-ключ.
- **Чаты в реальном времени** — Supabase Realtime с polling-фолбэком и офлайн-очередью (локальный temp-id).
- **Cache-first старт** — список чатов и история мгновенно рендерятся из SQLCipher-кэша; сетевая синхронизация идёт следом и полностью пропускается в офлайне.
- **Групповые чаты** — роли (owner/admin/member), управление группой, добавление участников в существующие группы, групповые медиа и серверная приватность приглашений (`everyone / contacts / nobody`).
- **Взаимные контакты** — права на приглашение зависят от взаимно сохранённых контактов и проверяются на сервере.
- **QR-привязка устройств** — desktop ↔ mobile через эфемерный X25519.
- **WebRTC-звонки** — SVC (`L3T3_KEY`), приоритет кодеков AV1 > VP9 > H.264, минимум 500 kbps; логи звонков хранятся как `messages.type = call_log`.
- **FCM data-only push** — high-priority уведомления без контента для сообщений и входящих звонков (Supabase Edge Functions + FCM HTTP v1).
- **Защищённые медиа** — медиа шифруется ключом на основе DH; приватные бакеты с signed-URL фолбэком для legacy-файлов.
- **Темы и UI** — темы на CSS-переменных, glassmorphism, обои чатов, оверрайды цветов, светлая/тёмная тема.
- **Стикеры** — `webp`, `tgs` (zstd), `webm`, `png`; декодинг в Rust и отрисовка на `<canvas>`.
- **Превью ссылок** — YouTube + Microlink.
- **Публичные профили** — `/p?u=<username>`.
- **OTA-обновления фронтенда** — подписанные (minisign) бандлы через `tauri-plugin-hotswap` без пересборки нативного бинарника (см. [OTA.md](OTA.md)).
## Стек технологий

- **Frontend**: Next.js 16, React 19, TypeScript
- **UI**: Tailwind CSS 4, shadcn/ui (Radix UI), Framer Motion, `three` / `@react-three/fiber`
- **Desktop/Mobile runtime**: Tauri 2 (Rust, edition 2021, **Rust 1.88+**)
- **Backend**: Supabase (PostgreSQL + Realtime + Auth + Edge Functions + Storage)
- **Локальное хранилище**: `rusqlite` (bundled SQLCipher) + `@tauri-apps/plugin-sql`
- **Криптография**: `x25519-dalek`, `crypto_box`, `bip39`, `argon2`, `aes-gcm`, `hkdf`
- **Push**: Supabase Edge Functions + FCM HTTP v1
- **OTA**: `tauri-plugin-hotswap` + подписи minisign

## Быстрый старт

### Требования

- Node.js >= 18 и [pnpm](https://pnpm.io)
- Rust 1.88+ (требуется `tauri-plugin-hotswap`)
- Проект в Supabase
- Платформенные зависимости Tauri (например, Xcode для macOS/iOS, Android NDK/SDK для Android)

### Установка

```bash
pnpm install
```

### Настройка `.env`

Создайте `.env.local` в корне проекта (файл в `.gitignore` — не коммитьте его):

```env
# Supabase
NEXT_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
NEXT_PUBLIC_SUPABASE_ANON_KEY=<anon-key>

# Service role key — ТОЛЬКО на билд/CI-машине, никогда в NEXT_PUBLIC_*
SUPABASE_SERVICE_ROLE_KEY=<service-role-key>

# Публичный домен приложения (ссылки на профили / шаринг / metadataBase)
NEXT_PUBLIC_APP_DOMAIN=https://echo-mes.vercel.app

# OTA (опционально; бакет должен совпадать с plugins.hotswap.endpoint в tauri.conf.json)
SUPABASE_BUCKET_NAME=echo-ota
NEXT_PUBLIC_OTA_BUCKET=echo-ota
OTA_SIGNING_KEY_PATH=~/.tauri/echo-ota.key
OTA_SIGNING_KEY_PASSWORD=

# Firebase / FCM (клиент)
NEXT_PUBLIC_FIREBASE_API_KEY=
NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN=
NEXT_PUBLIC_FIREBASE_PROJECT_ID=
NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET=
NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID=
NEXT_PUBLIC_FIREBASE_APP_ID=
```
### База данных и Edge Functions

```bash
supabase migration up

supabase functions deploy send-message-push
supabase functions deploy send-call-push
supabase functions deploy create-group
supabase functions deploy qr-issue-session

# Секреты для пушей (серверная часть)
supabase secrets set FIREBASE_PROJECT_ID=echo-mes
supabase secrets set FIREBASE_ACCESS_TOKEN=...
```

> `send-message-push` остаётся legacy: клиент её больше не вызывает. Пуши
> сообщений доставляет push-воркер `echo-messaging-service` из
> `message_outbox` (с проверкой presence и coalescing); `PUSH_*` и
> `FIREBASE_*` настраиваются в его окружении.

### Запуск

```bash
pnpm dev          # dev-сервер Next.js (http://localhost:3000)
pnpm tauri dev    # десктоп-приложение Tauri (dev)
pnpm build        # статический экспорт Next.js → out/
pnpm tauri build  # прод-бандл Tauri
pnpm lint         # ESLint
```

## Использование

- **Desktop / Mobile**: `pnpm tauri dev` для разработки или `pnpm tauri build` для прод-бандла. Фронтенд — статический экспорт (`out/`), который потребляет Tauri.
- **Веб-превью**: `pnpm dev` поднимает тот же фронтенд в браузере (Tauri-специфичные функции вне нативной оболочки — no-op).
- **Deep links**: `echomes://<username>` открывает нужный чат (холодный и тёплый старт).
- **Публикация OTA**: `pnpm deploy:ota` собирает, подписывает и загружает бандл фронтенда; `pnpm deploy:ota:dry` — сухой прогон. Подробности в [OTA.md](OTA.md).

## Структура проекта

```
.
├── app/                  # Next.js App Router (page, layout, auth, app, p, components)
├── components/           # React-компоненты (echo/, ui/, auth/)
├── hooks/                # React-хуки (echo/ фичевые хуки, settings)
├── lib/                  # Ядро логики (crypto, db, supabase, ota, media, themes, groups, contacts)
├── public/               # Статические ассеты
├── scripts/              # publish-ota.mjs (сборка и публикация OTA)
├── supabase/             # migrations/ (0001–0019), functions/ (edge-функции), config.toml
├── src-tauri/            # Rust-бэкенд (src/), конфиг Tauri, migrations/, capabilities/
├── CHANGELOG.md          # История релизов
├── OTA.md                # Документация OTA-пайплайна
└── package.json
```

## Конфигурация

Ключевая runtime-конфигурация:

- `src-tauri/tauri.conf.json` — имя продукта, версия, CSP, схема deep-link, OTA (`plugins.hotswap`) endpoint и публичный ключ.
- `next.config.ts` — статический экспорт (`output: 'export'`), `allowedDevOrigins`, настройки изображений.
- `supabase/migrations/` — 19 версионированных SQL-миграций.
- Переменные окружения — см. раздел `.env` выше.

## История изменений

Полная история релизов и последние незакоммиченные изменения — в [CHANGELOG.md](CHANGELOG.md).

## Вклад в проект

Вклад приветствуется. Перед крупными изменениями откройте issue для обсуждения, держите коммиты сфокусированными и обновляйте [CHANGELOG.md](CHANGELOG.md).

## Лицензия

GNU General Public License v3.0 — см. [LICENSE](LICENSE).
