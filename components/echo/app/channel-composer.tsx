"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { TbPaperclip as Paperclip, TbSend as Send, TbX as X, TbLoader2 as Loader } from "react-icons/tb";
import { cn } from "@/lib/utils";
import { supabase } from "@/lib/supabase";
import {
  CHANNEL_MEDIA_BUCKET,
  type ChannelMedia,
  type ChannelPost,
} from "@/lib/channel-api";

const MAX_CHARS = 4096;
const MAX_FILES = 10;

function extensionFor(file: File): string {
  const fromName = file.name.split(".").pop();
  if (fromName && fromName.length <= 8) return fromName.toLowerCase();
  const fromMime = file.type.split("/").pop();
  return (fromMime || "bin").toLowerCase();
}

function randomId(): string {
  return Math.random().toString(36).slice(2, 10);
}

export interface ChannelComposerProps {
  channelId: string;
  publish: (input: { content: string; media?: ChannelMedia[] | null }) => Promise<ChannelPost | null>;
  onPublished?: (post: ChannelPost) => void;
  disabled?: boolean;
  isMobile?: boolean;
}

/**
 * Композер канала. Медиа загружается в ПУБЛИЧНЫЙ bucket `channel-media`
 * без клиентского шифрования (nonce отсутствует).
 */
export function ChannelComposer({ channelId, publish, onPublished, disabled, isMobile }: ChannelComposerProps) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const canSend = !sending && !disabled && (text.trim().length > 0 || files.length > 0);

  const addFiles = (incoming: FileList | null) => {
    if (!incoming) return;
    const next = [...files];
    for (const file of Array.from(incoming)) {
      if (next.length >= MAX_FILES) break;
      const mime = file.type || "application/octet-stream";
      if (!mime.startsWith("image/") && !mime.startsWith("video/") && !mime.startsWith("audio/")) {
        toast.error(`Неподдерживаемый тип файла: ${file.name}`);
        continue;
      }
      next.push(file);
    }
    setFiles(next);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const uploadMedia = async (): Promise<ChannelMedia[]> => {
    const uploaded: ChannelMedia[] = [];
    for (const file of files) {
      const path = `${channelId}/${Date.now()}-${randomId()}.${extensionFor(file)}`;
      const mime = file.type || "application/octet-stream";
      const { error } = await supabase.storage.from(CHANNEL_MEDIA_BUCKET).upload(path, file, {
        cacheControl: "31536000",
        contentType: mime,
        upsert: false,
      });
      if (error) throw error;
      uploaded.push({ bucket: CHANNEL_MEDIA_BUCKET, path, mime });
    }
    return uploaded;
  };

  const handleSend = async () => {
    if (!canSend) return;
    setSending(true);
    try {
      const media = files.length > 0 ? await uploadMedia() : null;
      const post = await publish({ content: text.trim(), media });
      if (post) {
        setText("");
        setFiles([]);
        onPublished?.(post);
      }
    } catch (error: any) {
      console.error("[CHANNEL] publish failed:", error);
      toast.error(error?.message || "Не удалось опубликовать пост");
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="shrink-0 border-t border-white/5 bg-background/80 p-3 backdrop-blur-xl"
      style={
        isMobile
          ? { paddingBottom: "calc(env(safe-area-inset-bottom, 0px) + 0.75rem)" }
          : undefined
      }
    >
      {files.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {files.map((file, index) => {
            const url = URL.createObjectURL(file);
            return (
              <div key={`${file.name}-${index}`} className="relative h-16 w-16 overflow-hidden rounded-xl border border-white/10 bg-white/5">
                {file.type.startsWith("image/") ? (
                  <img src={url} alt="" className="h-full w-full object-cover" />
                ) : (
                  <span className="flex h-full w-full items-center justify-center px-1 text-center text-[9px] text-muted-foreground">
                    {file.type.split("/")[0]}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setFiles((prev) => prev.filter((_, i) => i !== index))}
                  className="absolute right-0.5 top-0.5 rounded-full bg-black/70 p-0.5 text-white"
                  aria-label="Убрать файл"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      <div className="flex items-end gap-2">
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled || sending}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl text-muted-foreground transition-colors hover:bg-white/5 hover:text-foreground disabled:opacity-40"
          aria-label="Прикрепить медиа"
        >
          <Paperclip className="h-5 w-5" />
        </button>
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/*,video/*,audio/*"
          className="hidden"
          onChange={(event) => addFiles(event.target.files)}
        />

        <textarea
          value={text}
          onChange={(event) => setText(event.target.value.slice(0, MAX_CHARS))}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void handleSend();
            }
          }}
          rows={1}
          placeholder="Написать пост в канал…"
          className="max-h-40 min-h-10 flex-1 resize-y rounded-xl border border-white/10 bg-white/5 px-3 py-2 text-base text-foreground outline-none placeholder:text-muted-foreground/60 focus:border-primary/40 md:text-sm"
        />

        <button
          type="button"
          onClick={() => void handleSend()}
          disabled={!canSend}
          className={cn(
            "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-all",
            canSend
              ? "bg-primary text-primary-foreground hover:opacity-90"
              : "bg-white/5 text-muted-foreground opacity-50",
          )}
          aria-label="Опубликовать"
        >
          {sending ? <Loader className="h-5 w-5 animate-spin" /> : <Send className="h-5 w-5" />}
        </button>
      </div>

      <div className="mt-1 flex items-center justify-between px-1 text-[10px] text-muted-foreground/60">
        <span>Медиа публичное · без E2EE</span>
        <span>{text.length}/{MAX_CHARS}</span>
      </div>
    </div>
  );
}
