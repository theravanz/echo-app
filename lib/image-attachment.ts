import { parseFileMeta, type FileMeta } from "./files";

export interface ImageAttachment {
  meta: FileMeta;
  /** Точные размеры из меты (undefined у старых сообщений). */
  width?: number;
  height?: number;
  /** Подпись (meta.caption ?? ""). */
  caption: string;
  /** Вторая сторона DH: свои → meta.to, входящие → sender_id. */
  keyUserId: string;
  bucket: "files";
}

function metaFromContent(content: unknown): FileMeta | null {
  if (typeof content === "string") return parseFileMeta(content);
  if (content && typeof content === "object") {
    try {
      return parseFileMeta(JSON.stringify(content));
    } catch {
      return null;
    }
  }
  return null;
}

/** Разобрать `type:"image"` (legacy/будущие клиенты) или JSON FileMeta. */
export function parseImageAttachment(content: unknown): ImageAttachment | null {
  const meta = metaFromContent(content);
  if (!meta) return null;
  return {
    meta,
    width: meta.width,
    height: meta.height,
    caption: meta.caption ?? "",
    keyUserId: meta.to ?? "",
    bucket: "files",
  };
}

/**
 * Распознать фото-вложение в сообщении:
 *  A) msg.type === "image" — legacy/будущие клиенты (ветка не меняется);
 *  B) msg.type === "file" — только при явном mediaKind === "image",
 *     MIME image/* и отсутствии asDocument;
 *  C) иначе null (старые file + image/* без mediaKind → FileBubble).
 */
export function getImageAttachment(
  msg: any,
  isMe: boolean,
  otherPartyId?: string,
): ImageAttachment | null {
  if (!msg) return null;
  let meta: FileMeta | null = null;

  if (msg.type === "image") {
    meta = metaFromContent(msg.content);
    if (!meta) return null;
    if (meta.mediaKind && meta.mediaKind !== "image") return null;
  } else if (msg.type === "file") {
    meta = metaFromContent(msg.content) ?? (msg.file as FileMeta | null | undefined) ?? null;
    if (!meta) return null;
    if (meta.asDocument) return null;
    if (meta.mediaKind !== "image") return null;
    const mime = String(meta.mime || "").toLowerCase();
    if (!mime.startsWith("image/")) return null;
  } else {
    return null;
  }

  const keyUserId = isMe
    ? (meta.to || otherPartyId || msg.sender_id || "")
    : (msg.sender_id || "");

  return {
    meta,
    width: meta.width,
    height: meta.height,
    caption: meta.caption ?? "",
    keyUserId,
    bucket: "files",
  };
}
