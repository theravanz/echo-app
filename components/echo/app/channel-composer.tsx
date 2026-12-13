"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { TbPaperclip as Paperclip, TbSend as Send, TbX as X, TbLoader2 as Loader } from "react-icons/tb";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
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
 *
 * Визуально повторяет ChatInput: та же нижняя панель, «пилюля» ввода,
 * вложение и круглая кнопка отправки — канал не должен выглядеть как
 * отдельный, «переизобретённый» мессенджер.
 */
export function ChannelComposer({ channelId, publish, onPublished, disabled, isMobile }: ChannelComposerProps) {
  const [text, setText] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [previews, setPreviews] = useState<string[]>([]);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const canSend = !sending && !disabled && (text.trim().length > 0 || files.length > 0);

  useEffect(() => {
    const next = files.map((file) => URL.createObjectURL(file));
    setPreviews(next);
    return () => {
      next.forEach((url) => URL.revokeObjectURL(url));
    };
  }, [files]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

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
    <footer
      className={cn(
        "flex flex-col shrink-0 px-2 pb-2 md:px-6 lg:px-10 md:pb-4 relative z-30",
        isMobile && "safe-bottom",
      )}
    >
      {files.length > 0 && (
        <div className="mb-2.5 flex flex-wrap gap-2">
          {files.map((file, index) => (
            <div
              key={`${file.name}-${index}`}
              className="relative h-16 w-16 overflow-hidden rounded-xl border border-white/10 bg-white/5"
            >
              {file.type.startsWith("image/") && previews[index] ? (
                <img src={previews[index]} alt="" className="h-full w-full object-cover" />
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
          ))}
        </div>
      )}

      <div
        className={cn(
          "flex items-end gap-1.5 md:gap-2 rounded-[22px] md:rounded-[26px] border backdrop-blur-xl transition-all duration-300",
          "bg-zinc-900/60 border-white/[0.08] focus-within:border-primary/40 focus-within:bg-zinc-900/80 focus-within:shadow-lg focus-within:shadow-primary/[0.03]",
          "px-1.5 py-1.5 md:px-2.5 md:py-2",
        )}
      >
        <div className="flex items-center shrink-0 gap-0.5 mb-0.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,video/*,audio/*"
            className="hidden"
            onChange={(event) => addFiles(event.target.files)}
          />
          <Button
            variant="ghost"
            size="icon"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || sending}
            title="Прикрепить медиа"
            className="w-9 h-9 md:w-10 md:h-10 rounded-xl text-zinc-500 hover:text-primary hover:bg-primary/10 transition-colors"
          >
            <Paperclip className="w-[18px] h-[18px]" />
          </Button>
        </div>

        <div className="flex-1 min-w-0 relative">
          <textarea
            ref={textareaRef}
            rows={1}
            value={text}
            onChange={(event) => setText(event.target.value.slice(0, MAX_CHARS))}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !isMobile) {
                event.preventDefault();
                void handleSend();
              }
            }}
            placeholder="Написать сообщение…"
            className="w-full bg-transparent border-none py-2 px-2 text-[15px] font-medium resize-none outline-none focus:ring-0 placeholder:text-zinc-600 leading-relaxed scrollbar-hide text-foreground max-h-[160px]"
          />
        </div>

        <button
          type="button"
          onClick={() => void handleSend()}
          disabled={!canSend}
          title="Опубликовать"
          className={cn(
            "w-9 h-9 md:w-10 md:h-10 rounded-full flex items-center justify-center shrink-0 mb-0.5 transition-all duration-300",
            canSend
              ? "bg-primary text-primary-foreground shadow-lg shadow-primary/20 hover:scale-105 active:scale-95"
              : "bg-white/5 text-zinc-600",
          )}
          aria-label="Опубликовать"
        >
          {sending ? <Loader className="w-[18px] h-[18px] animate-spin" /> : <Send className="w-[18px] h-[18px]" />}
        </button>
      </div>
    </footer>
  );
}
