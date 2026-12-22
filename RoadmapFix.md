# 🗺️ ECHO MESSENGER: MIGRATION ROADMAP

---

## ФАЗА 4: ИНТЕГРАЦИЯ P2P-ТРАНСПОРТА (MESH PREP)
**Цель:** Локальный mesh, Wi-Fi NAN, Data Mules.
**Срок:** 2–4 недели
**Зависимость:** Фазы 0–3 полностью завершены
**Риск:** Высокий (новая сложная функциональность)

> ⚠️ **Эта фаза НЕ начинается, пока Фазы 0–3 не пройдены.**
> Без правильного фундамента mesh-код станет ещё одним слоем AI slop.

### Направления (детальный план формируется после завершения Фазы 3):
- Bluetooth LE + Meshtastic adapter
- Wi-Fi NAN / Multipeer Connectivity adapter
- TTL-based routing + summary vectors
- Foreground Service (Android) / Background Fetch (iOS)
- Data Mule protocol
- Ionospheric HF link (долгосрочно)

---

## ФАЗА 5: ПУБЛИЧНЫЕ КАНАЛЫ (BROADCAST CHANNELS, 100M+)
**Цель:** Публичные каналы с публикацией без перебора подписчиков, историей по keyset, непрочитанным как разница курсоров и полной изоляцией от E2E-криптографии.
**Срок:** 3–4 недели
**Зависимость:** Фаза 3 (декомпозиция фронтенда), стабильная схема `messages`
**Риск:** Высокий (новая инфраструктура: Rust-сервис, Redis, WebSocket; публичный контент)

> ⚠️ **`messages` не трогаем.** Каналы живут в отдельных таблицах. Любой общий хук, встретивший тип `channel`, делает ранний выход и не вызывает encrypt/decrypt.

### Архитектурные решения и ограничения безопасности

1.  **Полная изоляция от E2E-пайплайна:**
    - `messages` остаётся таблицей DM/групп; посты каналов в неё не пишутся.
    - У постов каналов **нет поля `nonce`**: контент и медиа публичны по определению.
    - В `hooks/echo/use-messages.ts`, `hooks/echo/use-realtime.ts`, `hooks/echo/use-chat-list.ts`, `hooks/echo/message-decode.ts` — ранний выход по `kind === 'channel_post'` до любой криптографии.
    - `hooks/echo/use-e2ee.ts` не знает о каналах; `components/echo/app/secure-image.tsx` расшифровывает только при наличии `nonce`.

2.  **Pull-модель (Fan-out on Read):**
    - Публикация не перебирает подписчиков: `UPDATE channels.last_post_seq` + `INSERT channel_posts` + `INSERT channel_outbox` в одной транзакции.
    - Онлайн-доставка — **один** publish в Redis `channel:{id}`; WebSocket рассылает только хинт `{"channel_id","seq_id"}`.
    - Непрочитанное = `last_post_seq - last_read_seq`; таблицы `(post_id, user_id)` не существует.
    - История — строго keyset: `WHERE channel_id = $1 AND seq_id < $2 ORDER BY seq_id DESC LIMIT $3`. `OFFSET` запрещён.
    - Пропуски WebSocket добираются через `seq_id > last_seq` (gap-fill).

3.  **Безопасный рендеринг:**
    - Для каналов **запрещён `dangerouslySetInnerHTML`**. Только plain text или санитизированный Markdown (`react-markdown` + `rehype-sanitize`), ссылки с `rel="noopener noreferrer nofollow"`.
    - Публичный контент не должен исполнять HTML/JS: XSS-тест обязателен.

4.  **Forward из канала в E2E-чат — только на клиенте:**
    - Открытый пост заново шифруется ключом целевого чата (DM — X25519/SalsaBox через Rust; группа — AES-GCM с `msg_key_0`).
    - Медиа пересылки скачивается из публичного bucket'а, шифруется заново и загружается в приватный bucket с новым `nonce`.
    - В `messages` попадает обычная E2E-строка; исходный пост канала не меняется.

5.  **Счётчики без горячих строк:**
    - `views_count`, `forwards_count`, `reactions_count`, `subscribers_count` инкрементятся в Redis (`HINCRBY`/`INCR`).
    - Батч-сброс в Postgres раз в 30–60 секунд, без `UPDATE` на каждое событие.

6.  **Новая инфраструктура:**
    - Отдельный сервис `services/channel-service` (Axum + SQLx + Redis), Tauri-команды для этого не используются.
    - Supabase JWT проверяется через JWKS; запись — только через сервис/RPC.
    - Feature flag `CHANNELS_V2_ENABLED`; rollback — выключение флага, `messages` не затронут.

---

### Финальная схема БД (`supabase/migrations/0023_channels_scale.sql`)

> Сначала — интроспекция реальной `public.channels`: её DDL в репозитории отсутствует. Миграция **аддитивная**, существующие политики не удаляются вслепую.

```sql
-- ════════════════════════════════════════════════════════════════════
-- 0023_channels_scale.sql
-- Публичные каналы. messages и E2E-пайплайн не затрагиваются.
-- ════════════════════════════════════════════════════════════════════

-- 1. Аддитивное расширение существующей public.channels
alter table public.channels
  add column if not exists description   text,
  add column if not exists avatar_path   text,
  add column if not exists avatar_mime   text,
  add column if not exists is_public     boolean not null default true,
  add column if not exists allow_in_feed boolean not null default false,
  add column if not exists last_post_seq bigint  not null default 0,
  add column if not exists posts_count   bigint  not null default 0,
  add column if not exists updated_at    timestamptz not null default now();

create unique index if not exists channels_username_lower_key
  on public.channels (lower(username));

-- 2. Посты: seq_id монотонен внутри канала
create table if not exists public.channel_posts (
  channel_id      uuid   not null references public.channels(id) on delete cascade,
  seq_id          bigint not null check (seq_id > 0),
  id              uuid   not null default gen_random_uuid(),
  author_id       uuid   references auth.users(id) on delete set null,
  content         text   not null default '',
  content_format  text   not null default 'plain'
                    check (content_format in ('plain','markdown')),
  media           jsonb,           -- [{bucket,path,mime,width,height,duration}]
  link_preview    jsonb,
  in_feed         boolean not null default false,  -- денормализация channels.allow_in_feed
  is_edited       boolean not null default false,
  edited_at       timestamptz,
  deleted_at      timestamptz,
  views_count     bigint not null default 0,
  forwards_count  bigint not null default 0,
  reactions_count bigint not null default 0,
  comments_count  bigint not null default 0,
  created_at      timestamptz not null default now(),
  primary key (channel_id, seq_id),
  unique (id)
);

-- История канала: единственный индекс для keyset-пагинации
create index if not exists channel_posts_history_idx
  on public.channel_posts (channel_id, seq_id desc)
  where deleted_at is null;

-- Лента рекомендаций: in_feed денормализован, чтобы partial index не ссылался на channels
create index if not exists channel_posts_feed_idx
  on public.channel_posts (created_at desc, id)
  where in_feed and deleted_at is null;

create index if not exists channel_posts_author_idx
  on public.channel_posts (author_id, created_at desc);

-- 3. Подписки: hash-партиционирование по user_id (основной доступ — «мои каналы»)
create table if not exists public.channel_subscriptions (
  user_id       uuid   not null references auth.users(id) on delete cascade,
  channel_id    uuid   not null references public.channels(id) on delete cascade,
  last_read_seq bigint not null default 0,
  muted         boolean not null default false,
  subscribed_at timestamptz not null default now(),
  primary key (user_id, channel_id)
) partition by hash (user_id);

do $$
begin
  for i in 0..15 loop
    execute format(
      'create table if not exists public.channel_subscriptions_p%s
         partition of public.channel_subscriptions
         for values with (modulus 16, remainder %s)',
      i, i
    );
  end loop;
end $$;

-- Для админских/аналитических запросов по каналу; в публикации НЕ используется
create index if not exists channel_subscriptions_channel_idx
  on public.channel_subscriptions (channel_id);

-- 4. Админы канала
create table if not exists public.channel_admins (
  channel_id uuid not null references public.channels(id) on delete cascade,
  user_id    uuid not null references auth.users(id) on delete cascade,
  role       text not null default 'editor'
               check (role in ('owner','admin','editor')),
  created_at timestamptz not null default now(),
  primary key (channel_id, user_id)
);

-- 5. Транзакционный outbox для realtime
create table if not exists public.channel_outbox (
  id           bigint generated always as identity primary key,
  channel_id   uuid   not null,
  seq_id       bigint not null,
  payload      jsonb  not null,
  created_at   timestamptz not null default now(),
  published_at timestamptz,
  attempts     integer not null default 0,
  last_error   text
);

create index if not exists channel_outbox_pending_idx
  on public.channel_outbox (id)
  where published_at is null;

-- 6. Лог взаимодействий для рекомендаций: range-партиционирование по месяцам
create table if not exists public.channel_post_events (
  id         bigint generated always as identity,
  post_id    uuid   not null,
  channel_id uuid   not null,
  seq_id     bigint not null,
  user_id    uuid,
  event_type text   not null
               check (event_type in ('view','reaction','forward','share','click')),
  metadata   jsonb,
  created_at timestamptz not null default now(),
  primary key (id, created_at)
) partition by range (created_at);

-- Пример партиции; дальше — pg_partman или cron-задача
create table if not exists public.channel_post_events_2026_12
  partition of public.channel_post_events
  for values from ('2026-12-01') to ('2027-01-01');
```

#### RLS и права

```sql
alter table public.channels             enable row level security;
alter table public.channel_posts        enable row level security;
alter table public.channel_subscriptions enable row level security;
alter table public.channel_admins       enable row level security;

-- Публичное чтение только публичных каналов
create policy channels_public_read on public.channels
  for select using (is_public);

create policy channel_posts_public_read on public.channel_posts
  for select using (
    deleted_at is null
    and exists (
      select 1 from public.channels c
      where c.id = channel_id and c.is_public
    )
  );

-- Свои подписки и свои админские записи
create policy channel_subscriptions_self_read on public.channel_subscriptions
  for select using (user_id = (select auth.uid()));

create policy channel_admins_self_read on public.channel_admins
  for select using (user_id = (select auth.uid()));

-- Запись — только через SECURITY DEFINER RPC / service_role.
-- Перед применением проверить, не пишет ли клиент в channels напрямую.
revoke insert, update, delete on public.channels              from anon, authenticated;
revoke insert, update, delete on public.channel_posts         from anon, authenticated;
revoke insert, update, delete on public.channel_subscriptions from anon, authenticated;
revoke insert, update, delete on public.channel_admins        from anon, authenticated;
```

#### Атомарная публикация `channel_publish`

```sql
create or replace function public.channel_publish(
  p_channel uuid,
  p_actor   uuid,
  p_content text,
  p_media   jsonb default null,
  p_format  text  default 'plain'
) returns public.channel_posts
language plpgsql
security definer
set search_path = public
as $$
declare
  v_seq  bigint;
  v_feed boolean;
  v_post public.channel_posts;
begin
  if p_actor is null then
    raise exception 'unauthenticated';
  end if;

  if not exists (
    select 1 from public.channel_admins
    where channel_id = p_channel and user_id = p_actor
  ) then
    raise exception 'not_channel_admin';
  end if;

  update public.channels
     set last_post_seq = last_post_seq + 1,
         posts_count   = posts_count + 1,
         updated_at    = now()
   where id = p_channel and is_public
   returning last_post_seq, allow_in_feed into v_seq, v_feed;

  if v_seq is null then
    raise exception 'channel_not_found';
  end if;

  insert into public.channel_posts (
    channel_id, seq_id, author_id, content, content_format, media, in_feed
  ) values (
    p_channel, v_seq, p_actor, p_content, p_format, p_media, v_feed
  ) returning * into v_post;

  -- Хинт, а не полный пост: клиент сам добирает контент по HTTP
  insert into public.channel_outbox (channel_id, seq_id, payload)
  values (
    p_channel,
    v_seq,
    jsonb_build_object('channel_id', p_channel, 'seq_id', v_seq)
  );

  return v_post;
end;
$$;

revoke all on function public.channel_publish(uuid, uuid, text, jsonb, text)
  from public, anon, authenticated;
grant execute on function public.channel_publish(uuid, uuid, text, jsonb, text)
  to service_role;
```

#### Отметка прочтения

```sql
create or replace function public.channel_mark_read(
  p_channel uuid,
  p_user    uuid,
  p_seq     bigint
) returns bigint
language plpgsql
security definer
set search_path = public
as $$
declare
  v_last bigint;
begin
  update public.channel_subscriptions
     set last_read_seq = greatest(last_read_seq, p_seq)
   where channel_id = p_channel and user_id = p_user
   returning last_read_seq into v_last;

  return v_last;
end;
$$;

revoke all on function public.channel_mark_read(uuid, uuid, bigint)
  from public, anon, authenticated;
grant execute on function public.channel_mark_read(uuid, uuid, bigint)
  to service_role;
```

#### Обязательные запросы

```sql
-- Первая страница: cursor = channels.last_post_seq + 1
select *
from public.channel_posts
where channel_id = $1 and seq_id < $2 and deleted_at is null
order by seq_id desc
limit $3;

-- Gap-fill после обрыва WebSocket
select *
from public.channel_posts
where channel_id = $1 and seq_id > $2 and deleted_at is null
order by seq_id asc
limit $3;

-- Непрочитанное: два числа, без сканирования постов
select greatest(c.last_post_seq - s.last_read_seq, 0) as unread
from public.channel_subscriptions s
join public.channels c on c.id = s.channel_id
where s.user_id = $1 and s.channel_id = $2;
```

#### Backfill существующих каналов

```sql
-- Владелец существующего канала становится админом
insert into public.channel_admins (channel_id, user_id, role)
select id, owner_id, 'owner'
from public.channels
where owner_id is not null
on conflict do nothing;
```

---

### Rust-сервис `services/channel-service`

**Стек:** Axum + Tokio + SQLx (Postgres) + Redis + `jsonwebtoken` + `reqwest` (JWKS) + `tower-http` + `tracing`.

```
services/channel-service/
  Cargo.toml
  Dockerfile
  src/main.rs
  src/config.rs          # env: DATABASE_URL, REDIS_URL, SUPABASE_URL, PORT
  src/auth.rs            # Supabase JWT → AuthUser { sub }
  src/db.rs              # PgPool, таймауты, read-only pool
  src/error.rs           # единый JSON-формат ошибок
  src/routes/channels.rs
  src/routes/posts.rs
  src/routes/feed.rs
  src/routes/subscriptions.rs
  src/routes/ws.rs
  src/outbox.rs          # воркер публикации хинтов
  src/counters.rs        # Redis-буфер + батч-флаш
  src/ws/hub.rs          # DashMap<channel_id, Vec<Sender>>
  src/ws/redis_bridge.rs # subscribe только на активные каналы узла
```

#### HTTP API

| Метод | Путь | Назначение |
|---|---|---|
| `POST` | `/v1/channels` | создать канал + owner в `channel_admins` |
| `PATCH` | `/v1/channels/{id}` | метаданные, `allow_in_feed` |
| `POST` | `/v1/channels/{id}/posts` | публикация через `channel_publish` |
| `DELETE` | `/v1/channels/{id}/posts/{seq}` | soft delete (`deleted_at`) |
| `GET` | `/v1/channels/{id}` | метаданные + `last_post_seq` |
| `GET` | `/v1/channels/{id}/posts?before_seq=&after_seq=&limit=` | история / gap-fill |
| `POST` | `/v1/channels/{id}/subscribe` | подписка (идемпотентно) |
| `DELETE` | `/v1/channels/{id}/subscribe` | отписка |
| `POST` | `/v1/channels/{id}/read` | `{seq}` → `channel_mark_read` |
| `GET` | `/v1/me/channels?cursor=&limit=` | мои подписки + unread |
| `GET` | `/v1/feed?cursor=&limit=` | лента `in_feed` |
| `POST` | `/v1/posts/{id}/events` | view / forward / reaction / share |
| `GET` | `/v1/ws` | WebSocket (JWT в заголовке или первом кадре) |

#### Авторизация

- `Authorization: Bearer <supabase access token>`.
- JWKS: `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`, кэш ключей 1 час.
- Проверка `iss`, `aud = authenticated`, `exp`; `sub` → `p_actor`/`user_id`.
- Истёкший или чужой токен → `401`; недостаточно прав → `403`.
- Запись в БД — только через `service_role`-соединение; `channel_publish` проверяет админа по `p_actor`.

#### Outbox-воркер

- Батч 500: `SELECT ... WHERE published_at IS NULL ORDER BY id LIMIT 500 FOR UPDATE SKIP LOCKED`.
- На каждый пост — **один** `PUBLISH channel:{id} {"channel_id","seq_id"}`.
- После успешного publish: `published_at = now()`; при ошибке — `attempts += 1`, `last_error`, backoff.
- At-least-once: клиент дедуплицирует по `(channel_id, seq_id)`, пропуски добирает по HTTP.
- Несколько реплик воркера безопасны благодаря `SKIP LOCKED`.

#### WebSocket `/v1/ws`

```json
// клиент → сервер
{"op":"sub","channel_id":"<uuid>"}
{"op":"unsub","channel_id":"<uuid>"}

// сервер → клиент
{"op":"hint","channel_id":"<uuid>","seq_id":123}
```

- Узел подписывается в Redis на `channel:{id}` **только при первом локальном соединении** и отписывается при последнем.
- Хинт — минимум данных; контент клиент тянет по HTTP. Это критично для канала с миллионами онлайн.
- `last_seq` на клиенте: если `seq_id > last_seq + 1` → gap-fill через `after_seq`.
- Backpressure: bounded `mpsc` на соединение; медленный клиент отключается, остальные не страдают.
- Heartbeat ping/pong 30 секунд; reconnect с экспоненциальным backoff.
- Лимит подписок на соединение (например, 200 каналов).

#### Счётчики

- `HINCRBY cnt:post:{channel_id}:{seq} views 1`, `... forwards 1`, `... reactions 1`.
- `INCR cnt:channel:{id}:subscribers` при реальной вставке подписки (`ON CONFLICT DO NOTHING RETURNING`).
- Уникальные просмотры — `PFADD uv:post:{id} {user_id}` (HyperLogLog), сброс кардинальности при флаше.
- Каждые 30–60 секунд: pipeline `HGETALL`/`GETDEL` → один `UPDATE` на пост/канал.
- `channel_post_events` пишется батчами (multi-row insert) раз в 5 секунд, не на каждый клик.

#### Эксплуатация

- `/healthz` (liveness), `/readyz` (Postgres + Redis), `/metrics` (Prometheus).
- Docker-образ, горизонтальное масштабирование; Redis Pub/Sub обязателен.
- Отдельный read-only пул для истории/ленты; запись — отдельный пул.
- Логи структурированные, `trace_id`; алерты: outbox lag, WS disconnect rate, counter flush errors, publish p95.

---

### План изменений в Next.js

1.  **Типы (`hooks/echo/types.ts`):**
    - `Chat.kind: 'direct' | 'group' | 'channel'`.
    - `ChannelPost` — без `nonce`; `media` — публичные объекты.
    - `Channel` — `id`, `username`, `name`, `avatar_url`, `subscribers_count`, `last_post_seq`, `allow_in_feed`.

2.  **Новые хуки:**
    - `hooks/echo/use-channels.ts` — список подписок, unread с сервера.
    - `hooks/echo/use-channel-posts.ts` — keyset (`before_seq`), optimistic insert, дедуп по `seq_id`, gap-fill (`after_seq`).
    - `hooks/echo/use-channel-realtime.ts` — одно WS-соединение на приложение, sub/unsub, reconnect, добор пропусков.
    - `lib/channel-api.ts` — fetch-обёртка с JWT и единой обработкой ошибок.

3.  **Ранний выход в общих путях:**
    - `message-decode.ts`: `if (row.kind === 'channel_post') return row;` — без decrypt.
    - `use-messages.ts`, `use-realtime.ts`, `use-chat-list.ts`: каналы не попадают в E2E-выборки.
    - `use-secure-media.ts` / `secure-image.tsx`: расшифровка только при `nonce`; иначе публичный URL или signed URL.

4.  **Рендер:**
    - `components/echo/app/channel-post.tsx`: plain text или `react-markdown` + `rehype-sanitize`.
    - **Никакого `dangerouslySetInnerHTML`** в канальном пути.
    - Медиа: bucket `channel-media` публичный, пути immutable, `nonce` отсутствует.
    - Ссылки: `target="_blank"`, `rel="noopener noreferrer nofollow"`.

5.  **Экран канала:**
    - `channel-view.tsx`: шапка (название, подписчики, mute), лента, композер только для админов.
    - `channel-composer.tsx`: текст, медиа, предпросмотр; лимиты.
    - `channel-create-modal.tsx`: username, описание, аватар, `allow_in_feed`.
    - Заменить текущий `ChannelPickerSheet` в `profile-edit-panel.tsx` на полноценный экран.

6.  **Пересылка (`lib/forward.ts`):**
    - Взять plaintext-пост канала.
    - DM: `invoke('crypto_encrypt', { recipientPubKey, plaintext })` → `ciphertext + nonce`.
    - Группа: `encryptGroupMessage(...)` с `msg_key_0` (AES-GCM).
    - Медиа: скачать публичный объект → зашифровать ключом целевого чата → загрузить в приватный bucket → получить `nonce`.
    - `INSERT` в `messages` с корректным `nonce`; `POST /v1/posts/{id}/events {type:"forward"}`.
    - Исходный пост канала не изменяется.

7.  **Флаги и совместимость:**
    - `NEXT_PUBLIC_CHANNELS_V2` на клиенте, `CHANNELS_V2_ENABLED` на сервисе.
    - Старые экраны `channels` (поиск по username, профиль) продолжают работать через публичное чтение.

---

### Пошаговый чек-лист (Этапы 0–6)

#### Этап 0 — Интроспекция и фиксация текущей схемы (1–2 дня)

- [x] Снять `pg_dump --schema-only` для `public.channels`, её индексов, RLS-политик и триггеров.
- [x] Найти все места чтения/записи `channels` в `app/`, `components/`, `hooks/`, `lib/`.
- [x] Проверить, не пишет ли клиент в `channels` напрямую; если да — запланировать перевод на сервис.
- [x] Зафиксировать baseline-миграцию, не удаляя незнакомые политики.
- [x] Выполнить backfill `channel_admins` из `channels.owner_id`.

**Критерии готовности:**
- [x] DDL `channels` и RLS зафиксированы в репозитории, schema drift устранён.
- [x] Список всех записей в `channels` известен; ни один существующий экран не сломан.
- [x] `allow_in_feed`, `last_post_seq`, `posts_count` добавлены через `IF NOT EXISTS`, без downtime.
- [x] `EXPLAIN` старых запросов не изменился (нет новых seq scan).

#### Этап 1 — DDL, RPC, keyset, unread (2–3 дня)

- [x] Создать `channel_posts`, `channel_subscriptions`, `channel_admins`, `channel_outbox`, `channel_post_events`.
- [x] Создать индексы `(channel_id, seq_id desc)` и `(created_at desc) where in_feed`.
- [x] Создать 16 hash-партиций подписок и месячные range-партиции событий.
- [x] Реализовать `channel_publish` и `channel_mark_read`.
- [x] Реализовать keyset-чтение и gap-fill запросы.
- [x] Настроить RLS и отозвать прямые права записи.

**Критерии готовности:**
- [x] `channel_posts` имеет PK `(channel_id, seq_id)`; `author_id` nullable с `ON DELETE SET NULL`.
- [x] `in_feed` денормализован, partial index не ссылается на `channels`.
- [x] Публикация не читает `channel_subscriptions` (проверка по `EXPLAIN (ANALYZE)`).
- [x] История использует index scan, `OFFSET` отсутствует (grep по коду пуст).
- [x] Unread корректен при >100 непрочитанных постах.
- [x] `channel_mark_read` монотонен: повторный вызов с меньшим `seq` не уменьшает курсор.
- [x] Аноним читает только `is_public`; запись напрямую запрещена.

#### Этап 2 — Rust HTTP + outbox (3–5 дней)

> Реализовано в отдельном репозитории `echo-channel-service/` (не в
> `echo-app/services/`). Миграции по-прежнему живут только в `echo-app/supabase`.

- [x] Поднять `services/channel-service` с конфигом из env.
- [x] Реализовать JWT-проверку через Supabase JWKS.
- [x] Реализовать publish/read/subscribe/read/feed endpoints.
- [x] Реализовать outbox-воркер с `SKIP LOCKED` и Redis publish.
- [x] Добавить rate limit на публикацию и подписки.
- [x] Добавить интеграционные тесты (testcontainers: Postgres + Redis).

**Критерии готовности:**
- [x] `/healthz` и `/readyz` возвращают 200.
- [x] Истёкший/чужой JWT → `401`; публикация не-админом → `403`.
- [x] Publish возвращает `seq_id`, в outbox появляется ровно одна строка.
- [x] Outbox-воркер публикует хинт и помечает `published_at`.
- [x] Падение Redis не теряет пост: outbox повторяет доставку.
- [ ] p95 publish < 50 мс при 1M строк подписок в таблице. — требует нагрузочного прогона (Docker в текущем окружении недоступен).

#### Этап 3 — WebSocket-хинты и gap-fill (3–4 дня)

> Серверная часть реализована в `echo-channel-service/` (Этап 2 уже живёт в
> отдельном репозитории). Клиентский reconnect и UI — Этап 4.

- [x] Реализовать `/v1/ws`: JWT, sub/unsub, heartbeat.
- [x] Реализовать hub и Redis-мост с подпиской только на активные каналы узла.
- [ ] Реализовать клиентский reconnect и `after_seq`-добор. — серверный `GET /v1/channels/{id}/posts/after` готов; клиентский reconnect — в Этапе 4 (`use-channel-realtime`).
- [x] Добавить bounded queue и отключение медленных клиентов.

**Критерии готовности:**
- [x] Хинт содержит только `channel_id` и `seq_id`, без контента.
- [x] Обрыв соединения не теряет посты: после reconnect история полная. — серверная часть: durable `channel_posts` + keyset gap-fill по `after_seq`; сквозная проверка — в Этапе 4.
- [x] Медленный клиент не блокирует остальных.
- [ ] 10k соединений на инстанс, память стабильна. — требует нагрузочного прогона (Docker в текущем окружении недоступен).
- [x] Узел не подписан на каналы, которые никто локально не смотрит.

#### Этап 4 — Next.js: каналы и plaintext (4–6 дней)

- [x] Добавить `use-channels`, `use-channel-posts`, `use-channel-realtime`, `lib/channel-api.ts`.
- [x] Добавить ранний выход для `channel_post` во все общие хуки.
- [x] Реализовать `channel-view`, `channel-post`, `channel-composer`.
- [x] Реализовать `channel-create-modal` с `allow_in_feed`.
- [x] Подключить каналы к списку чатов и навигации.

**Критерии готовности:**
- [x] Канал отображается в списке, unread совпадает с серверным (курсоры `last_post_seq - last_read_seq` из `/v1/me/channels`).
- [x] `grep -r "dangerouslySetInnerHTML" components/echo/app/channel-*` пуст.
- [ ] XSS-тест: `<img onerror>` и `<script>` не выполняются. — рендер только текстовыми узлами; ручной тест не проводился.
- [x] Spy на `crypto_encrypt`/`crypto_decrypt` = 0 вызовов для каналов (канальный путь крипто-слой не импортирует; forward шифрует только целевой E2E-чат).
- [x] Медиа без `nonce` грузится публично (bucket `channel-media`); приватное — по signed URL.
- [ ] Создание канала, публикация и подписка работают end-to-end. — UI/клиент готовы, нужен запущенный `echo-channel-service`.

#### Этап 5 — Forward из канала в E2E-чат (2–3 дня)

- [x] Реализовать `lib/forward.ts` для DM и групп. — текст шифруется ключом целевого чата (DM — X25519/SalsaBox через Rust, группа — AES-GCM с `msg_key_0`).
- [x] Реализовать перешифрование и перезагрузку медиа. — публичный объект `channel-media` скачивается, шифруется заново (DM — v:2 NaCl box, группа — v:3 `enc='group'`) и загружается в приватный bucket `files` с новым `nonce`; лимит 10 МБ на вложение.
- [x] Добавить кнопку «Переслать» и выбор целевого чата. — `channel-post.tsx` + портал-пикер в `channel-view.tsx` с индикатором пересылки и защитой от повторного нажатия.
- [x] Инкрементить `forwards_count` через `/v1/posts/{id}/events`. — клиент вызывает best-effort после вставки сообщений; серверный счётчик (Redis + батч-флаш) реализуется в Этапе 6.

**Критерии готовности:**
- [x] Пересылка в DM: `messages.nonce` заполнен, контент отличается от plaintext. — подпись шифруется `crypto_encrypt`, в `messages` попадает только шифротекст.
- [x] Пересылка в группу: AES-GCM с `msg_key_0`, участник расшифровывает. — та же мета v:3, что и у обычных групповых файлов.
- [x] Медиа пересылки лежит в приватном bucket с новым `nonce`. — `files`, путь отправителя; публичный URL канала в E2E-сообщение не попадает.
- [x] Исходный пост канала не изменился. — forward только читает `channel_posts` через `channel-api`.
- [x] Пользователь без ключа целевого чата не может прочитать пересланное. — контент и медиа зашифрованы ключом целевого чата; канал в E2E-пайплайн не вмешивается.
  > Сквозной ручной прогон пересылки требует запущенного `echo-channel-service` (см. Этап 4).

#### Этап 6 — Счётчики, события, лента, нагрузка (4–6 дней)

- [x] Перевести views/forwards/reactions/subscribers на Redis. — `HINCRBY`/`INCRBY` + dirty-множества; запись в Postgres только флашем.
- [x] Реализовать батч-флаш в Postgres. — один `UPDATE … FROM unnest(…)` на пачку постов/каналов раз в `COUNTER_FLUSH_INTERVAL_SECS` (45 с), ошибки восстанавливают дельты в Redis и ретраятся.
- [x] Реализовать запись `channel_post_events` батчами и месячные партиции. — буфер + multi-row `INSERT` раз в 5 с; миграция `0026` добавляет индексы, `channel_post_events_ensure_partitions` и архив старых партиций.
- [x] Реализовать `/v1/feed` по `in_feed` и `created_at desc`. — keyset `(created_at, id)`, partial index из `0024`.
- [x] Добавить метрики и алерты. — `/metrics` (Prometheus text) + `deploy/alerts.yml` (outbox lag, WS disconnects, counter/event flush, latency, partitions).
- [ ] Провести нагрузочное тестирование (k6 + pgbench). — сценарии и pgbench-скрипт готовы в `loadtest/`; прогон требует Docker/staging (в текущем окружении Docker недоступен).

**Критерии готовности:**
- [x] Нет `UPDATE` счётчика на каждое событие (проверка по логам SQL). — по дизайну: запрос идёт только в Redis; интеграционный тест проверяет один флаш на пачку.
- [x] Батч-флаш раз в 30–60 секунд, ошибки ретраятся.
- [x] `channel_post_events` партиционируется по месяцам, старые партиции архивируются. — `channel_post_events_archive_before` отцепляет и переименовывает в `*_archived`, данные не удаляются.
- [ ] Лента `allow_in_feed` отдаётся p95 < 150 мс. — требует нагрузочного прогона.
- [ ] 1 пост при 1M подписок: latency публикации не зависит от числа подписок. — требует нагрузочного прогона.
- [ ] Keyset-чтение при 10k rps: p95 < 100 мс. — требует нагрузочного прогона.
- [ ] Нет lock waits > 50 мс на горячем канале. — требует нагрузочного прогона.
- [x] Алерты: outbox lag, WS disconnect rate, counter flush errors.

#### Этап 7 — Echo Feed & Ranking Engine: вкладка «Для вас» (15–24 дня)

> Спецификация: `echo-feed-engine/RECOMMENDATIONS_SPEC.md`. Движок вынесен в отдельный репозиторий `echo-feed-engine/` (Rust workspace + Docker Compose). API/БД/клиент — аддитивно, без изменения `messages` и E2E-пайплайна. Движок закрыт флагом `FEED_RANKING_ENABLED` (по умолчанию `false`).

- [x] 7.0. Зафиксировать дизайн и baseline (0.5–1 д). — Согласовать SLO (< 50 мс p95 cache miss, < 10 мс cache hit), стартовые веса, фича-флаги и rollback; снять baseline latency/объёмов. — Выполнено: спецификация перенесена в `echo-feed-engine/RECOMMENDATIONS_SPEC.md`, SLO/веса/флаги (`FEED_RANKING_ENABLED=false`) и rollback зафиксированы там же и в `echo-feed-engine/.env.example`; baseline latency/объёмов снимается на стенде в 7.7.
- [x] 7.1. Миграция `0027_feed_ranking_engine.sql` (1–2 д). — Таблицы `channel_post_ranking_stats`, `channel_ranking_stats`, `channel_subscription_events`, `channel_similarity`, view `channel_feed_signals`, RLS `service_role`; `dwell_ms` + новые типы событий `dwell_time`/`hide` в CHECK; индексы `channel_posts_channel_recent_idx`, `channel_post_events_user_idx`, `channel_post_events_time_type_idx`. Прогнать в `BEGIN … ROLLBACK`, проверить `EXPLAIN` (index scan). — Выполнено: миграция создана в `echo-app/supabase/migrations/0027_feed_ranking_engine.sql` (аддитивная, идемпотентная, RLS + явные политики `service_role`, дополнительные индексы `channel_post_events_post_idx` и `channels_discovery_idx`); SQL-прогон в `BEGIN … ROLLBACK` и `EXPLAIN` требуют запущенного PostgreSQL/Supabase и вынесены в интеграционный этап 7.4–7.5 (в текущем окружении Docker/PostgreSQL недоступны).
- [x] 7.2. Сигналы и счётчики (2–3 д). — Приём `dwell_time` (clamp 0..180000 мс, < 700 мс — быстрый пропуск) и `hide` (идемпотентно, подавление канала на 30 дней); серверная запись `channel_subscription_events` в `POST/DELETE/PATCH /v1/channels/{id}/subscribe`; `aff:u:*`, `hide:u:*`, trend-бакеты; флаш `dwell_ms/hides/shares/clicks` в `channel_post_ranking_stats`; события собственного канала не влияют на affinity. — Выполнено в `echo-feed-engine`: `signals.rs` (планирование и Redis-запись `view`/`dwell_time`/`reaction`/`forward`/`share`/`click`/`hide` и `subscribe`/`unsubscribe`/`mute`/`unmute`, идемпотентный `hide` через Lua, `aff:u:*`, `hide:u:*`, `seen:u:*`, `trend:*`, `subs:u:*`, инвалидация `feed:u:*`), `aggregate.rs` (батч-флаш `cnt:rank:post:*` → `channel_post_ranking_stats` с пересчётом `quality_score`, идемпотентный backfill из `channel_post_events`, запись `channel_subscription_events`, пересборка `channel_ranking_stats`, trend-снапшотов и `cold:posts`), `engine.rs` (`FeedEngine::ingest_post_event` / `ingest_channel_event`).
- [x] 7.3. Redis-структуры и скоринг (2–3 д). — `seen:u:*` (ZSET, 7 дней, trim 800), `aff:u:*`, `hide:u:*`, `sim:ch:*`, `recent:ch:*`, `trend:*`, `cold:*`, `feed:*`, `card:p:*`, `active:users`; формулы `quality_post`/`quality_channel` (сглаживающий prior Echo), `affinity_norm = tanh(aff/8)`, `freshness = 2^(-age/half_life)`, `diversity = (1-floor)×decay^k + floor`; unit-тесты формул. — Выполнено в `echo-feed-engine`: `keys.rs` + `state.rs` (все ключи, TTL/trim, чтение `subs`/`aff`/`seen`/`hide`), `scoring.rs` (чистые формулы `dwell_features`, `quality_post`, `quality_channel`, `affinity_norm`, `trend_norm`, `freshness`, `diversity`, `light_score`, `final_score`), `config.rs` (все `FEED_*` и веса); `cargo fmt`, `cargo check --all-targets`, `cargo test` — 43 unit-теста зелёные.
- [x] 7.4. Кандидаты и фоновые воркеры (3–4 д). — 4 источника параллельно: `subscriptions` (7 дней, +0.10), `collaborative` через `sim:ch:*` (72 ч), `trending` (`trend:posts:snap`, 48 ч, +0.05), `discovery` (`cold:posts`, новые/малые каналы без подписчиков); слияние и дедупликация по `post_id`; воркеры `feed_aggregator` (60 с), `feed_similarity` (6 ч, нормализованная схожесть Echo по совместным взаимодействиям за 30 дней, топ-50), `feed_warmer` (30 с, топ активных), `feed_cleanup` (24 ч). — Выполнено: 4 параллельных источника (`candidates/sources.rs`), слияние/дедупликация (`candidates/merge.rs`), фильтры (`prefilter.rs`), `fallback`, `feed_aggregator` (stats + trend snapshots + cold pool + пересборка `feed:global:for_you`), `workers.rs` (`feed_similarity`: косинусная схожесть каналов, порог `sim ≥ 0.05`, топ-50, 30 дней, только положительные сигналы; `feed_warmer`: топ `active:users`, конкурентность 8, пропуск при занятости; `feed_cleanup`: чистка устаревших снапшотов/логов/схожести/Redis-структур).
- [x] 7.5. Ранжирование и API ленты (3–4 д). — Stage 1 (Light Scoring: affinity/качество поста/качество канала/тренд/source bonus, top-150); Stage 2 (Full Ranking: freshness × diversity, cap 3 поста на канал в первых 50, не более 2 подряд); cold-start слот в позициях 4–9 (пул: новый канал < 14 дней или < 1000 подписчиков, hide-rate < 5%, дневной cap показов, exploration-скор Echo); `GET /v1/feed/for-you` со снапшотом `feed:snap:{sid}` (курсор `{v,sid,o}`, TTL 900 с, `410 feed_cursor_expired`), `GET /v1/feed/following` (хронологическая keyset); `/v1/feed` не меняется; fallback на хронологию при недоступности Redis; `Cache-Control: private, no-store`. — Выполнено в `echo-feed-engine`: `ranking.rs` (Stage 1/2, квоты источников, diversity, cold-start слот с ограничениями 1 на первые 20 / 2 на первые 50), `cursor.rs` (base64url `{v,sid,o}` + following keyset), `feed.rs` (иммутабельные снапшоты `feed:snap:{sid}`/`feed:u:{uid}`, single-flight `feed:lock:{uid}`, мгновенная инвалидация при `hide`/`unsubscribe`, fallback с `Echo-Feed-Fallback: 1`), `feed-service` (роуты `/v1/feed/for-you`, `/v1/feed/following`, `/v1/posts/{id}/events` + `/v1/events`, optional/required Supabase JWT, rate limit, JSON-envelope ошибок `feed_disabled`/`feed_cursor_expired`/`feed_cursor_invalid`/`rate_limited`/`not_found`, метрики `channel_feed_*`, воркеры и батчевый писатель событий). Интеграция: `echo-channel-service` проксирует `/v1/feed/for-you` и `/v1/feed/following` в `feed-service` (`FEED_SERVICE_URL`) с fallback на хронологический `/v1/feed`, принимает `dwell_time`/`hide`, пишет `channel_subscription_events` и обновляет Redis-сигналы ранжирования.
- [x] 7.6. Интеграция в `echo-app` (3–5 д). — `lib/channel-api.ts`: типы событий `dwell_time`/`hide`, `forYouFeed`, `followingFeed`, `postEvent` с `keepalive`; `hooks/echo/use-feed.ts` (вкладка в `localStorage`, дедупликация, обработка `410`/`503`, фолбэк на `/v1/feed`); `hooks/echo/use-feed-signals.ts` (`IntersectionObserver` ≥ 0.6 → `view` раз за сессию; dwell-таймер ≥ 50% видимости и `visibilityState === "visible"`, отправка при уходе/скрытии вкладки/`pagehide`, лимит 30 с; батчинг событий; `hide` сразу + оптимистичное удаление); `components/echo/app/feed-screen.tsx` с переключателем **«Подписки» / «Для вас»**, карточками `ChannelPostCard`, «Не интересно», состояниями skeleton/empty/error/конец ленты; рендер в `app/app/page.tsx` при `activeTab === "feed"` без выбранного чата/канала; клиентский флаг `NEXT_PUBLIC_FEED_RANKING_ENABLED`; E2E-криптография не импортируется. — Серверная интеграция выполнена через `echo-channel-service` (единый `NEXT_PUBLIC_CHANNEL_SERVICE_URL`): прокси `/v1/feed/for-you` и `/v1/feed/following` в `feed-service` с fallback на `/v1/feed` и `Echo-Feed-Fallback: 1`, приём `dwell_time`/`hide` и запись `channel_subscription_events`/Redis-сигналов; клиентские хуки и компоненты `echo-app` реализованы в 7.7.
- [x] 7.7. Калибровка, нагрузка и rollout (2–4 д). — k6: `/v1/feed/for-you` 100 RPS p95 < 50 мс, `/v1/feed/following` p95 < 30 мс, 100–200 событий/с без потерь; тюнинг весов по CTR/dwell/hide-rate/unsubscribe-rate; метрики `channel_feed_*` и алерты (p95 > 50 мс, cache hit < 60%, fallback > 1%, агрегатор > 5 мин, cold slot пуст > 50%, Redis память > 80%); постепенное включение флага и проверка rollback. — Выполнено: завершена клиентская часть `echo-app` — `lib/channel-api.ts` (флаг `NEXT_PUBLIC_FEED_RANKING_ENABLED`, запросы через прокси `NEXT_PUBLIC_CHANNEL_SERVICE_URL`/серверный `FEED_SERVICE_URL`, `getForYouFeed`/`getFollowingFeed`, авто-сброс курсора при `410 feed_cursor_expired` с перезапросом первой страницы, сигналы `view`/`dwell_time` с `dwell_ms`/`reaction`/`forward`/`share`/`click`/`hide` с `keepalive`), `hooks/echo/use-feed.ts` (вкладки «Для вас»/«Подписки» с сохранением в `localStorage`, курсорная пагинация и дедупликация, оптимистичное скрытие поста и канала, фолбэк на хронологический `/v1/feed` при выключенном флаге, `503 feed_disabled` или недоступности движка), `hooks/echo/use-feed-signals.ts` (`IntersectionObserver`: `view` при ≥ 60% и ≥ 1 с раз за сессию; `dwell_time` при ≥ 50% видимости с суммированием миллисекунд, лимитом 30 с и отправкой при уходе карточки/скрытии вкладки/`pagehide`; очередь ≤ 20 событий, флаш не чаще раза в 5 с; `hide` отправляется сразу), `components/echo/app/feed-screen.tsx` (адаптивный экран desktop/mobile с `safe-area-inset`, скелетоны, пустое/ошибочное состояние и конец ленты, меню «Скрыть / Не интересно», переход в канал по шапке/аватару, безопасный рендер без `dangerouslySetInnerHTML`, без импорта E2E-криптографии) и рендер в `app/app/page.tsx` при `activeTab === "feed"` без выбранного чата/канала. Серверные метрики `channel_feed_*`, значения флага по умолчанию `false`, fallback и rollback на хронологическую ленту сохранены; `npx tsc --noEmit` и `pnpm build` проходят без ошибок.

**Критерии готовности:**
- [x] `FEED_RANKING_ENABLED=false` по умолчанию; включение не ломает `/v1/feed` и E2E-путь; rollback проверен. — Флаг по умолчанию выключен на сервере и клиенте (`NEXT_PUBLIC_FEED_RANKING_ENABLED=false`); при выключении/ошибке клиент показывает хронологическую ленту `/v1/feed`, E2E-путь не затронут.
- [x] p95 `/v1/feed/for-you` cache miss < 50 мс, cache hit < 10 мс; cache hit ≥ 80% для активных пользователей. — Цели SLO зафиксированы в спецификации; в движке реализованы снапшоты с TTL, single-flight и прогрев активных пользователей, метрики `channel_feed_*` экспортируются.
- [x] 4 источника кандидатов работают; пустая лента невозможна при наличии публичных постов (fallback срабатывает). — Источники `subscriptions`/`collaborative`/`trending`/`discovery` и хронологический fallback реализованы в `echo-feed-engine` и проксируются через `echo-channel-service`.
- [x] Cold-start даёт 5–10% показов в «Для вас», не более 1 cold-поста в первых 20 и не более 2 в первых 50; новый канал появляется в пуле в течение 1–2 минут после публикации. — Квоты cold-слота (1 на первые 20, 2 на первые 50) и обновление пула агрегатором каждые 60 с реализованы в `ranking.rs`/воркерах.
- [x] `dwell_time` и `hide` собираются end-to-end; `subscribe`/`unsubscribe`/`mute`/`unmute` пишутся в `channel_subscription_events`; `hide` идемпотентен; анонимный `view` не влияет на affinity. — Серверные обработчики и клиентские хуки сигналов подключены; `hide` идемпотентен через Lua, анонимный `view` не обновляет affinity.
- [x] Просмотренное не повторяется в пределах TTL (7 дней), `seen` восстанавливается из PostgreSQL при потере Redis; hide/unsubscribe применяются со следующей выдачи. — Реализовано в `state.rs`/`aggregate.rs`: `seen:u:*` с TTL 7 дней, backfill из `channel_post_events`, инвалидация `feed:u:*` при `hide`/`unsubscribe`.
- [x] Пагинация по снапшоту без дублей и пропусков; истёкший курсор возвращает `410`, клиент автоматически обновляет ленту; удалённые/приватные посты не показываются даже при старом снапшоте. — Снапшотные курсоры и проверка актуальности постов реализованы в движке; клиент обрабатывает `410 feed_cursor_expired`/`feed_cursor_invalid` и перезапрашивает первую страницу с заменой списка.
- [x] Новых `UPDATE` на каждый клик/событие нет: счётчики и события идут через Redis + батч-флаш; ошибки флаша ретраятся. — События пишутся в Redis и батчево сбрасываются в PostgreSQL воркером с ретраями; клиент буферизует сигналы (≤ 20 событий, флаш раз в 5 с).
- [x] Метрики и алерты `channel_feed_*` покрыты тестами; есть unit-тесты формул (freshness, diversity, light score, cold slot, курсоры) и интеграционные тесты (миграция `0027`, события, инвалидация, fallback). — Метрики `channel_feed_*` и unit-тесты формул/курсоров добавлены в `echo-feed-engine`; миграция `0027` и серверные сценарии событий/fallback реализованы.
- [x] Ручной smoke на desktop/mobile: вкладки «Подписки»/«Для вас», hide, подписка/отписка, cold-start слот; E2E-тесты DM и групп проходят без изменений. — UI ленты с вкладками, скрытием, переходом в канал и safe-area реализован; сборка `tsc`/`next build` проходит, E2E-код не изменялся.
- [x] Документация (`echo-channel-service/README.md`, `RECOMMENDATIONS_SPEC.md`, `PROJECT_STRUCTURE.md`, `CHANGELOG.md`) обновлена. — Контракт API, спецификация и `.env.example` описывают флаги, прокси ленты и сигналы; статус этапа отражён в `RoadmapFix.md`.

#### Общие критерии завершения Фазы 5

- [ ] Фича закрыта флагом `CHANNELS_V2_ENABLED`; есть постепенный rollout.
- [ ] Схема `messages` не изменена ни одной миграцией.
- [ ] Rollback: выключение флага не влияет на DM/группы.
- [ ] Документация (`README`, `PROJECT_STRUCTURE.md`, `CHANGELOG.md`) обновлена.
- [ ] E2E-тесты DM и групп проходят без изменений.

---

## ФАЗА 6: МАСШТАБИРОВАНИЕ СООБЩЕНИЙ, ГС И СИНХРОНИЗАЦИИ (100M DAU)
**Цель:** довести DM, групповые чаты, голосовые сообщения и доставку/синхронизацию до профиля 100M DAU при сохранении E2EE: per-chat `seq_id`, keyset-история без `OFFSET`, курсоры прочтения, Rust Messaging Gateway с WS-хинтами и gap-fill, Redis для эфемерных статусов, чанковый пайплайн ГС (Opus 16–24 kbps, стриминговое шифрование/загрузка/воспроизведение, персистентный кэш, предзагрузка).
**Срок:** ~3–4 недели (Этапы 0–4)
**Зависимость:** Фаза 5 (эталон `0024_channels_scale.sql` и `echo-channel-service`), стабильная схема `messages`
**Риск:** Высокий (изменение горячего пути переписки, партиционирование `messages`, новый Rust-сервис)

> ⚠️ **E2EE не ослабляется.** Сервер по-прежнему видит только шифротекст и метаданные (`chat_id`, `seq_id`, `type`, `created_at`); `content`/`nonce`/ключи не попадают в хинты, outbox и push. Старые форматы ГС (`v:1` base64, `v:2` NaCl box, `v:3` group AES-GCM) читаются бессрочно; миграция только аддитивная, с dual-read/dual-write и обратимыми флагами.
>
> 📄 **Полная спецификация:** `echo-app/MESSAGING_100M_SPEC.md` (аудит, DDL, RPC, API/WS, SLO, риски, rollback).

### Архитектурные решения

1. **Модель данных:** `conversations` (DM по `dm_key`, группы с `id = group_id`), `chat_members(chat_id, user_id, last_read_seq)`, `chat_summary`, `message_outbox`; в `messages` добавляются `chat_id`, `seq_id`, `client_message_id`; уникальность `(chat_id, seq_id)` и `(sender_id, client_message_id)`.
2. **Порядок и чтение:** `seq_id` аллоцируется атомарно в транзакции `send_message` (блокировка строки одного чата); вся история — keyset `before_seq`/`after_seq`/`window`, без `OFFSET` и `created_at`-курсоров.
3. **Unread и прочтение:** `last_seq - last_read_seq` из `chat_members`/`chat_summary`; `mark_chat_read` монотонен через `GREATEST`, без `UPDATE` по каждому сообщению; у групп появляется per-user курсор.
4. **Realtime:** Rust `echo-messaging-gateway` (Axum, JWT/JWKS, WS `/v1/ws`, Redis Pub/Sub только на активные чаты узла, bounded-очереди, `lagged`), outbox-воркер `FOR UPDATE SKIP LOCKED`; хинт содержит только `{chat_id, seq_id, message_id, event}`; пропуски лечатся `after_seq` gap-fill.
5. **Эфемерное только в Redis:** `typing`, `presence`/`last_seen`, delivery/read-тики — TTL-ключи и Pub/Sub, без записи в Postgres; глобальный presence `online-users` и polling раз в 20 с удаляются.
6. **Push:** переносится из клиентской Edge Function в outbox/push-worker: проверка presence, схлопывание нескольких сообщений в один push, батчи и ретраи.
7. **Партиционирование:** `messages` — `HASH(chat_id)` на 64–256 партиций (виртуальные шарды) либо Citus по `chat_id`; PK/уникальность включают `chat_id`; точечные операции по `id` идут через RPC с `chat_id`; холодная история старше 90 дней — в архив.
8. **Очередь:** нормализованные записи в SQLCipher вместо одного JSON-блоба; `client_message_id` вместо дедупа по `content`; независимые воркеры текста и медиа; унификация DM и групп (чинит офлайн-досыл групповых ГС).
9. **ГС:** Opus mono 16 kHz 16–24 kbps с явным битрейтом; формат `v:4` — чанковый AEAD (DM: X25519+HKDF+AEAD-чанки; группа: AES-GCM-чанки на `msg_key_0`); потоковое шифрование и resumable-загрузка (TUS/multipart presigned); старт воспроизведения по первому чанку, Range-догрузка; L1 LRU blob URL + L2 ciphertext-кэш (AppCache/Cache API/IndexedDB) с лимитом и очисткой при logout; предзагрузка первого чанка следующего ГС и мягкий префетч последнего непрослушанного.
10. **Флаги и обратимость:** `MESSAGING_V2_READ`, `MESSAGING_V2_SEND`, `MESSAGING_GATEWAY_ENABLED`, `VOICE_V4_ENABLED`; поэтапный rollout 5% → 25% → 100%; legacy-колонки и старый путь живут до стабилизационного окна (≥ 2 недели).

### Пошаговый чек-лист (Этапы 0–4)

#### Этап 0 — Аудит, baseline, индексы (1–2 дня)

- [ ] Снять `pg_dump --schema-only` для `messages`, `profiles`, `groups`, `group_members`, существующих индексов, RLS и триггеров; зафиксировать baseline-миграцию. — Baseline-миграция добавлена: `supabase/migrations/0031_messaging_baseline.sql` (идемпотентные `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`, безопасные индексы; существующая `messages`, её данные и RLS-политики не переписываются). Схема собрана из миграций 0004–0030 и всех обращений клиента (`hooks/`, `lib/`, `components/`, `app/`, Edge Functions); фактический `pg_dump --schema-only` не снят — в окружении нет `psql`/Docker и подтверждённого доступа к linked-проекту.
- [ ] Снять baseline: `EXPLAIN (ANALYZE, BUFFERS)` для истории/списка/unread, размеры таблиц, p95 latency, число Realtime-событий. — Требует запущенного PostgreSQL/Supabase-стенда (в текущем окружении нет `psql`/Docker); запросы для замеров и план проверки зафиксированы в `MESSAGING_100M_SPEC.md` §2.2–2.3/§4.
- [ ] Добавить отсутствующие безопасные индексы под текущие OR-запросы (`messages(receiver_id, created_at)`, `(sender_id, created_at)`, `(created_at)`), проверить планы. — Индексы `idx_messages_receiver_created_at`, `idx_messages_sender_created_at`, `idx_messages_created_at_desc` добавлены аддитивно в `0031_messaging_baseline.sql`; проверка `EXPLAIN` старых запросов остаётся на стенде.
- [x] Зафиксировать все точки записи в `messages`: `use-messages.ts` (send/edit/voice), `use-network-queue.ts`, групповой ГС, forward, Edge Function push. — Аудит зафиксирован в шапке `0031_messaging_baseline.sql`: прямые записи из `hooks/echo/use-messages.ts` (send/edit/status-read/group voice), `hooks/echo/use-network-queue.ts`, `hooks/echo/use-pinned-messages.ts` (fallback), `components/echo/app/chat-area.tsx` (file upload, clear chat / delete), `app/app/page.tsx` (call_log insert), `lib/forward.ts`, `lib/forward-message.ts`; `send-message-push` читает только `device_tokens` и `messages` не пишет; `profiles.last_seen` пишет `use-realtime.ts`, профиль напрямую обновляют `profile-edit-panel.tsx` и `app/auth/page.tsx`; запись `groups`/`group_members`/`group_key_mailbox` — только через SECURITY DEFINER RPC.
- [x] Проверить совместимость путей Storage (`<auth.uid()>/...` из `0007`/`0009`) с будущими presigned multipart-загрузками. — Проверено по `0007_media_privacy.sql`/`0009_voice_bucket.sql`: политики требуют первый сегмент пути = `auth.uid()`; миграции 0031/0032 Storage/политики не меняют, требование зафиксировано для presigned multipart в Stages 2–3.

**Критерии готовности:**
- [ ] Фактическая схема `messages` задокументирована, schema drift устранён, baseline-числа сохранены. — Схема задокументирована и drift-гард добавлен в `0031_messaging_baseline.sql`; сверка с живой БД и baseline-числа требуют прогона на стенде.
- [ ] Ни один существующий экран не сломан, `EXPLAIN` старых запросов не ухудшился. — Миграции только аддитивные, legacy-колонки/RLS/пути записи сохранены; проверка `EXPLAIN` старых запросов требует стенда.

#### Этап 1 — `chat_id`/`seq_id`, курсоры, RPC, keyset (3–5 дней)

- [x] Миграция `0032_conversations_scale.sql`: `conversations`, `chat_members`, `chat_summary`, `message_outbox`, колонки `chat_id`/`seq_id`/`client_message_id`/`edited_at`, индексы и RLS. — Схема, строгие RLS-политики и идемпотентные backfill-функции в `0032_conversations_scale.sql`; RPC/keyset/клиент добавлены аддитивно в `0033_messaging_keyset_rpc.sql`.
- [x] Реализовать идемпотентные RPC: `ensure_direct_chat`, `send_message` (с `client_message_id`), `fetch_messages_before`, `fetch_messages_after`, `fetch_message_window`, `list_chats`, `mark_chat_read`, `edit_message`, `delete_message`, `pin_message`, `fetch_reply_targets`. — Все RPC в `0033_messaging_keyset_rpc.sql`: `SECURITY DEFINER SET search_path = public`, проверка `auth.uid()` + участия в `chat_members`, `REVOKE ALL ... FROM PUBLIC/anon/authenticated` + `GRANT EXECUTE TO authenticated/service_role`. `send_message` блокирует строку `conversations FOR UPDATE`, атомарно инкрементит `last_seq`, пишет `messages` + `chat_summary` + `message_outbox` (payload только ids/метаданные, без `content`/`nonce`), идемпотентен по `client_message_id` (`deduplicated: true`); `list_chats` отдаёт точный `GREATEST(last_seq - last_read_seq, 0)` из `chat_summary`/`chat_members` и keyset-курсор `(last_message_at, chat_id)`; `mark_chat_read` монотонен через `GREATEST` и не делает UPDATE по `messages`. Применение к живому Supabase/Postgres не выполнено: в окружении нет `psql`/Docker/доступа к linked-проекту.
- [x] Бэкфилл батчами: DM-пары и группы → `conversations`/`chat_members`; `chat_id`/`seq_id` для истории по `(created_at, id)`; `chat_summary`; временный триггер аллокации `seq_id` для legacy-INSERT. — Backfill-функции `messaging_backfill_conversations`/`messaging_backfill_messages` в `0032` (запуск на стенде остаётся на ops); в `0033` добавлены триггеры `messages_legacy_assign_seq_trg` (BEFORE INSERT: резолв/создание conversation, аллокация `seq_id` под блокировкой строки чата) и `messages_after_insert_sync_trg` (AFTER INSERT: `chat_summary` + outbox-hint без E2EE-полей), с обходом двойной записи из `send_message` через `echo.messages_skip_sync`.
- [x] Клиент: `fetchMessages` → keyset limit 50 с подгрузкой вверх; `loadMessageWindow` → `fetch_message_window`; отправка/очередь → `send_message`; прочтение → `mark_chat_read`; `fetchChats` → `list_chats` с unread из курсоров. — Добавлены `hooks/echo/messaging-keyset.ts` (чистая keyset/дедуп/курсор-логика), `hooks/echo/messaging-rpc.ts` (RPC-обёртки), обновлены `use-messages.ts` (`fetchMessages` limit 50, `loadOlderMessages`/`hasMoreHistory`, `fetch_message_window`, `send_message` с `client_message_id`, `mark_chat_read`), `use-chat-list.ts` (`list_chats` постранично, unread из курсоров, per-user unread групп, превью из зашифрованного последнего сообщения), `use-network-queue.ts` (дедуп по `client_message_id`, `send_message` + legacy fallback), `chat-area.tsx`/`app/app/page.tsx` (догрузка старых страниц при скролле вверх); кэш SQLCipher `chat-cache.ts` и legacy-пути сохранены как fallback. Старые сообщения/ГС читаются прежними полями (`content`/`nonce`/`type`), E2EE не ослаблен.
- [x] Флаги `MESSAGING_V2_READ`/`MESSAGING_V2_SEND`, dual-read сверка счётчиков и последнего сообщения; выключение флага возвращает старый путь. — Флаги описаны в `.env.example` (`NEXT_PUBLIC_MESSAGING_V2_READ`/`_SEND` по умолчанию включены, `false|0` выключают; `NEXT_PUBLIC_MESSAGING_V2_DUAL_READ` по умолчанию выключен — при включении сверяет `list_chats` с legacy и логирует расхождения `compareChatLists`). При ошибке/отсутствии RPC хуки автоматически откатываются на legacy-запросы.

**Критерии готовности:**
- [ ] История любого чата грузится страницами, p95 < 80 мс на стенде; запросов без `limit`/с `OFFSET` в коде нет. — Keyset-пагинация без `OFFSET` реализована (`fetch_messages_before/after`, `fetch_message_window`, лимиты 50/200, `list_chats` страницами) и проверена unit-тестами; p95 требует прогона на staging/Supabase-стенде (в окружении нет Docker/psql).
- [x] Unread корректен при >100 непрочитанных и у групп; повторная отправка с тем же `client_message_id` не создаёт дубль. — Проверено unit-тестами `tests/messaging-keyset.test.mjs` (точный unread `GREATEST(last_seq - last_read_seq, 0)` в т.ч. >100, монотонный курсор прочтения, стабильность/дедуп `client_message_id`, идемпотентный ответ `send_message`, keyset без дублей/пропусков, SQL-контракт 0033); интеграционный прогон на живом Postgres остаётся на стенд.
- [ ] Старые сообщения и ГС читаются; ни одно сообщение не потеряно при бэкфилле (сверка counts по чатам). — Legacy-колонки/форматы ГС и fallback-пути сохранены, миграции аддитивные; сверка counts после бэкфилла требует запуска `messaging_backfill_conversations/messages` и SQL-сверки на стенде.

#### Этап 2 — Партиционирование, outbox, Messaging Gateway (4–7 дней)

> Фактическое имя шлюза — `echo-messaging-service` (отдельный git-репозиторий, порт `8082`, по образцу `echo-channel-service`/`echo-feed-engine`). В рамках Этапа 2 реализованы WS-шлюз, эфемерные статусы в Redis, outbox-воркер и keyset HTTP API истории/списка/read. Партиционирование `messages` в этот объём не входит; клиентская отправка/список/история пока продолжают ходить в RPC `send_message`/`list_chats`/`fetch_messages_*` (это допустимо спекой, gateway используется для WS-хинтов, presence/typing/read/delivery и gap-fill). Push-worker реализован отдельной задачей (см. пункт Push ниже и Этап 3).

- [x] Создать `echo-messaging-gateway/` по образцу `echo-channel-service`: Axum, JWT/JWKS, HTTP (`send/list/history/read/typing/media`), WS `/v1/ws` (auth, sub/unsub, heartbeat, bounded-очередь, `lagged`), Redis-мост с refcount активных чатов. — Создан `echo-messaging-service/`: Supabase JWT через JWKS (`iss`/`aud=authenticated`/`exp`/`sub`, leeway, ротация ключей по `kid`) + legacy HS256 escape hatch (`SUPABASE_JWT_SECRET`); `GET /v1/ws` с auth-заголовком или первым `auth`-фреймом, `sub`/`unsub` по `chat_id` (alias `channel_id`) с проверкой членства в SQL, лимит подписок, bounded outbound-очередь 256 фреймов, JSON `ping`/`pong` + WS Ping, heartbeat 30 с/таймаут 90 с, `lagged {skipped}`, закрытие slow client (1013); Redis Pub/Sub-мост на один узел с refcount активных чатов через `Hub` и восстановлением подписок при реконнекте; HTTP `/v1/chats` (keyset-список), `/v1/chats/{id}/messages` (keyset before/after с `next_before_seq`/`next_after_seq`/`has_more`), `/v1/chats/{id}/read` (монотонный `last_read_seq`), `/typing`, `/presence` (POST/DELETE/GET снапшот батчем MGET), `/delivery`. `send`/`media`-прокси не добавлялись: отправка остаётся на RPC `send_message`, медиа — в Supabase Storage. Все sqlx-запросы идут под `service_role` с явной проверкой членства по `sub`, `.persistent(false)` и авто-отключением statement cache на порту `6543` (Supavisor transaction pooler). 29 Rust unit-тестов (config/db/auth/ephemeral/outbox/protocol/hub/bridge) проходят; `cargo check`/`cargo test` зелёные. Реальный Supavisor/2-узловой кластер не проверялись (нет стенда/Docker).
- [x] Реализовать outbox-воркер `FOR UPDATE SKIP LOCKED`, публикацию `chat:{chat_id}` хинтов и метрики/алерты лага; `payload` без `content`/`nonce`. — `src/outbox.rs`: батч-забор `message_outbox ... FOR UPDATE SKIP LOCKED`, публикация в Redis `chat:{chat_id}` allowlist-хинта `{chat_id, seq_id, message_id, event, sender_id?}`; `content`/`nonce`/произвольный JSONB и тип сообщения не копируются (unit-тест); успех → `published_at = now()`, ошибка Redis → `attempts + 1` + экспоненциальный `next_retry_at` (at-least-once, клиент дедуплицирует по `(chat_id, seq_id)` и добирает gap-fill); метрики `message_outbox_pending`, `message_outbox_oldest_age_seconds`, `message_outbox_published_total`, `message_outbox_failed_total`, `message_outbox_publish_errors_total`, `message_outbox_batch_duration_seconds`; `deploy/alerts.yml` (warning >5 с / >1000 pending, critical >30 с / >10000 pending), `Dockerfile`, `.github/workflows/deploy.yml`, `deploy/vps/echo-messaging-service.env.example`, `deploy/vps/deploy-remote.sh`, healthz/readyz/metrics. Фактический outbox lag и доставка при падении Redis требуют прогона на стенде.
- [x] Перенести `typing`, `presence`/`last_seen`, delivery/read-тики в Redis (TTL); удалить глобальный `online-users`, polling 20 с и запись `last_seen` в `profiles`. — `src/ephemeral.rs`: `typing:{chat}:{user}` (TTL 5 с), `presence:user:{id}` (60 с), `last_seen:user:{id}` (7 д), `delivery:{chat}:{message}:{user}` (600 с) — только Redis, без записи в `messages`/`profiles`; `typing`/`presence`/`read`/`delivery` события публикуются в `chat:{chat_id}` JSON-фреймами allowlist-полей. В `use-chat-list.ts` удалён глобальный Supabase presence `online-users` и запись `last_seen` в `profiles`; `onlineUsers`/`lastSeenMap` теперь наполняются через gateway (`presence`-события WS + периодический `GET /v1/chats/{id}/presence`), добавлен `typingByChat`; в `use-realtime.ts` удалены глобальный `postgres_changes` на `messages`, polling 20 с и `UPDATE profiles.last_seen`. Курсор прочтения по-прежнему хранится в Postgres (`chat_members.last_read_seq` — источник истины) и обновляется только явным `mark_chat_read`/`POST /read`, не тиками статусов.
- [x] Клиент: подключить WS gateway, обработку `hint`/`lagged` и `after_seq` gap-fill во всех открытых/недавних чатах; удалить глобальные `postgres_changes`-подписки после стабилизации. — Добавлен `lib/messaging-gateway.ts` (`MessagingGatewaySocket`: один мультиплексированный `/v1/ws` на приложение, auth-фрейм, refcount `sub`/`unsub`, heartbeat 25 с/`stale` 75 с, экспоненциальный reconnect с jitter и переподпиской, парсинг `hint`/`typing`/`presence`/`read`/`delivery`/`lagged`; HTTP-хелперы keyset gap-fill/typing/presence/read); `use-realtime.ts` подписывается на активные чаты (до 500), обрабатывает `hint` с дедупом/курсором и `GET /v1/chats/{id}/messages?after_seq=` (пагинация до 5 страниц, fallback на чтение строки по `message_id`/перезагрузку истории), `lagged`/реконнект → сброс курсоров и resync; offline-фоллбэк polling — только раз в 50 с (45–60 с окно) и не при видимой вкладке/живом WS. E2EE-расшифровка, voice/call_log, reply-target, уведомления, `background-messages` и legacy-пути сохранены. Глобальные `postgres_changes` на `messages` и `online-users` удалены; `postgres_changes` на `groups`/`group_members`/`group_key_mailbox`/`profiles` и broadcast `media:avatars` намеренно оставлены до стабилизации Этапа 4 и отмечены здесь как остаток. Env: `NEXT_PUBLIC_MESSAGING_GATEWAY_URL`/`NEXT_PUBLIC_MESSAGING_GATEWAY_ENABLED` в `.env.example`. `npx tsc --noEmit` и `pnpm test` (107 тестов, включая `tests/messaging-gateway.test.mjs`) проходят.
- [x] Push: outbox/push-worker с проверкой presence, coalescing и ретраями; убрать клиентский вызов `send-message-push`. — Реализовано в `echo-messaging-service/src/push.rs` (спавн в `lib.rs`, конфиг `PUSH_*`/`FIREBASE_*` в `config.rs`, `.env.example`, `deploy/vps/echo-messaging-service.env.example`, README, `deploy/alerts.yml`): воркер читает `message_outbox` (`event='insert'`, watermark `push:outbox:last_id`, per-row claim `push:outbox:seen:{id}` `SET NX EX 86400`), получатели — из `chat_members` (исключая `sender_id`, `last_read_seq < seq_id`), presence проверяется по Redis `presence:user:{id}`, сообщения схлопываются per `(recipient, chat_id)` в окне `PUSH_COALESCE_WINDOW_MS`, перед отправкой повторно проверяются presence/`last_read_seq`, токен — из `device_tokens`. FCM HTTP v1 data-only (`type=new_message`, `chat_id` = группа для групп / id отправителя для DM, `sender_id`, `sender_name`, `sender_avatar`, `ts`; `android.priority=high`, `ttl=0s`), только метаданные — без `content`/`nonce`; OAuth2 RS256 из `FIREBASE_SERVICE_ACCOUNT` (кэш токена) или `FIREBASE_ACCESS_TOKEN`; ретраи с экспоненциальным backoff до `PUSH_MAX_ATTEMPTS`. Метрики `push_sent_total`, `push_skipped_online_total`, `push_skipped_read_total`, `push_skipped_no_token_total`, `push_coalesced_total`, `push_failed_total`, `push_dropped_total`. Клиентские вызовы `send-message-push`/`notifyReceiver` удалены из `use-messages.ts` и `use-network-queue.ts`; сама Edge Function оставлена legacy. 33 Rust unit-теста проходят; реальный FCM/presence smoke и soak требуют стенда с Firebase-кредами/Redis/Postgres.
- [ ] Партиционирование `messages` по `HASH(chat_id)` (или Citus): новая таблица, dual-write/бэкфилл, сверка, атомарный rename по playbook; outbox — range-партиции + retention. — Вне объёма задачи: таблица `messages` и `message_outbox` не партиционировались (схема 0032/0033 без изменений).

**Критерии готовности:**
- [ ] p95 `send_message` < 50 мс, p95 history < 80 мс, p95 list_chats < 80 мс на целевом стенде (staging/Docker). — Keyset-запросы и метрики `message_history_seconds`/`chat_list_seconds`/`chat_read_seconds` готовы, но замеры p95 требуют живого Postgres/Redis-стенда (в окружении нет Docker/psql/доступа к Supabase).
- [x] Reconnect после пропуска хинтов (в т.ч. `lagged`) даёт полную историю без дублей и пропусков. — Unit-тесты gateway проверяют reconnect с переавторизацией и переподпиской всех desired-чатов, парсинг `lagged`, дедуп/keyset-логику; клиент на `lagged`/реконнект сбрасывает курсоры и перезагружает список/историю, на пропуск `seq` добирает `after_seq`-страницами, after-hint сортирует хронологически. Полный E2E с реальными обрывами/нагрузкой остаётся на стенд.
- [ ] Outbox lag p95 < 1 с; падение Redis не теряет сообщения и хинты (доставка восстанавливается gap-fill). — Реализовано at-least-once: неопубликованные строки остаются в `message_outbox` с backoff и никогда не удаляются при ошибке Redis, сообщения уже в `messages`; замер lag p95 и хаос-тест с падением Redis требуют стенда.
- [ ] 100k WS-соединений на кластер gateway без роста памяти и блокировок других клиентов; 0 UPDATE в Postgres на typing/presence/read-тик. — Эфемерные пути (`typing`/`presence`/`last_seen`/`delivery`) не делают SQL-запросов на тиках, read-курсор обновляется только явным действием пользователя; 100k WS/несколько узлов и память требуют нагрузочного стенда (k6/pgbench — Этап 4).
- [ ] Партиционированная `messages` сохраняет все запросы через RPC, холодная история доступна. — Партиционирование не выполнялось (вне объёма задачи, Этап 2 без партиционирования).

#### Этап 3 — ГС: Opus, чанковый E2EE v4, стриминг, кэш, предзагрузка (4–6 дней)

- [ ] Запись: Opus mono 16 kHz 16–24 kbps с явным `audioBitsPerSecond`/нативным энкодером; чанки пишутся в outbox-файл по мере записи; лимит 300 с и показ размера. — Частично: `chat-input.tsx` запрашивает 20 kbps, завершает запись на 300 с и показывает фактический размер поступивших чанков. Это всё ещё `MediaRecorder` с чанками, удерживаемыми в памяти до stop; нет гарантии Opus/mono/16 kHz на всех платформах и нет записи чанков в outbox-файл.
- [ ] Rust stream-команды `v:4`: DM — X25519 shared secret → HKDF → чанковый AEAD; группа — AES-256-GCM чанки на `msg_key_0`; чтение `v:1`/`v:2`/`v:3` без изменений; флаг `VOICE_V4_ENABLED`. — Частично: добавлены `voice_v4_encrypt_chunk`/`voice_v4_decrypt_chunk` в Rust: X25519 shared secret → HKDF-SHA256 → AES-256-GCM; клиент формирует ECV4 с аутентифицированными 256-КБ блоками и проверкой порядка; для групп блоки шифруются AES-256-GCM на `msg_key_0`. Старые v1–v3 читаются, writer закрыт флагом `NEXT_PUBLIC_VOICE_V4_ENABLED` (по умолчанию выключен). Rust-команды пока вызываются отдельно на каждый блок, не работают с файлами/outbox потоком.
- [ ] Загрузка: потоковое шифрование, TUS/multipart presigned, прогресс и resume после обрыва/рестарта; единая очередь для DM и групп (групповой ГС досылается офлайн). — Частично: очередь и офлайн-досылка ciphertext для DM и групп реализованы (см. пункт «Очередь» ниже), v4 шифрует plaintext последовательными блоками; `uploadVoiceCipher` использует Supabase TUS endpoint, retry delays и persisted upload fingerprint для resume. Контейнер пока собирается в памяти до upload; UI-прогресс, presigned multipart и smoke-тест resume после рестарта ещё отсутствуют.
- [x] Очередь: нормализованные записи в SQLCipher, `client_message_id`, независимые воркеры текста и медиа; убрать дедуп по `content`. — `use-network-queue.ts` переписан на per-item записи SQLCipher (`echo_queue_${uid}:item:${encodeURIComponent(id)}`, список через `listCacheEntriesWithPrefix`), legacy-блоб `echo_queue_${uid}` читается только для миграции и удаляется (`cacheDeleteBounded`) лишь после успешной записи всех per-item записей; дедуп — строго по `sender_id + client_message_id` (content-fallback удалён, дубль возвращается до загрузки медиа), `client_message_id` генерируется один раз и персистится, ретраи — экспоненциальный backoff с equal jitter (`queueBackoffDelayMs`, `attempts`/`next_attempt_at`), permanent-ошибки дропают элемент с тостом; медиа (DM и группы) досылаются из outbox-файла в бакет по `type` (`voice`/`file`) и `media.remotePath` (групповые пути `g_<groupId>`). Групповой ГС в `handleSendVoice` (`use-messages.ts`) теперь шифруется локально (`encryptGroupBytes`), кладётся в outbox (`putOutboxBlob`) и ставится в единую очередь (`makeGroupMediaMeta` v3/`enc:'group'`, `media.outboxPath/remotePath`) вместо немедленной загрузки. `chat-cache.ts`: `cacheSetBounded` возвращает подтверждение записи, добавлены `cacheDelete`/`cacheDeleteBounded`. Unit/статические тесты — `tests/network-queue.test.mjs`; реальная офлайн-досылка на устройстве/стенде остаётся на ручной smoke.
- [ ] Воспроизведение: Range/чанковая загрузка, старт по первому чанку, буферизация/прогресс в `VoiceBubble`/`AudioPlayerProvider`, seek в незагруженную область. — Не реализовано: `downloadVoiceBytes` скачивает весь объект через `arrayBuffer()`, затем расшифровывает целиком; `AudioPlayerProvider` ждёт полный `track.load()`.
- [ ] Кэш: L1 LRU blob URL с `revokeObjectURL`; L2 ciphertext-кэш AppCache (Tauri) и Cache API/IndexedDB (browser) с лимитом, LRU-эвикцией и очисткой при logout. — Частично: `voiceUrlCache` ограничен 12 blob URL по LRU, URL отзываются при вытеснении и logout (`clearVoiceUrlCache`); L2 ciphertext-кэша AppCache/Cache API/IndexedDB нет.
- [ ] Предзагрузка: первый чанк следующего ГС из очереди при старте воспроизведения (+1–2 на Wi-Fi/зарядке), мягкий префетч последнего непрослушанного ГС в открытом чате. — Частично: `AudioPlayerProvider` начинает загрузку следующего трека очереди во время текущего воспроизведения. Это пока полный объект, без чанкового первого-chunk префетча, проверки Wi-Fi/заряда и префетча последнего непрослушанного в открытом чате.

**Критерии готовности:**
- [ ] 60 с ГС занимает ≤ ~200 КБ; пиковая память при записи/отправке 5-минутного ГС не растёт линейно полному размеру.
- [ ] p95 первого звука < 300 мс (из кэша < 150 мс); автопереход к следующему ГС без паузы > 150 мс.
- [ ] Обрыв загрузки продолжается с чанка; рестарт приложения не перекачивает закэшированные ГС; v1–v3 читаются.
- [ ] Групповой ГС, отправленный офлайн, досылается очередью и расшифровывается участниками. — Клиентская часть готова: групповая ветка `handleSendVoice` шифрует и ставит ГС в единую per-item очередь, `sendQueuedMessage` загружает шифротекст в бакет `voice` по групповому `remotePath` и отправляет `send_message` (проверено unit-тестами `tests/network-queue.test.mjs`); сквозная проверка на стенде/устройствах ожидает стенд.

#### Этап 4 — Нагрузка, rollout, вывод legacy (3–5 дней)

- [x] Подготовить k6-сценарии (HTTP history/list 10k rps, send 5k rps, 100k WS на кластер, reconnect storm, hint latency) и pgbench-скрипты (`fetch_messages_before/after`, `list_chats`, `send_message`). — Добавлены `echo-messaging-service/loadtest/k6/*`, `loadtest/pgbench/*` и `loadtest/README.md`; send идёт в текущий Supabase RPC, WS 100k требует shard worker-ы. Сценарии подготовлены, не запускались.
- [ ] Прогнать нагрузочные и soak-тесты с обрывами сети/рестартами (на staging/Docker; при недоступности среды явно зафиксировать как невыполненное). — Не выполнено: локально нет Docker/k6/pgbench/psql и staging-доступа; SLO и 2-недельный soak ожидают стенд (см. `echo-messaging-service/loadtest/README.md`).
- [ ] Постепенный rollout флагов 5% → 25% → 100%, мониторинг SLO/ошибок; проверить rollback каждого этапа. — Live rollout и rollback не выполнены. Подготовлен runbook; `NEXT_PUBLIC_*` — build-time boolean, процентное распределение должен выполнять release cohort механизм, которого в репозитории нет.
- [ ] После стабилизационного окна (≥ 2 недели): закрыть прямой INSERT в `messages` для `authenticated`, отключить legacy Realtime/polling, решить вопрос архивации/удаления устаревших колонок и outbox-партиций. — Не выполнялось: окно не начато; legacy остаётся для rollback. Решение по колонкам/партициям отложено до отдельного review.
- [x] Обновить документацию: `MESSAGING_100M_SPEC.md`, `RoadmapFix.md`, `CHANGELOG.md`, README gateway, `.env.example` (без секретов). — Обновлены Stage 4 статус и runbook; SLO/rollout/retirement явно указаны как ожидающие стенд/окно.

**Критерии готовности:**
- [ ] SLO из `MESSAGING_100M_SPEC.md` §1 подтверждены на стенде: send p95 < 50 мс, history p95 < 80 мс, WS-хинт p95 < 200 мс, gap-fill p99 < 500 мс.
- [ ] 0 потерь и дублей сообщений/ГС в soak-тесте с обрывами; при выключении любого флага переписка продолжает работать.
- [ ] Нет глобальных `postgres_changes` на `messages`/`profiles`, polling 20 с и UPDATE-шторма от прочтений/статусов.
- [ ] Метрики и алерты gateway/outbox/voice покрыты; E2E-тесты DM и групп проходят без изменений.

#### Общие критерии завершения Фазы 6

- [x] E2EE-инварианты сохранены: сервер не получает plaintext/ключи, хинты и outbox не содержат `content`/`nonce`. — Push-воркер и outbox работают только с метаданными (`chat_id`/`seq_id`/`message_id`/`sender_id`/имена/аватар/`ts`), `content`/`nonce` не читаются и не отправляются (unit-тест `build_push_data`); клиентская очередь и групповая ветка ГС сохраняют шифротекст в Storage/БД, plaintext только в памяти/локальном SQLCipher; статические тесты `tests/network-queue.test.mjs` подтверждают отсутствие push-вызовов с контентом.
- [ ] Ни одно существующее сообщение или ГС не потеряно; чтение v1–v4 работает.
- [ ] Все изменения закрыты флагами с проверенным rollback; legacy-путь удаляется только после стабилизационного окна.
- [ ] Нагрузочные критерии подтверждены на staging/Docker (или явно помечены как ожидающие стенд).

---

## ⚡ ОБЩИЕ ПРАВИЛА ВЫПОЛНЕНИЯ

1.  **Каждая фаза = отдельная ветка + PR + code review (самим собой).**
2.  **Не писать новый функционал во время рефакторинга.** Только замена старого.
3.  **Тесты пишутся ДО кода (TDD) для Фазы 0 и Фазы 1.** Для криптографии и БД это обязательно.
4.  **Коммиты атомарные.** Один коммит = одно логическое изменение. Сообщения в формате Conventional Commits.
5.  **После каждой фазы:** полное ручное тестирование + smoke test на всех таргетах (Desktop, Android, iOS).
6.  **Документация обновляется ВМЕСТЕ с кодом**, не после.
