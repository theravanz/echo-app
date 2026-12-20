"use client";

/**
 * Универсальный экран ввода текста канала: название / описание.
 * Сохранение — кнопкой в шапке (или Enter для однострочного поля).
 *
 * Если пользователь уходит назад с несохранёнными изменениями, спрашиваем
 * подтверждение (системный back и кнопка в шапке ведут себя одинаково).
 */
import { useEffect, useRef, useState } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { registerNavLayer } from "@/lib/back-nav";
import { ScreenShell } from "../screen-shell";

interface TextEditorScreenProps {
  title: string;
  value: string;
  placeholder?: string;
  multiline?: boolean;
  maxLength?: number;
  submitLabel?: string;
  /** описание можно сохранить пустым, название — нет */
  allowEmpty?: boolean;
  onBack: () => void;
  onSubmit: (value: string) => void | Promise<void>;
}

export function TextEditorScreen({
  title,
  value,
  placeholder,
  multiline,
  maxLength,
  submitLabel = "Сохранить",
  allowEmpty = false,
  onBack,
  onSubmit,
}: TextEditorScreenProps) {
  const [val, setVal] = useState(value);
  const [saving, setSaving] = useState(false);
  const [confirmExit, setConfirmExit] = useState(false);
  const canSave = (allowEmpty || val.trim().length > 0) && !saving;
  const dirty = val !== value;

  const submit = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      await onSubmit(multiline ? val.trim() : val.trim().slice(0, maxLength ?? 64));
    } catch {
      // Ошибку уже показал вызывающий (toast); остаёмся на экране.
    } finally {
      setSaving(false);
    }
  };

  const requestBack = () => {
    if (saving) return;
    if (dirty) {
      setConfirmExit(true);
      return;
    }
    onBack();
  };

  // Системный back должен идти через ту же проверку, что и кнопка в шапке,
  // иначе он снимал бы экран напрямую (стек профиля канала) без диалога.
  const requestBackRef = useRef(requestBack);
  requestBackRef.current = requestBack;

  useEffect(() => {
    return registerNavLayer({
      id: "channel-text-editor",
      priority: 86,
      isOpen: () => true,
      close: () => requestBackRef.current(),
    });
  }, []);

  // Пока диалог подтверждения открыт, системный back закрывает именно его,
  // а не экран редактирования под ним.
  useEffect(() => {
    if (!confirmExit) return;
    return registerNavLayer({
      id: "channel-text-editor-confirm",
      priority: 106,
      isOpen: () => true,
      close: () => setConfirmExit(false),
    });
  }, [confirmExit]);

  const saveAndLeave = async () => {
    setConfirmExit(false);
    await submit();
  };

  return (
    <>
      <ScreenShell
        title={title}
        onBack={requestBack}
        right={
          <button
            type="button"
            onClick={() => void submit()}
            disabled={!canSave}
            className={cn(
              "text-[14px] font-semibold transition",
              canSave ? "text-primary hover:opacity-80" : "text-muted-foreground/50",
            )}
          >
            {saving ? "…" : submitLabel}
          </button>
        }
      >
        <div className="px-5 pb-4 pt-3">
          {multiline ? (
            <textarea
              autoFocus
              value={val}
              maxLength={maxLength}
              rows={5}
              placeholder={placeholder}
              onChange={(e) => setVal(e.target.value)}
              className="w-full resize-none rounded-2xl bg-muted p-4 text-[15px] leading-relaxed outline-none placeholder:text-muted-foreground/60"
            />
          ) : (
            <input
              autoFocus
              value={val}
              maxLength={maxLength}
              placeholder={placeholder}
              onChange={(e) => setVal(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void submit();
              }}
              className="w-full rounded-2xl bg-muted px-4 py-3.5 text-[15px] font-semibold outline-none placeholder:font-normal placeholder:text-muted-foreground/60"
            />
          )}
          {maxLength != null && (
            <p className="mt-2 text-right text-[11px] text-muted-foreground">
              {val.length}/{maxLength}
            </p>
          )}
        </div>
      </ScreenShell>

      <AnimatePresence>
        {confirmExit && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-0 z-[70] grid place-items-center bg-black/60 p-6 backdrop-blur-sm"
            onClick={() => setConfirmExit(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.94, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96 }}
              transition={{ type: "spring", stiffness: 380, damping: 30 }}
              className="w-full max-w-sm rounded-3xl border border-white/10 bg-background/95 p-5 backdrop-blur-3xl"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 className="text-[16px] font-bold">Есть несохранённые изменения</h3>
              <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
                Сохранить новое значение или выйти без изменений?
              </p>
              <div className="mt-5 flex flex-col gap-2">
                <button
                  type="button"
                  disabled={!canSave}
                  onClick={() => void saveAndLeave()}
                  className="rounded-2xl bg-primary py-3 text-[14px] font-bold text-primary-foreground transition hover:opacity-90 disabled:opacity-40"
                >
                  Сохранить
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setConfirmExit(false);
                    onBack();
                  }}
                  className="rounded-2xl bg-white/5 py-3 text-[14px] font-semibold text-red-400 transition hover:bg-white/10"
                >
                  Выйти без сохранения
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmExit(false)}
                  className="rounded-2xl py-2.5 text-[13px] font-medium text-muted-foreground transition hover:text-foreground"
                >
                  Продолжить редактирование
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}
