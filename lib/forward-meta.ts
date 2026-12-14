/**
 * Метаданные пересланного сообщения.
 *
 * Пересылка живёт ВНУТРИ E2EE-plaintext: заголовок «Переслано от …» не
 * должен утекать в БД открытым текстом и должен переживать офлайн-кэш.
 * Поэтому plaintext целевого чата — конверт:
 *
 *   [[echo-forward-v1]]{"kind":"channel","name":"…"}\n<текст поста>
 *
 * Старые пересылки (без маркера) распознаются отдельно по прежнему
 * формату с хвостовой ссылкой на канал; обычный текст не трогаем. Все
 * точки расшифровки обязаны прогонять контент через
 * `splitForwardedContent`, иначе в пузыре/превью будет виден JSON.
 */

export type ForwardSourceKind = "channel" | "user";

export interface ForwardMeta {
  kind: ForwardSourceKind;
  /** id источника (канала или пользователя), если известен. */
  id?: string | null;
  /** Отображаемое имя канала/человека. */
  name: string;
  /** @username источника — по нему открывается профиль. */
  username?: string | null;
  /** Для канала: seq_id поста-источника. */
  post_seq?: number | null;
}

const FORWARD_MARKER = "[[echo-forward-v1]]";

/**
 * Старый формат пересылки (до появления конверта):
 *
 *   📢 Название (@username)
 *
 *   текст поста
 *
 *   📎 Вложений: N
 *
 *   https://<домен>/@username
 *
 * Распознаём его консервативно — только при наличии хвостовой ссылки на
 * профиль канала, иначе обычный текст с «📢» останется нетронутым.
 */
function parseLegacyChannelForward(raw: string): {
  content: string;
  forward: ForwardMeta;
} | null {
  if (!raw.startsWith("📢 ")) return null;
  const firstBreak = raw.indexOf("\n");
  if (firstBreak === -1) return null;

  const header = raw.slice(0, firstBreak).trim();
  let body = raw.slice(firstBreak + 1);
  if (body.startsWith("\n")) body = body.slice(1);

  const trailing = body.match(/\n+https?:\/\/\S+\/@([A-Za-z0-9_]{1,64})\s*$/);
  if (!trailing) return null;

  const username = trailing[1];
  body = body.slice(0, trailing.index).replace(/\n+📎 Вложений:\s*\d+\s*$/, "").trimEnd();

  // «Название канала (@username)» → name без хвостового @username.
  const name = header.replace(/\s*\(@[A-Za-z0-9_]{1,64}\)\s*$/, "").replace(/^📢\s*/, "").trim();
  if (!name) return null;

  return {
    content: body,
    forward: {
      kind: "channel",
      id: null,
      name,
      username,
      post_seq: null,
    },
  };
}

/** Собрать E2EE-plaintext пересылки: метаданные + тело поста. */
export function encodeForwardedContent(meta: ForwardMeta, text: string): string {
  const payload: ForwardMeta = {
    kind: meta.kind,
    id: meta.id ?? null,
    name: meta.name,
    username: meta.username ?? null,
    post_seq: meta.post_seq ?? null,
  };
  return `${FORWARD_MARKER}${JSON.stringify(payload)}\n${text ?? ""}`;
}

/**
 * Проверить и нормализовать метаданные пересылки из произвольного JSON.
 * Нужно и конверту текста, и мете медиа (файл/голосовое), где подпись
 * источника лежит рядом с `path`/`nonce`.
 */
export function normalizeForwardMeta(raw: unknown): ForwardMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const meta = raw as Partial<ForwardMeta> | null;
  if (
    !meta ||
    typeof meta.name !== "string" ||
    (meta.kind !== "channel" && meta.kind !== "user")
  ) {
    return null;
  }
  return {
    kind: meta.kind,
    id: typeof meta.id === "string" ? meta.id : null,
    name: meta.name,
    username: typeof meta.username === "string" ? meta.username : null,
    post_seq: typeof meta.post_seq === "number" ? meta.post_seq : null,
  };
}

/**
 * Разобрать plaintext на тело и метаданные пересылки.
 * Если это не конверт и не старый формат — возвращает исходную строку.
 */
export function splitForwardedContent(raw: unknown): {
  content: string;
  forward?: ForwardMeta;
} {
  if (typeof raw !== "string") return { content: "" };
  if (!raw.startsWith(FORWARD_MARKER)) {
    // Совместимость: пересылки, созданные до конверта, тоже показываем
    // аккуратной подписью, а не «📢 … @ссылка» сырым текстом.
    return parseLegacyChannelForward(raw) ?? { content: raw };
  }

  const rest = raw.slice(FORWARD_MARKER.length);
  const newline = rest.indexOf("\n");
  const jsonText = newline === -1 ? rest : rest.slice(0, newline);
  const body = newline === -1 ? "" : rest.slice(newline + 1);

  try {
    const parsed = JSON.parse(jsonText);
    const forward = normalizeForwardMeta(parsed);
    if (forward) {
      return { content: body, forward };
    }
  } catch {
    /* Не конверт пересылки — отдаём исходный текст как есть. */
  }

  return { content: raw };
}

/** Человеческое превью для списка чатов/ответа, когда тело пустое. */
export function forwardPreviewLabel(forward?: ForwardMeta | null): string {
  if (!forward) return "";
  return forward.kind === "channel"
    ? `Переслано из «${forward.name}»`
    : `Переслано от «${forward.name}»`;
}
