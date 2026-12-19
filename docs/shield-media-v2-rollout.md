# Shield Media v2 — выкат, эксплуатация и проверка

Документ описывает порядок включения Shield Media v2, настройку секретов Edge
Functions и сценарии приёмки (этап 7). Локальные автотесты запускаются без
Supabase/Docker: `npm test` (35+ TS-проверок на Node) и
`cd src-tauri && cargo test --lib media::tests` (12 Rust-тестов).

## 1. Компоненты

| Слой | Файлы |
| --- | --- |
| Схема, RPC, триггеры | `supabase/migrations/0028_shield_media_v2.sql` |
| Edge Functions | `supabase/functions/register-media-key`, `release-media-key`, `media-cleanup` |
| Криптография v2 (Rust) | `src-tauri/src/media.rs` (`media_encrypt_v2`, `media_decrypt_v2`, `media_key_request_create`, `media_key_request_cancel`) |
| Клиентский сервис аватаров | `lib/avatar-service.ts`, `lib/media.ts`, `lib/groups.ts` |
| Кэш/загрузка медиа | `hooks/echo/use-secure-media.ts`, `components/echo/app/secure-image.tsx` |
| Синхронизация версий | `hooks/echo/profile-cache.ts`, `use-profile-details.ts`, `use-realtime.ts`, `app/app/page.tsx` |

Ключевые инварианты:

- `media_keys` недоступна клиентским ролям (`RLS` без policy, `REVOKE ALL` у
  `anon/authenticated`); чтение/запись только через `SECURITY DEFINER` RPC и
  Edge Functions под `service_role`.
- Версия аватара монотонна (`begin_avatar_update` под `FOR UPDATE` счётчика);
  commit с версией `<=` опубликованной отклоняется.
- Событие Realtime `media:avatars` / `version` содержит только
  `{ scope, id, version }`; после него клиент перечитывает строку под RLS и
  инвалидирует старый кэш.
- Кэш v3 (`echo_media_blob_v3:`) ключуется по `mediaId/keyId`, содержит
  `scope/owner/version/path/nonce/mime/algorithm/sha256/accountId`; старые
  ключи `echo_media_blob_v1:` не читаются.
- Зашифрованный legacy v1-аватар другого пользователя сразу даёт fallback;
  владелец может расшифровать свой v1 только при доступном старом ключе.

## 2. Порядок выката

1. **Схема.** Применить миграцию `0028_shield_media_v2.sql` (Supabase CLI /
   SQL editor). Она добавляет колонки-указатели, таблицы `media_keys`,
   `media_wrap_keys`, `media_version_counters`, `media_rollout`, RPC и
   триггеры. Колонки v1 не удаляются. По умолчанию:
   `v2_write_enabled = true`, `v1_write_blocked = false`.
2. **Ключ(и) обёртки DEK.** Сгенерировать X25519-пару для обёртки DEK
   (32-байтный секрет). В таблицу `media_wrap_keys` добавить строку с
   `id`, публичной частью `public_key` (base64) и `status = 'active'`.
   Приватные части положить в секрет Edge Function:
   `MEDIA_WRAP_KEYS={"<wrap_key_id>":"<base64 secret>"}`.
   Для ротации: добавить новую строку и новый ключ в `MEDIA_WRAP_KEYS`;
   `begin_avatar_update` берёт последний активный ключ. Старые ключи
   оставлять в `MEDIA_WRAP_KEYS`, пока живы версии, обёрнутые им (или
   переобернуть `wrapped_dek` через rewrap без перешифрования файла).
3. **Edge Functions.**
   ```bash
   supabase secrets set MEDIA_WRAP_KEYS='{"<wrap_key_id>":"<base64>"}' --project-ref <ref>
   supabase secrets set MEDIA_CLEANUP_SECRET='<long-random>' --project-ref <ref>
   supabase functions deploy register-media-key --project-ref <ref>
   supabase functions deploy release-media-key --project-ref <ref>
   supabase functions deploy media-cleanup --project-ref <ref> --no-verify-jwt
   ```
   `media-cleanup` не полагается на JWT пользователя: он принимает
   `Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY>` **или**
   `x-cleanup-secret: <MEDIA_CLEANUP_SECRET>`. `SUPABASE_URL` и
   `SUPABASE_SERVICE_ROLE_KEY` должны быть доступны функции как секреты/дефолты
   Supabase.
4. **Клиент, читающий оба формата.** Выпустить клиент с v2-чтением и
   v1-legacy fallback (этот код). Пока `v1_write_blocked = false`, старые
   клиенты ещё могут писать v1.
5. **Включить запись v2.**
   ```sql
   SELECT public.media_set_rollout(true, false); -- v2 write on, v1 still allowed
   ```
   Убедиться, что все пользователи обновились (старый клиент с v1-записью
   должен быть вытеснен).
6. **Фоновая/ленивая миграция v1.** Владелец при открытии своего старого
   аватара переопубликовывает его как v2 (`recoverLegacyAvatarBlob` +
   `uploadAvatarV2`); незашифрованные legacy из приватного bucket читаются
   через signed URL (`no-store`) и также могут быть переопубликованы.
   Дополнительно можно прогнать cleanup/миграцию фоновым заданием.
7. **Cutover (запрет v1-записи).**
   ```sql
   SELECT public.media_set_rollout(true, true);
   ```
   После этого:
   - прямой `UPDATE profiles/groups` avatar-колонок блокируется триггером
     `guard_avatar_write_v2`;
   - старый 4-аргументный `group_update_metadata` и запись v1 возвращают
     ошибку «Требуется обновление приложения (Shield Media v2)»;
   - старый клиент получает явную ошибку, а не тихую потерю аватара.
8. **Очистка.** Настроить периодический вызов (cron / pg_cron + pg_net /
   внешний планировщик) `POST /functions/v1/media-cleanup` с заголовком
   `x-cleanup-secret`. Функция забирает `revoking`-ключи с lease 10 минут,
   удаляет объекты через Storage API и фиксирует завершение; при сбое ключи
   повторятся после истечения lease. Отсутствие объекта считается успехом.
   Ключи старше `revoke_after` (15 минут grace после commit) удаляются.

### Проверка после выката

```sql
SELECT * FROM public.media_rollout WHERE id = true;
-- активный ключ обёртки
SELECT id, key_id, status, created_at FROM public.media_wrap_keys ORDER BY created_at DESC;
-- зависшие revoking / черновики
SELECT id, scope, owner_id, version, status, revoke_after, created_at
FROM public.media_keys WHERE status IN ('draft','revoking') ORDER BY created_at;
```

## 3. Автотесты

```bash
npm test
# 35+ проверок: lib/media.ts v2, avatar-service, v3-кэш/инвалидация/события,
# useAvatarMediaV2 (хук), profile-cache version-safety.
cd src-tauri && cargo test --lib media::tests
# 12 проверок: roundtrip v2, неверный ключ, keyId/обёртка, AAD/header/path/
# version mismatch, nonce 12 байт, rewrap, одноразовая пара, SHA-256.
npx tsc --noEmit
```

Покрытые автотестами сценарии этапа 7:

- roundtrip v2, отказ при неверном ключе/обёртке, несовпадение AAD, заголовка,
  версии, path, mediaId, keyId; подмена шифротекста → `corrupted`;
- `decryptMediaV2`: истёкшая сессия → один refresh и повтор; повторный 401 →
  `auth`; 403 → `denied` без refresh; несовпадение ответа release с
  метаданными → `stale` без расшифровки;
- шифрование v2 не зависит от E2EE-сида (не вызывает legacy-команды);
- upload-поток: compress → begin → encrypt → signed upload (immutable
  cache-control, без upsert) → register → commit → инвалидация старых версий;
  ошибка шифрования/несовпадение commit не инвалидируют кэш;
- legacy v1: зашифрованный legacy никогда не fallback'ится на `src`;
  незашифрованный — только через signed URL и `cache: "no-store"`;
- v3-кэш: ключ `mediaId/keyId`, проверка version/path/sha256/accountId,
  удаление при несовпадении, отсутствие чтения старого префикса;
- инвалидация: удаление только `< minVersion` или всех версий, отзыв blob URL,
  смена аккаунта чистит L0 и `echo_media_blob_v3:`;
- `useAvatarMediaV2`: сброс/перезагрузка при инвалидации/смене аккаунта,
  offline → online повтор, устаревший in-flight ответ не применяется;
- `profile-cache`: ответ/событие с меньшей `avatar_version` не откатывает
  аватар, но применяет остальные поля; новая версия обновляет `avatar_media`
  атомарно (в т.ч. переход v2→v1 → `avatar_media = null`).

## 4. Ручные сценарии приёмки на реальном Supabase

Требуются два клиента (A — ПК, B — телефон) и третий аккаунт (C / удалённый
участник группы). Перед началом: миграция и функции применены, ключ обёртки
активен, `MEDIA_WRAP_KEYS` задан.

1. **Синхронизация профиля A → B.** A меняет аватар в редакторе профиля. В
   Network: `begin_avatar_update` → `media_encrypt_v2` → upload (immutable) →
   `register-media-key` 200 → `commit_avatar_update` 200. На B приходит
   broadcast `{scope:"profile", id:A, version:N}` без path/ключа; B перечитывает
   строку `profiles` и показывает новый аватар. На третьем устройстве A
   (или после перезапуска) — тот же новый аватар, старый blob не показывается.
2. **Смена B и отсутствие старых кэшей.** B меняет аватар → A видит новую
   версию (version N+1), старый blob URL отозван, в SQLCipher нет записей
   старой версии (`echo_media_blob_v3:<oldMediaId>/<oldKeyId>` удалён).
3. **Конкурентная публикация.** A и B одновременно начинают смену аватара
   (одинаковый `avatar_version` до commit). Оба получают разные версии
   (счётчик `FOR UPDATE`). Побеждает версия, закоммиченная позже; на обоих
   устройствах в итоге версия с большим номером; commit более старой версии
   после публикации новой отклоняется.
4. **Группа: админ меняет аватар.** Участник-админ загружает аватар группы.
   Все участники получают broadcast и видят новый аватар. Удалённый участник
   (C) при попытке `release-media-key` получает 403 → UI `denied`/fallback,
   ключ не выдаётся. Не-админ/участник не может `begin_avatar_update`/commit
   (ошибка прав), но чтение — может.
5. **Офлайн после смены.** B был офлайн, пока A сменил аватар. B показывает
   старую версию из кэша, но не выдаёт её за новую. При возврате сети /
   фокусе окна B сверяет версии, инвалидирует старую и загружает актуальную.
6. **Ошибки транспорта и ключей.**
   - Истёкший signed URL: fetch возвращает 400/401/403 на Storage → клиент
     перезапрашивает signed URL один раз и успешно грузит объект.
   - Истёкшая сессия: `release-media-key` 401 → один refresh сессии → повтор.
     Повторный 401 → `denied`, без бесконечного цикла.
   - Отозванный/неактивный ключ: `release-media-key` 403/410 → `denied`,
     событие «метаданные устарели» инициирует перечитывание строки; новый
     ключ выдаётся только для активной версии.
   - Повреждённый ciphertext: подменить байт в объекте → расшифровка
     `corrupted` → кэш удалён → ровно один повтор загрузки → при повторной
     ошибке статус `corrupted` + fallback, без бесконечного retry.
   - Несовпадение AAD (path/header/version): подменить путь или заголовок в
     объекте/метаданных → Rust отклоняет до расшифровки → `stale`, UI
     перечитывает метаданные.
   - Офлайн без кэша: статус `offline`, сеть не дёргается; по `online` — одна
     повторная попытка.
7. **Legacy v1.**
   - Чужой v1-аватар (зашифрованный, `path`+`nonce` в строке) у зрителя без
     ключа сразу показывает fallback, запрос `loadSecureMediaUrl` не идёт.
   - Владелец со старым ключом E2EE открывает свой v1-аватар → расшифровка →
     редактор предлагает переопубликовать в v2 → после commit версия v2,
     старый v1-ключ переведён в `revoking`; если ключа нет — предложение
     выбрать файл заново.
   - Старый незашифрованный аватар из приватного bucket (только `avatar_url`)
     открывается через signed URL (`cache: "no-store"`), лениво
     переопубликовывается владельцем как v2.
8. **Cutover v1.** Выполнить `SELECT public.media_set_rollout(true, true);`.
   Старый клиент (с прежней сборкой) пытается сменить аватар профиля/группы —
   получает явную ошибку «Требуется обновление приложения (Shield Media v2)»;
   прямой SQL `UPDATE profiles SET avatar_url = ...` / `avatar_storage_path`
   / `avatar_version` под ролью `authenticated` блокируется триггером. Новый
   клиент продолжает загружать v2. Колонки v1 остались в схеме.
9. **Отзыв/ротация ключа обёртки.** Добавить новую строку в `media_wrap_keys`
   + `MEDIA_WRAP_KEYS`, новый `begin_avatar_update` использует новый
   `wrap_key_id`; старый ключ продолжает выдаваться для старых версий, если
   он есть в `MEDIA_WRAP_KEYS`. Обёртка без ключа в env → 409 `stale` при
   register, draft не коммитится.
10. **Cleanup.** После commit старой версии дождаться `revoke_after` (15 мин)
    и вызвать `media-cleanup`; проверить, что объект удалён из bucket, строка
    `media_keys` переведена в `status = 'revoked'`, повторный вызов безопасен;
    при ошибке Storage lease истекает через 10 минут и ключ повторно
    забирается.

## 5. Остаточные риски

- В `lib/groups.ts` серверного version-контроля текстовых метаданных группы
  нет (есть только `p_expected_avatar_version` для аватарного commit).
  Гонка переименования смягчена слиянием с свежими расшифрованными
  `name`/`bio` перед commit (`nameExplicit`/`bioExplicit` +
  `resolveLatestText`), но окно между чтением свежих метаданных и commit
  остаётся; при необходимости нужен отдельный монотонный `metadata_version`
  для групп.
- Эвикция персистентного кэша (`evictPersistedMedia`) при превышении лимитов
  может вызывать перезагрузку активных аватаров по сети при большом числе
  одновременно видимых записей (защищён только только что записанный ключ).
