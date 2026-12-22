# Echo Messenger — масштабирование сообщений, голосовых и синхронизации до 100M DAU

**Статус:** проектная спецификация (аудит выполнен, код приложения не изменялся).
**Область:** личные сообщения (DM), групповые чаты, голосовые сообщения (ГС), доставка/синхронизация в реальном времени.
**Не входит:** аудит безопасности E2EE (границы доверия сохраняются как есть), публичные каналы (`echo-channel-service` / `echo-feed-engine`), звонки, лента.

Связанные документы и эталоны:
- `echo-app/supabase/CHANNELS.md` — эталон подхода (per-stream `seq_id`, keyset, outbox, Redis-счётчики).
- `echo-app/supabase/migrations/0024_channels_scale.sql` — эталон DDL/RPC/outbox/партиционирования.
- `echo-channel-service/README.md` и `src/` — эталон Rust-сервиса (Axum, JWT/JWKS, WS-хинты, Redis Pub/Sub, outbox `FOR UPDATE SKIP LOCKED`).
- `echo-app/RoadmapFix.md` — Фаза 6 (поэтапный чек-лист внедрения этой спецификации).

---

## 1. Цель и SLO

Целевой профиль: **100 000 000 DAU**, E2EE сохраняется полностью: сервер видит только шифротекст текста/медиа, метаданные чатов и `seq_id`.

| Операция | SLO (p95 / p99) | Примечание |
|---|---|---|
| Отправка сообщения (`send_message`, без вложения) | p95 < 50 мс | до подтверждения клиенту (INSERT + outbox в одной транзакции) |
| Загрузка страницы истории (keyset, 50 сообщений) | p95 < 80 мс | только БД, без расшифровки; расшифровка — на клиенте |
| Список чатов | p95 < 80 мс | без сканирования `messages`, из `chat_members` + `chat_summary` |
| Доставка WS-хинта онлайн-получателю | p95 < 200 мс | same-region; при разрыве — gap-fill по `seq_id` |
| Gap-fill после reconnect (`after_seq`) | p99 < 500 мс | нет потерь и дублей |
| Первый звук голосового (первый чанк) | p95 < 300 мс | при прогретом 1-м чанке / < 150 мс из кэша |
| Отправка ГС (шифрование + старт загрузки) | p95 < 150 мс | стриминговое шифрование, загрузка фоном |
| `mark_chat_read` | p95 < 30 мс | `GREATEST`, без `UPDATE` по каждому сообщению |

Инварианты сохранности:
- Ни одно существующее сообщение/ГС/расшифровка не теряются и не требуют повторного ввода ключей.
- Старые форматы ГС (`v` отсутствует / `v:1` base64, `v:2` NaCl box raw, `v:3` group AES-GCM) читаются бессрочно.
- Старый клиент продолжает работать, пока не выключен legacy-путь (dual-read/dual-write окно).
- Сервер не получает plaintext и ключи; изменения схемы аддитивны.

---

## 2. Аудит текущей реализации

### 2.1 Карта файлов

| Слой | Файлы | Что делают |
|---|---|---|
| История/отправка | `hooks/echo/use-messages.ts` | загрузка всей истории DM/группы, расшифровка, `UPDATE status='read'`, отправка текста/ГС, оптимистичный UI |
| Realtime | `hooks/echo/use-realtime.ts` | глобальная подписка `postgres_changes` на `messages`, `groups`, `group_members`, `group_key_mailbox`, `profiles`; broadcast аватаров; polling раз в 20 с; `last_seen` |
| Список чатов | `hooks/echo/use-chat-list.ts` | DM-чаты из последних 100 сообщений, unread на клиенте, presence `online-users` |
| Офлайн-очередь | `hooks/echo/use-network-queue.ts`, `lib/outbox-media.ts` | персист в SQLCipher (`echo_queue_<uid>`), последовательная досылка, дедуп запросом в БД |
| E2EE | `lib/crypto.ts`, `src-tauri/src/crypto.rs`, `lib/group-media.ts`, `hooks/echo/use-e2ee.ts` | NaCl box (DM, X25519+XSalsa20-Poly1305), AES-GCM (`msg_key_0`, группы), legacy base64 |
| Голосовые | `lib/voice.ts`, `lib/group-upload.ts`, `components/echo/app/chat-input.tsx`, `components/echo/app/message-bubble.tsx` (`VoiceBubble`), `components/echo/app/audio-player-provider.tsx`, `lib/audio-tracks.ts` | запись MediaRecorder, шифрование/загрузка/скачивание, воспроизведение, очередь треков |
| Кэши/БД клиента | `hooks/echo/chat-cache.ts`, `hooks/echo/use-secure-media.ts`, `lib/db.ts` | SQLCipher KV для plaintext-кэша, blob-кэш v3 только для аватаров, secure_store |
| Push | `supabase/functions/send-message-push/index.ts` | вызов из клиента после каждого INSERT, FCM по `device_tokens` |
| Схема | `supabase/migrations/0003…0030` | `messages`/`chats`/`chat_members` в миграциях отсутствуют (созданы вне репозитория); есть политики/индексы (`0004`, `0007`, `0009`, `0015`, `0020`, `0021`) и группы (`0010`–`0012`, `0017`–`0019`) |

### 2.2 База данных: `messages`, `chats`, `chat_members`

**Фактическое состояние (выведено из кода, требует подтверждения `pg_dump` на Этапе 0):**
- `public.messages`: `id uuid`, `sender_id`, `receiver_id`, `content`, `nonce`, `type` (`text|sticker|gif|call_log|voice|file|channel_post`), `status` (`sent|read`), `read_at`, `created_at`, `reply_to_id`, `pinned_at`, `pinned_by`, `kind`, `is_edited`. Для групп `receiver_id = group_id`, для DM — id собеседника.
- Нет `chat_id`/`conversation_id`, нет `seq_id`, нет партиционирования.
- `chats` и `chat_members` как серверные таблицы отсутствуют: `Chat` — клиентская проекция (`hooks/echo/types.ts`), состав групп — в `group_members`. Unread и last message вычисляются клиентом.
- Нет per-user курсора прочтения. У групп статус прочтения отсутствует как класс (комментарий в `use-messages.ts:391`: «у групп нет per-user статуса»). У DM поле `messages.status` — общее на сообщение, а не на получателя/устройство.

**Узкие места:**
1. **Выборка всей истории.** `use-messages.ts:261–270`: `select("*")` + `.or(and(sender_id=uid, receiver_id=chat), and(sender_id=chat, receiver_id=uid))` (или `.eq("receiver_id", groupId)`) + `.order("created_at", ascending: true)` **без limit**. Для чата с 100k сообщений это 100k строк, `Promise.all` по всем расшифровкам и полный JSON в SQLCipher. Деградация линейна по объёму переписки, а не по размеру экрана.
2. **Сортировка/курсор по `created_at`.** Нет уникального монотонного ключа внутри чата: одинаковые timestamp, перестановки при равных значениях, `created_at` не отражает порядок фиксации транзакций; `loadMessageWindow` (`use-messages.ts:442–465`) делает `.lt/.gt("created_at")` — возможны дубли/пропуски на границах.
3. **OR-фильтр по двум колонкам** не покрывается одним индексом эффективно; PostgREST `.or(...)` на 100M-таблице без подходящего композитного индекса даёт seq scan.
4. **Пометка прочитанным пачкой `IN (id…)`.** `use-messages.ts:393–401`: `UPDATE messages SET status='read', read_at=now() WHERE id IN (unreadIds)`. Это (а) переписывает все непрочитанные строки, (б) генерирует WAL/UPDATE-события Realtime на каждую строку, (в) не масштабируется на группу/несколько устройств, (г) гонка с новыми сообщениями. В `use-realtime.ts` каждое такое UPDATE-событие вызывает `debouncedFetchChats()` у всех участников → повторная загрузка 100 сообщений и расшифровка.
5. **Unread на клиенте из последних 100 сообщений.** `use-chat-list.ts:398–421`: `.limit(100)` по всем сообщениям пользователя, затем подсчёт `status !== 'read'`. Если в чате >100 непрочитанных или у пользователя >100 сообщений между чатами — счётчик неверен; чаты без сообщений в последних 100 пропадают. Запрос требует индекса под OR и сортировку по `created_at desc` и при 100M DAU выполняется на каждый realtime-тик.
6. **Дублирование/правка/пин/удаление по `id` без `chat_id`** — при партиционировании по чату потребуют `chat_id` в ключе (см. §3.3).
7. **`status`/`read_at` — не масштабируемая модель статусов.** На 100M DAU нужны курсоры прочтения на пользователя и эфемерные delivery/read-статусы в Redis, а не поля строки.

### 2.3 Доставка и синхронизация в реальном времени

`hooks/echo/use-realtime.ts`:
- Один глобальный канал `global-msgs` с `postgres_changes` **на всю таблицу `messages`** (INSERT/DELETE/UPDATE), плюс `groups`, `group_members`, `group_key_mailbox`, `profiles`. Фильтрация «моё/не моё» — на клиенте после получения события (`nm.receiver_id === uid || isGroupMsg`). При 100k INSERT/s и миллионах подключений Supabase Realtime (logical replication → WAL decode → broadcast всем подписчикам с последующей RLS-проверкой) не рассчитан на такой fan-out; UPDATE прочтения умножает поток.
- `presence`-канал `online-users` (`use-chat-list.ts:560+`) держит глобальное состояние всех онлайн-пользователей; каждый клиент получает полный `sync` при каждом изменении. Стоимость растёт квадратично числу онлайн-пользователей.
- Fallback-polling раз в 20 с (`use-realtime.ts:639+`): `SELECT id, created_at FROM messages WHERE sender_id=uid OR receiver_id=uid ORDER BY created_at DESC LIMIT 1` на каждого активного пользователя. При 30M онлайн это ~1.5M запросов/с только на «пульс», причём без индекса под OR.
- `last_seen` пишется в `profiles` при каждом скрытии окна/выходе, что порождает UPDATE-события в общем `profiles`-потоке.
- Push: клиент сам вызывает Edge Function `send-message-push` после каждого INSERT (`use-messages.ts:633`, `use-network-queue.ts:202`). Нет батчинга/схлопывания, нет проверки «получатель онлайн», нет очереди — при массовой отправке это отдельный вызов функции и FCM-запрос на каждое сообщение.
- При переподключении нет `since_seq`/добора пропущенного: клиент просто перечитывает список чатов и всю историю.

### 2.4 Офлайн-очередь и идемпотентность

`hooks/echo/use-network-queue.ts`:
- Очередь `echo_queue_<uid>` хранится в SQLCipher как **один JSON-блоб**, который перезаписывается целиком при каждом изменении (`cacheSetBounded` — это таймаут, не ограничение размера). При росте очереди — O(n) запись и риск таймаута.
- `findExistingRowId` (`:141–151`) делает `SELECT id FROM messages WHERE sender_id=? AND receiver_id=? AND content=? LIMIT 1` до INSERT. Дедупликация по `content` (шифротексту): дорогой индекс/сравнение больших строк, ложные совпадения/отсутствие индекса, гонки; нет клиентского `client_message_id`.
- Отправка строго последовательная (`for (const item of snapshot)` `:403`): один медленный upload блокирует всю очередь; нет параллелизма/приоритетов и разделения «текст» и «медиа».
- Групповые голосовые: `handleSendVoice` (`use-messages.ts:725–765`) для групп шифрует и загружает сразу, затем делает INSERT; при сбое кладёт в очередь `GroupMediaMeta`, но в `media` нет `outboxPath/remotePath` в формате `PendingMessage`, поэтому очередь не может дослать групповой ГС (комментарий в коде: «очередь для групп пока не умеет v=3 outbox»). Это существующий баг офлайн-досылки, который нужно устранить при унификации пайплайна.

### 2.5 Голосовые сообщения: пайплайн

**Запись (`components/echo/app/chat-input.tsx:257–330`):**
- `getUserMedia({ audio: true })` → `new MediaRecorder(stream, { mimeType: pickRecorderMime() })`. `pickRecorderMime` (`lib/voice.ts:252`) предпочитает `audio/webm;codecs=opus`, но **не задаёт `audioBitsPerSecond`/`sampleRate`/`channelCount`**. Итоговый битрейт определяется браузером/ОС (часто 64–128 kbps, моно/стерео), файл 5 минут может занимать 2–5 МБ вместо 0.5–1 МБ.
- `mr.start(250)`, чанки копятся в `audioChunksRef` (JS-массив) до остановки, затем склеиваются в `Blob`. Нет потоковой отдачи чанков в шифрование/загрузку по мере записи, нет индикации размера/битрейта.
- Ограничение `MAX_VOICE_SECONDS = 300`.

**Шифрование и загрузка (`lib/voice.ts`, `lib/group-upload.ts`):**
- DM: `blob.arrayBuffer()` → `new Uint8Array(...)` → `encryptBytes(pubkey, plain)` через Tauri IPC (`crypto_encrypt_bytes`, NaCl box) → `cipher` целиком в памяти → `putOutboxBlob` (writeFile целиком в AppCache) → `supabase.storage.from("voice").upload(new Blob([cipher]))` целиком. Три полных копии файла в памяти + синхронный IPC-оверхед на каждый байт.
- Группа: `encryptGroupBytes` (WebCrypto AES-GCM, `msg_key_0`) тоже целиком через `arrayBuffer()`; загрузка одним `upload()` без TUS/resume; при обрыве — всё заново.
- Нет прогресса/возобновления загрузки, нет limit на размер (кроме duration), нет стриминга ciphertext в Storage.
- Форматы: `v:2` — сырые байты NaCl box; `v:3`/`enc:'group'` — AES-GCM; старые — `v` отсутствует, base64. Всё это должно читаться и дальше.

**Скачивание и воспроизведение (`lib/voice.ts:155–250`, `lib/audio-tracks.ts`, `audio-player-provider.tsx`):**
- `loadVoiceUrl` → `downloadVoiceBytes`: `createSignedUrl` → `fetch` → `res.arrayBuffer()` (весь файл) → `decryptBytes` (IPC, весь массив) → `URL.createObjectURL`. Воспроизведение начинается только после полного скачивания и расшифровки.
- Кэш — только `voiceUrlCache: Map<string, Promise<string|null>>` в памяти процесса, ключ `voice/<path>`. Нет персистентного кэша (SQLCipher/IndexedDB/AppCache), нет привязки к аккаунту, нет eviction и `revokeObjectURL` — при долгой сессии растёт память. После рестарта/смены чата ГС скачивается и расшифровывается заново.
- `VoiceBubble` (`message-bubble.tsx:365+`) вызывает `buildAudioTrack(...).load()` только в момент нажатия Play. `AudioPlayerProvider` (`audio-player-provider.tsx`) при переходе к следующему треку очереди (autoplay `:234`) вызывает `startTrack(next)` и только тогда `track.load()`. **Предзагрузки следующего ГС нет** (ни метаданных, ни первого чанка, ни ciphertext).
- Blob-кэш `use-secure-media.ts` (v3, SQLCipher) покрывает только аватары (`PERSIST_MAX_BYTES = 2MB`, лимит 40 МБ) и не подключён к голосовым; `voice.ts` использует собственный Map.

### 2.6 Сводная таблица узких мест

| # | Узкое место | Где | Влияние на 100M DAU | Приоритет |
|---|---|---|---|---|
| 1 | Нет `chat_id`/`seq_id` в `messages` | схема | Невозможны keyset, gap-fill, партиционирование, точный порядок | P0 |
| 2 | Загрузка всей истории без limit | `use-messages.ts:261` | O(размер переписки) трафик/CPU/память/батарея | P0 |
| 3 | Глобальный `postgres_changes` на `messages` + UPDATE-шторм | `use-realtime.ts` | Немасштабируемый fan-out, WAL decode, лавина перезагрузок | P0 |
| 4 | Unread на клиенте из `LIMIT 100` | `use-chat-list.ts:398` | Неверные счётчики; тяжёлый запрос на каждый тик | P0 |
| 5 | `UPDATE ... WHERE id IN (unread)` | `use-messages.ts:393` | Массовые UPDATE/WAL/Realtime, гонки | P0 |
| 6 | Нет per-user курсоров/`chat_members` | схема/клиент | Нет групп-read, мультидевайс-синхронизации | P0 |
| 7 | Polling 20 с по OR-запросу | `use-realtime.ts:639` | ~1.5M rps при 30M онлайн | P1 |
| 8 | Глобальный `online-users` presence | `use-chat-list.ts:560` | O(N²) presence-трафик | P1 |
| 9 | `last_seen` в `profiles` | `use-realtime.ts` | UPDATE-шторм в общем канале | P1 |
| 10 | Push Edge Function на каждое сообщение из клиента | `use-messages.ts:633`, queue | FCM/функции не выдерживают; нет coalescing | P1 |
| 11 | Дедуп очереди по `content`, один JSON-блоб, последовательная отправка | `use-network-queue.ts` | O(n) запись, блокировки, дорогой дедуп | P1 |
| 12 | Групповой ГС не досылается из очереди | `use-messages.ts:725+` | Потеря офлайн-отправленного ГС в группе | P1 |
| 13 | MediaRecorder без битрейта/сэмплрейта | `chat-input.tsx:291` | 3–10× лишний трафик и Storage | P1 |
| 14 | Полные `arrayBuffer()` при шифровании/загрузке/воспроизведении | `voice.ts`, `group-upload.ts` | Пиковая память, задержка старта, нет resume | P1 |
| 15 | Нет персистентного кэша ГС и eviction | `voice.ts:109` | Повторные скачивания, утечка blob URL | P2 |
| 16 | Нет предзагрузки следующего ГС | `audio-player-provider.tsx`, `VoiceBubble` | Пауза между голосовыми в автоплее | P2 |
| 17 | `createSignedUrl` + `fetch` на каждый файл | `voice.ts` | Лишний RTT + отсутствие CDN/edge-кэша для ciphertext | P2 |

---

## 3. Целевая архитектура 100M DAU

### 3.1 Модель нагрузки (assumptions, уточняются на Этапе 4)

| Параметр | Допущение | Расчёт |
|---|---|---|
| DAU | 100M | — |
| Одновременно онлайн в пике | 30% | 30M WebSocket-соединений |
| Отправок сообщений на DAU/день | 30 (текст+ГС) | 3B/день → ~35k/s avg, ~105k/s peak (×3) |
| Голосовых от отправок | 3–5% | 90–150M ГС/день |
| Средний размер ГС после Opus 16–24 kbps | 30 с ≈ 60–90 КБ | 5–13 ТБ/день в object storage (ciphertext) |
| Средняя строка `messages` (ciphertext+мета+индексы) | ~0.7 КБ | ~2 ТБ/день данных, ~4 ТБ/день с индексами/WAL |
| Fan-out хинтов | DM 1, группы в среднем 10–30 | ~200–500k хинтов/s peak |
| Активные WS-подписки на чат | 1–3 на клиента | 30–90M логических подписок |

Вывод: один Supabase Postgres/Realtime-проект и один Redis не являются целевой средой. Нужны:
- **шардированный Postgres** (Citus/Yugabyte/managed PostgreSQL с hash-шардированием по `chat_id`) для `messages` и курсоров;
- **Messaging Gateway** (Rust, горизонтально, 200–400 подов по 100–150k WS-соединений);
- **Redis Cluster** (Pub/Sub по чатам + эфемерные ключи presence/typing/delivery) без хранения истины;
- **Object Storage + CDN/edge** для шифротекста ГС/файлов (TUS/multipart);
- **Outbox worker** для публикации хинтов и push-очереди.

### 3.2 Компоненты

```
Клиент (Tauri/Web)
  │  HTTP (RPC/keyset)        WS (hints, typing, presence, read)
  ▼                            ▼
REST/RPC (PostgREST или        Messaging Gateway (Rust/Axum)
Messaging API) ──────────────►  ├─ JWT/JWKS (Supabase)
  │                             ├─ WS Hub (sub/unsub chat_id, backpressure)
  │                             ├─ Redis Pub/Sub мост (только активные чаты узла)
  ▼                             └─ HTTP: send/list/history/read/typing
Postgres (shards by chat_id)          │
  ├─ conversations / chat_members     ▼
  ├─ messages (HASH partitions)   Redis Cluster
  ├─ chat_summary                  ├─ pubsub chat:{chat_id}
  └─ message_outbox ──worker──────►├─ presence / typing / delivery / read (TTL)
        (SKIP LOCKED)              └─ rate-limit счётчики
  │
  └─ Push worker ──► FCM/APNs (coalescing, только offline)

Object Storage (bucket voice/files, ciphertext only)
```

Ключевые принципы (переиспользуют `echo-channel-service`):
- **Истина только в Postgres** (`messages` + `message_outbox`). Redis Pub/Sub — best-effort хинты; пропуск хинта лечится gap-fill по `seq_id`.
- **Эфемерное — только в Redis**: `typing`, `online`, `last_seen`, delivery/read-статусы, счётчики rate-limit. Ни одного UPDATE в Postgres на печать/статус доставки.
- **WS-хинт не содержит контента**: `{type:"hint", chat_id, seq_id, message_id, event:"insert|update|delete", sender_id}`; клиент при необходимости добирает строки через keyset `after_seq`.
- **Клиент подписывается на конкретные `chat_id`** (sub/unsub), gateway подписывает узел в Redis только на чаты, которые есть у локальных клиентов (как `redis_bridge.rs` в `echo-channel-service`).
- **Backpressure**: bounded-очередь на соединение; при переполнении — `lagged {skipped}` и клиент делает gap-fill; медленный клиент отключается.

### 3.3 Модель данных

Эскиз аддитивной миграции `0031_messaging_scale.sql` (финальный DDL — после интроспекции Этапа 0; всё через `IF NOT EXISTS` / `BEGIN … COMMIT` на staging).

```sql
-- 1) Разговор (DM или группа). Для групп id = groups.id (сохраняем receiver_id).
CREATE TABLE IF NOT EXISTS public.conversations (
  id               UUID PRIMARY KEY,
  type             TEXT NOT NULL CHECK (type IN ('dm','group')),
  group_id         UUID UNIQUE REFERENCES public.groups(id) ON DELETE CASCADE,
  dm_key           TEXT UNIQUE,          -- least(uid1,uid2)||':'||greatest(...)
  last_seq         BIGINT NOT NULL DEFAULT 0,
  last_message_at  TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2) Курсор прочтения и состав участников (DM: 2 строки, группа: участники группы).
CREATE TABLE IF NOT EXISTS public.chat_members (
  chat_id       UUID NOT NULL REFERENCES public.conversations(id) ON DELETE CASCADE,
  user_id       UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  last_read_seq BIGINT NOT NULL DEFAULT 0,
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  muted         BOOLEAN NOT NULL DEFAULT false,
  role          TEXT NOT NULL DEFAULT 'member',
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS chat_members_user_chat_idx
  ON public.chat_members (user_id, chat_id);

-- 3) Денормализованная сводка для списка чатов (обновляется в tx отправки).
CREATE TABLE IF NOT EXISTS public.chat_summary (
  chat_id         UUID PRIMARY KEY REFERENCES public.conversations(id) ON DELETE CASCADE,
  last_message_id UUID,
  last_seq        BIGINT NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ,
  last_sender_id  UUID,
  last_type       TEXT,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_summary_recent_idx
  ON public.chat_summary (last_message_at DESC NULLS LAST, chat_id);

-- 4) Outbox: строка создаётся в одной транзакции с сообщением.
CREATE TABLE IF NOT EXISTS public.message_outbox (
  id           BIGSERIAL PRIMARY KEY,
  chat_id      UUID NOT NULL,
  seq_id       BIGINT NOT NULL,
  message_id   UUID NOT NULL,
  event        TEXT NOT NULL CHECK (event IN ('insert','update','delete')),
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,  -- только id/seq/мета, без content/nonce
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  attempts     INT NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS message_outbox_pending_idx
  ON public.message_outbox (next_retry_at, id) WHERE published_at IS NULL;

-- 5) Сообщения: новые колонки (nullable на время backfill).
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS chat_id UUID;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS seq_id BIGINT;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS client_message_id UUID;
ALTER TABLE public.messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS messages_client_id_uidx
  ON public.messages (sender_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
```

**Курсор `seq_id`:**
- Аллокация в транзакции отправки: `UPDATE conversations SET last_seq = last_seq + 1 WHERE id = p_chat_id RETURNING last_seq` (или `INSERT … ON CONFLICT DO UPDATE` в `chat_sequences`). Блокировка — только строка одного чата; разные чаты не конкурируют. Для сверхгорячих групп допустим шардированный счётчик (диапазоны по 1000 seq на шард) — не требуется на старте.
- `seq_id` монотонен и уникален в рамках `chat_id`; глобального порядка нет и не нужно.
- `created_at` остаётся для отображения/сортировки по времени, но **порядок и пагинация — только по `seq_id`**.

**Партиционирование `messages`:**
- Целевое: `PARTITION BY HASH (chat_id)` на 64–256 партиций (virtual shards), с последующим распределением по физическим шардам (Citus/Postgres shards). PK/уникальность: `(chat_id, seq_id)` и `UNIQUE (id, chat_id)`; запросы по одному `id` переводятся на RPC с `chat_id` (у клиента он уже есть в сообщении/чате).
- `message_outbox` — range-партиции по `created_at` (день/неделя), retention 7 дней после публикации; `chat_summary` обновляется точечно.
- Холодные сообщения старше 90 дней (настраиваемо) — в cold storage (S3/Parquet/архивные партиции) с прозрачным API «загрузить ещё»; горячий путь не деградирует.
- Переход с непартиционированной `messages`: создать `messages_partitioned`, включить триггер dual-write/страховочную аллокацию `seq_id` для legacy-INSERT, бэкфилл батчами, сверка счётчиков, короткое окно maintenance на атомарный `ALTER TABLE ... RENAME` (проверено на staging; клиенты в это время получают 503/ретрай из очереди). Альтернатива без rename — Citus-распределение существующей таблицы; выбор фиксируется на Этапе 0 по фактической инфраструктуре.

**RLS и права:**
- `messages`: SELECT/INSERT только через RPC/сервисную роль; `authenticated` не пишет напрямую (после переключения). Политика SELECT — членство в `chat_members` (или через RPC `SECURITY DEFINER` с проверкой `auth.uid()`).
- `chat_members`: пользователь читает только свои строки; изменение `last_read_seq` — только через `mark_chat_read`.
- `message_outbox`: доступ только у `service_role` / gateway; клиент не видит.
- Storage `voice`/`files`: сохранить требование пути `<auth.uid()>/...` (миграции `0007`/`0009`), иначе подписанные URL/RLS сломаются. Для resumable-загрузок использовать presigned multipart URL, выданный сервисом (путь всё равно начинается с uid отправителя).

### 3.4 Атомарные RPC и запросы

Все RPC — `SECURITY DEFINER`, `SET search_path = public`, проверка `auth.uid()`; ошибки в JSON-envelope `{code, message}` по образцу `echo-channel-service`.

| RPC / запрос | Назначение | Ключевые детали |
|---|---|---|
| `ensure_direct_chat(p_peer_id uuid)` | получить/создать `conversations` для DM и 2 строки `chat_members` | `dm_key = least(uid,peer):greatest(uid,peer)`; идемпотентно |
| `send_message(p_chat_id, p_content, p_nonce, p_type, p_reply_to_id, p_client_message_id)` | атомарная отправка | проверка членства; `client_message_id` → при дубле вернуть существующие `(id, seq_id)`; `seq_id = next_seq`; INSERT `messages(chat_id, seq_id, …)`; upsert `chat_summary`; INSERT `message_outbox`; всё в одной tx |
| `fetch_messages_before(p_chat_id, p_before_seq, p_limit)` | страница истории вверх | `WHERE chat_id=? AND seq_id < ? ORDER BY seq_id DESC LIMIT L`; индекс `(chat_id, seq_id DESC)`; клиент разворачивает |
| `fetch_messages_after(p_chat_id, p_after_seq, p_limit)` | gap-fill после reconnect/хинта | keyset вверх; курсор `next_after_seq = max(seq_id)`, `has_more` |
| `fetch_message_window(p_chat_id, p_around_seq, p_before, p_after)` | прыжок к закрепу | два keyset-запроса, без `created_at` |
| `list_chats(p_cursor, p_limit)` | список чатов | `chat_members` → `chat_summary`/`conversations`; `unread = GREATEST(last_seq - last_read_seq, 0)`; превью последнего сообщения клиент расшифровывает сам; keyset по `(last_message_at, chat_id)` |
| `mark_chat_read(p_chat_id, p_seq)` | курсор прочтения | `UPDATE chat_members SET last_read_seq = GREATEST(last_read_seq, p_seq)`; монотонно; дополнительно паблиш `read` в Redis (для галочек) |
| `edit_message(p_chat_id, p_message_id, p_content, p_nonce)` | правка | по `(chat_id, id)`; outbox `event='update'` |
| `delete_message(p_chat_id, p_message_id)` | удаление | outbox `event='delete'` |
| `pin_message(p_chat_id, p_message_id, p_pin bool)` | пин | по `(chat_id, id)` |
| `fetch_reply_targets(p_chat_id, p_ids uuid[])` | родители ответов | `WHERE chat_id=? AND id = ANY(?)` |

**Unread и список чатов:**
- `unread` — разница курсоров: `conversations.last_seq - chat_members.last_read_seq`; точное число для бейджа при желании можно ограничить `LEAST(..., 99)` (UI всё равно показывает `99+`).
- Список чатов не читает `messages` вовсе (кроме, при необходимости, одного `LATERAL` по `(chat_id, seq_id DESC)` для превью); при 100M DAU превью расшифровывается лениво только для видимых строк.
- Группы: при изменении `group_members` триггер синхронизирует `chat_members`; при удалении участника — удаление строки (история остаётся у остальных). DM `chat_members` создаются в `ensure_direct_chat` и бэкфиллятся из существующих пар.

**Gap-fill и синхронизация клиента:**
1. Клиент хранит для каждого чата `max_seq` (последний полученный) и `last_read_seq`.
2. На старте/после reconnect — `fetch_messages_after(chat_id, max_seq, 100)` в цикле до `has_more=false`.
3. На WS-хинт `{seq_id}`: если `seq_id == max_seq + 1` — применить; если `> max_seq + 1` — `fetch_messages_after(max_seq)`; если `<= max_seq` — игнор (дубль).
4. Событие `lagged {skipped}` трактуется как разрыв — догрузка по всем открытым/недавним чатам.
5. Локальная очередь: после успешного `send_message` временный id заменяется серверным `(id, seq_id)`; при рестарте `client_message_id` в очереди даёт идемпотентность без запроса по `content`.

### 3.5 Realtime: Rust Messaging Gateway

Отдельный сервис (`echo-messaging-gateway/`, по образцу `echo-channel-service`: Axum + sqlx + redis-rs + jsonwebtoken/JWKS + Prometheus).

**HTTP API (v1):**
- `POST /v1/chats/{chat_id}/messages` — прокси/вызов `send_message` (или клиент ходит в RPC напрямую на первом этапе); возвращает `{id, seq_id, created_at}`.
- `GET /v1/chats` — `list_chats` (keyset).
- `GET /v1/chats/{chat_id}/messages?before_seq=&after_seq=&limit=` — keyset-история/gap-fill (единый контракт).
- `POST /v1/chats/{chat_id}/read` — `mark_chat_read` + Redis-событие `read`.
- `POST /v1/chats/{chat_id}/typing` — Redis `typing:{chat_id}:{user_id}` TTL 5 с (без БД).
- `POST /v1/chats/{chat_id}/presence` / heartbeat через WS — Redis `presence:user:{id}` TTL 60 с.
- `POST /v1/media/voice/multipart` (или presigned URL) — выдача presigned multipart/TUS для шифротекста ГС.
- `GET /healthz`, `/readyz`, `/metrics`.

Авторизация: Bearer JWT Supabase, проверка подписи по JWKS, `sub = user_id`; членство в чате проверяется в SQL при каждом запросе/подписке (кэш членства в Redis TTL 60 с с инвалидацией при изменениях состава).

**WebSocket `/v1/ws`:**
- Фрейм `auth {token}` → `authenticated`; heartbeat ping/pong (25 с / 75 с), как в `echo-channel-service`.
- `sub {chat_id, since_seq?}` / `unsub {chat_id}`; `unsubscribed`/`subscribed`; `error`.
- Сервер подписывает узел на Redis-канал `chat:{chat_id}` только когда есть ≥1 локальный подписчик (refcount), отписывает при zero (мост `redis_bridge`).
- Исходящие: `hint {chat_id, seq_id, message_id, event}`; `typing {chat_id, user_id, ttl_ms}`; `presence {user_id, online, last_seen?}`; `delivery {chat_id, message_id, state}`; `read {chat_id, user_id, seq_id}`; `lagged {skipped}`.
- Bounded-очередь на соединение (например, 256 фреймов); при переполнении — дроп соединения с close-кодом, клиент переподключается и делает gap-fill. Никакой блокировки других клиентов.
- Мультидевайс: `hint` уходит во все соединения пользователя; эфемерные события — по подписке на чат.

**Outbox worker:**
- Поллинг пачками: `SELECT … FROM message_outbox WHERE published_at IS NULL AND next_retry_at <= now() ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED` (как в `echo-channel-service`).
- Публикация `PUBLISH chat:{chat_id} {chat_id, seq_id, message_id, event}` в Redis; успех → `published_at = now()`. Ошибка → `attempts++`, экспоненциальный backoff (`next_retry_at`), алерт по лагу.
- `payload` не содержит `content`/`nonce`; только идентификаторы и мета.
- Обновления/удаления/пины/прочтения-агрегаты идут тем же outbox (для `read` в БД не пишем per-event — публикуется gateway напрямую из `mark_chat_read`; при недоступности Redis галочка «дочитано» восстановится из `chat_members.last_read_seq` при следующем list/history).
- Push worker читает outbox/очередь push: проверяет `presence:user:{id}` в Redis; если получатель онлайн — push не отправляется; офлайн — схлопывает несколько сообщений в один push на чат (debounce 2–5 с), отправляет через FCM/APNs батчами, ретраит. Клиент больше не вызывает `send-message-push`.

**Эфемерные статусы (только Redis):**
- `typing:{chat_id}:{user_id}` — TTL 5 с, обновляется gateway; клиент видит по WS.
- `presence:user:{id}` — heartbeat TTL 60 с; `last_seen` хранится тут же (без записи в `profiles`); опционально батчевый асинхронный флаш «последний визит» раз в N минут, если нужен офлайн-показ.
- `delivery`/`read` тики: DM — из `chat_members.last_read_seq` (истина) + мгновенный WS-ивент; группы — агрегированный «прочитано N участниками» в Redis (ZSET/счётчик с TTL), не в Postgres.
- `online-users` глобальный presence-канал Supabase удаляется; список «кто онлайн» из чата получается через WS/presence по `chat_id` или gateway endpoint (Redis MGET по участникам) с батчингом.

### 3.6 Масштабирование ГС

**Запись и кодирование:**
- Явные параметры: Opus, mono, 16 kHz (речь), `audioBitsPerSecond: 20000` (диапазон 16–24 kbps) через `MediaRecorder` (где поддерживается) или `AudioWorklet` + WASM/нативный Opus-энкодер (Tauri) для детерминированного битрейта на всех платформах. 300 с ≈ 0.6–0.9 МБ вместо 2–5 МБ.
- Запись чанками (например, по 2–4 с) сразу в локальный файл outbox; UI показывает длительность/размер; отмена удаляет файл. Никакого накопления всех чанков в JS-массиве.
- MIME/кодек в метаданных: `audio/ogg;codecs=opus` или `audio/webm;codecs=opus` + `sampleRate`, `channels`, `bitrate`.

**Формат E2EE v4 (чанковый, обратно совместимый):**
- Заголовок (в `content` plaintext JSON): `{v:4, enc:"dm"|"group", path, mime, duration, size, chunkSize:65536, noncePrefix, chunks, to, groupId?}`. Для DM в заголовок не кладём ключи; ключ выводится из X25519 shared secret (`sender_priv × receiver_pub`, уже есть в Rust `crypto.rs`), HKDF-SHA256 → ключ AEAD. Шифрование потока — XChaCha20-Poly1305 secretstream (libsodium) или AES-256-GCM с nonce = `noncePrefix || counter_be64`; каждый чанк — отдельный кадр с тегом. Для групп — AES-256-GCM на `msg_key_0`, nonce = `noncePrefix || counter_be64`.
- Rust-команды: `crypto_stream_encrypt_begin/write/finalize` и `crypto_stream_decrypt_range(path, offset, len)` (или чтение чанка по индексу) — без копирования всего файла через IPC; границы чанков позволяют расшифровать первый чанк и начать воспроизведение до окончания загрузки.
- Legacy `v:1` (base64), `v:2` (NaCl box raw), `v:3` (group AES-GCM) остаются в `lib/voice.ts`/`lib/group-media.ts` без изменений; новые ГС пишутся как `v:4` за флагом `VOICE_V4_ENABLED` (клиентский и серверный rollout).

**Реализация v4 (первый инкремент):** `lib/voice-v4.ts` записывает ECV4-контейнер с 256-КБ аутентифицированными блоками и зашифрованным порядковым номером. Для DM Tauri-команды `voice_v4_encrypt_chunk`/`voice_v4_decrypt_chunk` выводят AES-256-GCM ключ из X25519 shared secret через HKDF-SHA256 и случайную 16-байтовую соль потока; группы используют AES-GCM с `msg_key_0`. `NEXT_PUBLIC_VOICE_V4_ENABLED` выключен по умолчанию. Сейчас блоки вызываются по IPC по одному, весь контейнер собирается в памяти, а скачивание/дешифрование для playback остаётся цельным. Поэтому описанные выше file-stream команды, Range playback и bounds памяти остаются работой этапа, а не свойствами текущего инкремента.

**Загрузка:**
- Шифрование чанков потоково (Rust читает файл чанками 64 КБ → шифрует → пишет в outbox-файл/стрим). Для DM ключ/шифр живут в Rust; JS оперирует только метаданными.
- Загрузка resumable: TUS или S3 multipart через presigned URLs (gateway выдаёт URL для пути `<uid>/voice/<uuid>.enc`, сохраняя RLS-требование). Прогресс по чанкам, продолжение после обрыва/рестарта, параллельная загрузка 2–4 частей.
- Очередь унифицирована для DM и групп: `PendingMessage.media` с `outboxPath`, `remotePath`, `nonce`, `chunks`, `uploadId`/`etag[]`; текст и медиа — независимые воркеры (медиа не блокирует текст). Метаданные очереди — нормализованная таблица в SQLCipher (или компактные записи), а не один перезаписываемый JSON на всё; `client_message_id` — ключ идемпотентности.

**Скачивание, расшифровка, воспроизведение:**
- `createSignedUrl`/presigned GET (или gateway-прокси) → Range-запросы по чанкам; расшифровка первого чанка → немедленный старт воспроизведения (MSE/WebAudio/нативный плеер с фидом декодированных кадров); остальные чанки догружаются и расшифровываются параллельно (2–4 в полёте).
- Прогресс/буферизация видны в `VoiceBubble` и мини-плеере; при seek в незагруженную область — Range-загрузка с нужного чанка.

**Кэши:**
- L1: память, ограниченный LRU по байтам (например, 32–64 МБ) с `URL.revokeObjectURL` при вытеснении/смене аккаунта.
- L2 (Tauri): AppCache-файлы, ключ `(account_id, bucket, path, nonce, v)`; хранить **шифротекст** (безопасно и компактно) + индекс метаданных в SQLCipher (path, размер, last_played, pinned); при воспроизведении расшифровывать чанки на лету. Опционально — кэш расшифрованных первых чанков/превью с шифрованием at-rest ключом аккаунта; лимит 256–512 МБ, LRU-вытеснение, очистка при logout.
- L2 (браузер без Tauri): Cache API/IndexedDB хранит **ciphertext** (не plaintext); расшифровка в памяти. `use-secure-media`-подобный механизм учёта размера/эвикции.
- Предзагрузка: при старте воспроизведения ГС в чате — тихо предзагружать первый чанк следующего голосового из очереди (`getAudioQueue`) и, при Wi-Fi/зарядке, следующие 1–2; для входящих — префетч первого чанка последнего непрослушанного ГС после открытия чата (низкий приоритет, отменяется при скролле/уходе). Предзагрузка не должна расшифровывать весь файл и не должна конкурировать с текстовыми запросами.
- Дополнительно: для Storage ciphertext можно включить CDN/edge-кэш и HTTP `Cache-Control` (байты уже E2EE, ключ у клиента) — снижает RTT и стоимость signed URL.

### 3.7 Наблюдаемость и SLO

Метрики (Prometheus, имена в стиле `channel_*`):
- `message_send_seconds{type}`, `message_send_errors_total{code}`;
- `message_history_seconds{path="before|after|window"}`, `message_history_rows_total`;
- `message_outbox_lag_seconds`, `message_outbox_pending`, `message_outbox_publish_errors_total`;
- `ws_connections`, `ws_subscriptions`, `ws_frames_dropped_total`, `ws_lagged_total`, `ws_reconnect_total`;
- `chat_list_seconds`, `chat_read_seconds`;
- `push_sent_total`, `push_skipped_online_total`, `push_coalesced_total`;
- `voice_encrypt_seconds`, `voice_upload_bytes`, `voice_upload_retries_total`, `voice_first_play_seconds`, `voice_cache_hit_ratio`, `voice_prefetch_hit_ratio`;
- `redis_pubsub_lag_seconds`, `db_replication_lag_seconds`.

Алерты: outbox lag > 5 с (warning) / 30 с (critical); p95 send > 50 мс 5 мин; p95 history > 80 мс 5 мин; WS disconnect rate > 2%/мин; gap-fill после lagged > 1% сессий; voice first-play p95 > 500 мс; cache hit < 60%; Redis memory > 80%.

---

## 4. Поэтапная миграция без потери переписок

Каждый этап — отдельная ветка/PR, фича-флаг, обратимость. Никаких разрушающих изменений (DROP COLUMN/таблиц, удаление legacy-путей) до прохождения стабилизационного окна (минимум 2 недели после 100% rollout).

### Этап 0 — Аудит, baseline, индексы (1–2 дня)
- Снять `pg_dump --schema-only` для `messages`, `profiles`, `groups`, `group_members`, существующих индексов/RLS/триггеров; зафиксировать baseline-миграцию (как в `CHANNELS.md`).
- Замерить baseline: `EXPLAIN (ANALYZE, BUFFERS)` для запросов истории/списка/unread; размеры таблиц; latency p95; число realtime-событий.
- Добавить только безопасные индексы (если отсутствуют): `(receiver_id, created_at)`, `(sender_id, created_at)`, `(created_at)`; проверить план OR-запросов.
- Зафиксировать все точки записи в `messages`: `use-messages.ts` (send/edit/voice), `use-network-queue.ts` (queue), `send-message-push` (только чтение), group voice insert, forward.
- Критерии: DDL в репозитории; baseline-числа сохранены; ни один экран не сломан.

### Этап 1 — `chat_id`/`seq_id`, курсоры, RPC, keyset (3–5 дней)
- Миграция `0031_messaging_scale.sql`: `conversations`, `chat_members`, `chat_summary`, `message_outbox`, колонки `chat_id`, `seq_id`, `client_message_id`; RLS; RPC `ensure_direct_chat`, `send_message`, `fetch_messages_before/after/window`, `list_chats`, `mark_chat_read`, `edit/delete/pin_message`.
- Бэкфилл батчами: DM-пары → `conversations`/`chat_members`; группы → `conversations`/`chat_members` из `group_members`; `chat_id`/`seq_id` для существующих `messages` по `created_at, id` в рамках чата; `chat_summary` из последних сообщений. Триггер-страховка на legacy INSERT (аллокация `seq_id`) на время dual-write.
- Клиент: `fetchMessages` переходит на keyset (`before_seq`, `limit=50`, подгрузка старых по скроллу); `loadMessageWindow` — на `fetch_message_window`; `handleSendMessage`/очередь — на `send_message` с `client_message_id`; `mark_chat_read` вместо `UPDATE IN (ids)`; `fetchChats` — на `list_chats` (unread из курсоров).
- Флаги: `MESSAGING_V2_READ`, `MESSAGING_V2_SEND` (постепенно 5% → 100%); при выключенном — старый путь. Dual-read сравнение списков/счётчиков.
- Критерии: история любого чата грузится страницами, p95 < 80 мс на staging; unread совпадает для >100 непрочитанных; повторная отправка с тем же `client_message_id` не создаёт дубль; группы имеют per-user unread; старые сообщения читаются.

### Этап 2 — Партиционирование, outbox, Messaging Gateway (4–7 дней)
- Вынести `echo-messaging-gateway/` по образцу `echo-channel-service`: JWT/JWKS, HTTP-эндпоинты, WS `/v1/ws`, Redis-мост (refcount подписок), outbox worker `SKIP LOCKED`, метрики/алерты.
- Переключить чтение списка/истории и отправку на gateway (или оставить RPC, gateway — для WS/эфемерного); ввести `seq_id`-хинты и `after_seq` gap-fill на клиенте; удалить `postgres_changes` на `messages`/`groups`/`profiles` после стабилизации.
- `typing`/`online`/`last_seen`/delivery/read — только Redis; удалить глобальный `online-users` presence и polling 20 с; удалить запись `last_seen` в `profiles` (или перевести в редкий батч).
- Push: перенести в outbox/push-worker с проверкой presence и coalescing; убрать клиентский вызов `send-message-push`.
- Партиционирование `messages` по HASH(`chat_id`) (или Citus) по playbook из §3.3: новая таблица → dual-write/бэкфилл → сверка → переключение. Outbox — range-партиции + retention.
- Критерии: 2 узла gateway, reconnect с пропуском хинтов → gap-fill без потерь/дублей; outbox lag p95 < 1 с; p95 send < 50 мс, history < 80 мс на целевом стенде; 100k WS на кластер без роста памяти; алерты работают.

### Этап 3 — ГС: Opus, чанковый E2EE v4, стриминг, кэш, предзагрузка (4–6 дней)
- Запись: явный Opus 16–24 kbps mono 16 kHz, чанки на диск, лимит 300 с; fallback на MediaRecorder с `audioBitsPerSecond` (где поддерживается).
- Rust stream-команды v4 (DM: X25519+HKDF+AEAD-чанки; группа: AES-GCM-чанки `msg_key_0`); чтение `v:1`/`v:2`/`v:3` сохраняется.
- Загрузка: TUS/multipart presigned, прогресс/resume; унифицированная очередь для DM и групп (чинит групповой ГС), нормализованные записи очереди, независимые воркеры текст/медиа.
- Воспроизведение: Range/чанковая загрузка, старт по первому чанку, `AudioPlayerProvider` и `VoiceBubble` показывают буферизацию/прогресс; seek в незагруженное.
- Кэш: L1 LRU с `revokeObjectURL`, L2 ciphertext-кэш в AppCache (Tauri) с LRU-лимитом и привязкой к аккаунту; browser fallback — Cache API/IDB с ciphertext.
- Предзагрузка следующего ГС (первый чанк/следующие 1–2 на Wi-Fi) и мягкий префетч последнего непрослушанного.
- Критерии: размер 60 с ГС ≤ ~200 КБ; p95 первого звука < 300 мс (кэш < 150 мс); обрыв загрузки продолжается с чанка; перезапуск приложения не перекачивает закэшированные ГС; автоплей следующего без паузы > 150 мс; память стабильна после 100 прокруток чата.

### Этап 4 — Нагрузка, rollout, вывод legacy (3–5 дней)
- k6: HTTP keyset list/history (10k rps), send (5k rps), WS 100k соединений/кластер, hint latency, reconnect storm; pgbench на `fetch_messages_before/after`, `list_chats`, `send_message`; сценарий ГС: параллельные upload/download, first-play.
- Подготовлены k6/pgbench сценарии в `echo-messaging-service/loadtest/`; локальные прогоны не выполнены (нет Docker, k6, pgbench, psql и staging доступа). Требуемые команды, ограничения измерения hint и execution record — в его README. SLO остаются неподтверждёнными до staging.
- План rollout 5% → 25% → 100% и rollback описан в loadtest runbook. Клиентские `NEXT_PUBLIC_*` флаги build-time; cohort rollout и rollback требуют release оператора, live evidence отсутствует.
- Вывод legacy остаётся заблокирован до ≥2 недель стабильности и отдельного review: прямой INSERT, Realtime/polling, legacy-колонки и outbox-партиции пока не меняются.
- Статус: артефакты и документация подготовлены; SLO, soak с обрывами, rollout/rollback и legacy retirement не подтверждены/не выполнены без staging и стабилизационного окна.

### Rollback по этапам
- Этап 1: флаги чтения/отправки выключаются независимо; legacy-колонки и пути записи живы; backfill идемпотентен и перезапускаем.
- Этап 2: gateway можно выключить и вернуться на RPC + Supabase Realtime на время инцидента (старые подписки не удаляем до 100% rollout + 2 недели); outbox продолжает накапливаться и публикуется после восстановления; Redis потерян → эфемерные статусы теряются (допустимо), история/хинты восстанавливаются gap-fill.
- Этап 3: `VOICE_V4_ENABLED=false` возвращает v2/v3 запись; v4-файлы остаются читаемыми (клиент поддерживает оба формата); кэш можно очистить без потери данных (истина в Storage).
- Этап 4: деструктивные шаги только после стабилизационного окна и отдельного PR.

---

## 5. Риски и открытые вопросы

| Риск | Митигация |
|---|---|
| `messages` создана вне миграций, фактическая схема/индексы/RLS неизвестны | Этап 0: `pg_dump --schema-only`, `EXPLAIN`; baseline-миграция; ничего не удалять |
| Партиционирование/rename `messages` требует окна обслуживания | dual-write + бэкфилл + проверка на staging; короткий maintenance с ретраями очереди; альтернатива Citus |
| Потеря совместимости старых клиентов | legacy-колонки и старый путь живут до конца rollout; новые RPC не ломают прямые запросы |
| `seq_id`-контеншн на сверхгорячей группе | одна строка `conversations` на чат; при необходимости — шардированные диапазоны `seq` |
| Redis Pub/Sub не durable | истина в outbox + gap-fill по `seq_id`; хинт — только ускоритель |
| Утечка plaintext через кэш ГС | хранить в L2 ciphertext; plaintext только в памяти/зашифрованном at-rest кэше; очистка при logout |
| Размер v4-заголовка/совместимость | заголовок в `content` как раньше; читать v1–v4; флаг на запись |
| Push-шторм/стоимость FCM | presence-фильтр, coalescing, батчи, ретраи; лимиты на пользователя |
| Hashing по `chat_id` + запросы по `id` | все точечные операции через RPC с `chat_id`; клиент уже имеет `chat_id` контекста |
| Отсутствие Docker/нагрузочного стенда локально | нагрузочные критерии явно помечаются как требующие staging/Docker (как в Фазе 5) |

Открытые вопросы для Этапа 0/1:
1. Точный список колонок/индексов/RLS/триггеров `messages` и наличие таблицы `chats` в продовой БД.
2. Целевая инфраструктура шардирования: Citus / управляемый Postgres shards / собственная федерация; допустимое окно maintenance.
3. Нужно ли хранить `last_seen` офлайн (если да — батчевый флаш, не per-visibility UPDATE).
4. Политика хранения истории (90 дней горячей + cold archive) и требования к экспорту.
5. Поддержка Opus-энкодера в web-сборке (WASM vs MediaRecorder-only) и минимальная версия Tauri/WebView.

---

## 6. Приложение: соответствие «проблема → изменение»

| Файл/место | Сейчас | Целевое |
|---|---|---|
| `hooks/echo/use-messages.ts:261` | `select("*")` всей истории, OR, `created_at` | `fetch_messages_before/after` по `(chat_id, seq_id)`, limit 50, keyset |
| `hooks/echo/use-messages.ts:393` | `UPDATE … IN (unreadIds)` | `mark_chat_read(chat_id, seq)` |
| `hooks/echo/use-messages.ts:548` | прямой INSERT `messages` | `send_message` RPC с `client_message_id` |
| `hooks/echo/use-messages.ts:725` | групповой ГС мимо очереди | единая очередь v4 + TUS/multipart |
| `hooks/echo/use-realtime.ts` | глобальный `postgres_changes`, polling 20с, `last_seen` в profiles | WS Messaging Gateway, hint + gap-fill, Redis presence |
| `hooks/echo/use-chat-list.ts:398` | `LIMIT 100` + unread на клиенте | `list_chats` из `chat_members`/`chat_summary` |
| `hooks/echo/use-chat-list.ts:560` | глобальный presence `online-users` | эфемерный presence через gateway/Redis |
| `hooks/echo/use-network-queue.ts:141` | дедуп по `content`, JSON-блоб, sequential | `client_message_id`, нормализованная очередь, параллельные воркеры |
| `lib/voice.ts:87,141,198,215` | полные `arrayBuffer()` | чанковый стриминг Rust/WebCrypto, Range-загрузка |
| `lib/voice.ts:109` | unbounded Map blob URL в памяти | L1 LRU + L2 ciphertext-кэш |
| `components/echo/app/chat-input.tsx:291` | MediaRecorder без битрейта | Opus 16–24 kbps mono 16 kHz, чанки |
| `components/echo/app/audio-player-provider.tsx` | загрузка только по Play/next | предзагрузка первого чанка следующего ГС |
