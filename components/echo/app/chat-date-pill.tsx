"use client";

import { memo } from "react";
import { cn } from "@/lib/utils";

/**
 * Капсула даты: компактная, с полупрозрачным тёмным фоном и лёгким
 * размытием, чтобы не спорить с обоями чата.
 */
export const ChatDatePill = memo(function ChatDatePill({
  label,
  className,
}: {
  label: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center justify-center rounded-full border border-white/10",
        "bg-zinc-950/55 px-3 py-1 text-xs font-medium text-zinc-100/90",
        "whitespace-nowrap shadow-sm shadow-black/20 backdrop-blur-md",
        "select-none",
        className,
      )}
    >
      {label}
    </span>
  );
});
