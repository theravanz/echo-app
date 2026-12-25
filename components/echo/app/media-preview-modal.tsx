"use client";

import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  TbArrowLeft,
  TbArrowBackUp,
  TbBrush,
  TbCheck,
  TbCrop,
  TbDots,
  TbMoodSmile,
  TbPhoto,
  TbRotateClockwise,
  TbSend,
  TbTrash,
  TbX,
} from "react-icons/tb";
import { cn } from "@/lib/utils";
import { registerNavLayer } from "@/lib/back-nav";
import {
  MOTION_EXIT_FAST_MS,
  MOTION_EXIT_MS,
  MOTION_MODAL_EXIT_MS,
  MOTION_REDUCED_MS,
  usePrefersReducedMotion,
  usePresence,
} from "@/lib/motion";
import {
  getQueueNumber,
  getSendQueue,
  revokeDraftPreview,
  type DraftMedia,
} from "@/lib/media-drafts";
import {
  clampCaptionSelection,
  insertCaptionText,
  type CaptionSelection,
} from "@/lib/media-caption";
import {
  computeAnchoredPopover,
  type AnchoredPopoverLayout,
} from "@/lib/anchored-popover";
import {
  appendEditOp,
  canAddTextOp,
  countTextOps,
  createEmptyEditState,
  createTextEditOp,
  makeEditOpId,
  normalizeTextBackground,
  removeEditOp,
  TEXT_DEFAULT_FONT_SIZE_NORM,
  TEXT_DEFAULT_TEXT,
  TEXT_MAX_OPS,
  updateTextOp,
  type EditedMediaItem,
  type EditState,
  type ImageQuality,
  type TextBackground,
  type TextEditOp,
  type TextOpPatch,
} from "@/lib/image-edit";
import { measureVideoFile, renderEditedImage } from "@/lib/image-edit-canvas";
import {
  DEFAULT_EDITOR_COLORS,
  DEFAULT_EDITOR_OPACITIES,
  DEFAULT_RECENT_COLORS,
  applySlotColor,
  applySlotOpacity,
  isPresetColor,
  loadEditorColors,
  normalizeHexColor,
  normalizeOpacity,
  pushRecentColor,
  saveEditorColors,
  type EditorColorSlot,
  type EditorColors,
  type EditorOpacities,
} from "@/lib/image-edit-colors";
import { EditorStage, type EditorStageTool } from "./media-editor/editor-stage";
import { ColorPalette } from "./media-editor/color-palette";
import { MediaPicker } from "./media-picker";

export interface MediaPreviewModalProps {
  open: boolean;
  drafts: DraftMedia[];
  initialIndex?: number;
  chatName?: string;
  isMobile?: boolean;
  onClose: (reason?: string) => void;
  onSend: (results: EditedMediaItem[], caption: string) => void | Promise<void>;
  /** Добавление дополнительных фото прямо в открытую модалку (paste/drop). */
  onAddFiles?: (files: File[]) => void | Promise<void>;
  /** Tauri drag&drop держит курсор над модалкой (состояние из useFileDragDrop). */
  externalDragOver?: boolean;
  /** Удаление черновика из общего стора (чтобы лимит 10 не учитывал удалённые). */
  onRemoveDraft?: (draftId: string) => void;
}

const MAX_CAPTION = 1024;
const EMOJI_PICKER_SIZE = { width: 340, height: 420 } as const;
const CAPTION_EMOJI_TABS = ["emoji"] as const;

function emptyEdit(): EditState {
  return createEmptyEditState();
}

function hasAnyEdit(state: EditState | undefined): boolean {
  if (!state) return false;
  return state.rotation !== 0 || Boolean(state.crop) || state.ops.length > 0;
}

export function MediaPreviewModal({
  open,
  drafts,
  initialIndex = 0,
  chatName,
  isMobile = false,
  onClose,
  onSend,
  onAddFiles,
  externalDragOver = false,
  onRemoveDraft,
}: MediaPreviewModalProps) {
  const reduceMotion = usePrefersReducedMotion();
  const [localDrafts, setLocalDrafts] = useState<DraftMedia[]>([]);
  const [excludedIds, setExcludedIds] = useState<Set<string>>(() => new Set());
  const [activeIndex, setActiveIndex] = useState(0);
  const [htmlDragActive, setHtmlDragActive] = useState(false);
  const [states, setStates] = useState<Record<string, EditState>>({});
  const [compression, setCompression] = useState(true);
  const [quality, setQuality] = useState<ImageQuality>("hd");
  const [caption, setCaption] = useState("");
  const [activeTool, setActiveTool] = useState<EditorStageTool>("none");
  const [textBackground, setTextBackground] = useState<TextBackground>("soft");
  const [selectedTextId, setSelectedTextId] = useState<string | null>(null);
  const [editingTextId, setEditingTextId] = useState<string | null>(null);
  const [brushMode, setBrushMode] = useState<"draw" | "blur">("draw");
  const [colors, setColors] = useState<EditorColors>({ ...DEFAULT_EDITOR_COLORS });
  const [opacities, setOpacities] = useState<EditorOpacities>({ ...DEFAULT_EDITOR_OPACITIES });
  const [recentColors, setRecentColors] = useState<string[]>([...DEFAULT_RECENT_COLORS]);
  const [lastCustomColor, setLastCustomColor] = useState<string | undefined>(undefined);
  const [pickerOpen, setPickerOpen] = useState(false);
  const colorsHydratedRef = useRef(false);
  const [brushSize, setBrushSize] = useState(12);
  const [menuOpen, setMenuOpen] = useState(false);
  const [emojiOpen, setEmojiOpen] = useState(false);
  const [emojiLayout, setEmojiLayout] = useState<AnchoredPopoverLayout | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState("");
  const [error, setError] = useState<string | null>(null);

  const captionRef = useRef<HTMLTextAreaElement>(null);
  const captionValueRef = useRef("");
  const captionSelectionRef = useRef<CaptionSelection>({ start: 0, end: 0 });
  const emojiButtonRef = useRef<HTMLButtonElement>(null);
  const emojiPopoverRef = useRef<HTMLDivElement>(null);
  const touchStartRef = useRef<{ x: number; y: number; t: number } | null>(null);
  const emptyTextRemovedAtRef = useRef(0);
  const exportingRef = useRef(false);
  const seenDraftIdsRef = useRef<Set<string>>(new Set());
  exportingRef.current = exporting;

  // ── Presence (чистый CSS): модалка, панель инструментов, emoji-пикер, «…» ──
  // Exit-кадр строится по локальному снапшоту localDrafts: родитель может сразу
  // очистить стор и отозвать objectURL, но уже декодированные canvas/img живут
  // до конца exit-фазы (пока modalMounted не снимет модалку с DOM).
  const modalActive = open && localDrafts.length > 0;
  const { mounted: modalMounted, state: modalState } = usePresence(
    modalActive,
    reduceMotion ? MOTION_REDUCED_MS : MOTION_MODAL_EXIT_MS,
  );

  const toolActive = activeTool !== "none";
  const { mounted: toolMounted, state: toolState } = usePresence(
    toolActive,
    reduceMotion ? MOTION_REDUCED_MS : MOTION_EXIT_FAST_MS,
  );
  const lastToolRef = useRef<EditorStageTool>("crop");
  if (toolActive) lastToolRef.current = activeTool;
  // Во время exit панель показывает последний инструмент, а не пустое состояние.
  const shownTool = toolActive ? activeTool : lastToolRef.current;
  const toolPanelRef = useRef<HTMLDivElement>(null);
  const toolTriggerRefs = useRef<
    Partial<Record<"crop" | "draw" | "text", HTMLButtonElement | null>>
  >({});

  const { mounted: emojiMounted, state: emojiState } = usePresence(
    open && emojiOpen && emojiLayout !== null,
    reduceMotion ? MOTION_REDUCED_MS : MOTION_EXIT_MS,
  );
  const { mounted: menuMounted, state: menuState } = usePresence(
    open && menuOpen,
    reduceMotion ? MOTION_REDUCED_MS : MOTION_EXIT_MS,
  );

  // Цвета переживают перезапуск: читаем валидированный localStorage один раз
  // после монтирования (на сервере localStorage нет).
  useEffect(() => {
    const loaded = loadEditorColors();
    setColors(loaded.colors);
    setOpacities(loaded.opacities);
    setRecentColors(loaded.recentColors);
    setLastCustomColor(loaded.lastCustomColor);
    colorsHydratedRef.current = true;
  }, []);

  useEffect(() => {
    if (!colorsHydratedRef.current) return;
    saveEditorColors(colors, lastCustomColor, opacities, recentColors);
  }, [colors, lastCustomColor, opacities, recentColors]);

  const setEditorColor = useCallback((slot: EditorColorSlot, next: string) => {
    const valid = normalizeHexColor(next);
    if (!valid) return;
    setColors((prev) => applySlotColor(prev, slot, valid) ?? prev);
    if (!isPresetColor(valid)) setLastCustomColor(valid);
  }, []);

  const setEditorOpacity = useCallback((slot: EditorColorSlot, next: number) => {
    setOpacities((prev) => applySlotOpacity(prev, slot, next) ?? prev);
  }, []);

  const addRecentColor = useCallback((color: string) => {
    setRecentColors((prev) => {
      const next = pushRecentColor(prev, color);
      if (next.length === prev.length && next.every((c, i) => c === prev[i])) return prev;
      return next;
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const start = Math.max(0, Math.min(initialIndex, Math.max(0, drafts.length - 1)));
    seenDraftIdsRef.current = new Set(drafts.map((d) => d.draftId));
    setLocalDrafts(drafts);
    setExcludedIds(new Set());
    setActiveIndex(start);
    setHtmlDragActive(false);
    const initialStates: Record<string, EditState> = {};
    for (const d of drafts) initialStates[d.draftId] = emptyEdit();
    setStates(initialStates);
    setCompression(true);
    setQuality("hd");
    setCaption("");
    captionValueRef.current = "";
    captionSelectionRef.current = { start: 0, end: 0 };
    setActiveTool("none");
    setTextBackground("soft");
    setSelectedTextId(null);
    setEditingTextId(null);
    setBrushMode("draw");
    setPickerOpen(false);
    setMenuOpen(false);
    setEmojiOpen(false);
    setEmojiLayout(null);
    setExporting(false);
    setExportProgress("");
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Открытая модалка принимает дополнительные фото (Cmd+V / drag&drop):
  // родитель дописывает черновики в drafts — подмешиваем только новые.
  useEffect(() => {
    if (!open) return;
    const fresh = drafts.filter((d) => !seenDraftIdsRef.current.has(d.draftId));
    if (!fresh.length) return;
    for (const d of fresh) seenDraftIdsRef.current.add(d.draftId);
    setLocalDrafts((prev) => [...prev, ...fresh]);
    setStates((prev) => {
      const next = { ...prev };
      for (const d of fresh) next[d.draftId] = emptyEdit();
      return next;
    });
    setActiveIndex(localDrafts.length);
    setActiveTool("none");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafts, open, localDrafts.length]);

  const total = localDrafts.length;
  const safeIndex = Math.min(activeIndex, Math.max(0, total - 1));
  const current = localDrafts[safeIndex] ?? null;
  const currentId = current?.draftId ?? "";
  const queue = useMemo(
    () => getSendQueue(localDrafts, excludedIds),
    [localDrafts, excludedIds],
  );
  // Если пользователь исключил все кадры, «Отправить» отправляет текущий открытый кадр.
  const sendQueue = queue.length > 0 ? queue : current ? [current] : [];
  const currentExcluded = Boolean(currentId && excludedIds.has(currentId));
  const currentQueueNumber = currentId
    ? getQueueNumber(localDrafts, excludedIds, currentId)
    : 0;
  // Последний валидный номер очереди: при исключении кадра номер плавно
  // исчезает в кружке (opacity/scale), а не подменяется нулём.
  const lastQueueNumberRef = useRef(currentQueueNumber);
  useEffect(() => {
    if (currentQueueNumber > 0) lastQueueNumberRef.current = currentQueueNumber;
  }, [currentQueueNumber]);
  const displayQueueNumber =
    currentQueueNumber > 0 ? currentQueueNumber : lastQueueNumberRef.current;
  const edit = states[currentId] ?? emptyEdit();
  const isVideo = current?.kind === "video";
  const dirty = caption.length > 0 || Object.values(states).some((s) => hasAnyEdit(s));

  const toggleExcluded = useCallback((draftId: string) => {
    if (!draftId) return;
    setExcludedIds((prev) => {
      const next = new Set(prev);
      if (next.has(draftId)) next.delete(draftId);
      else next.add(draftId);
      return next;
    });
  }, []);

  const dropExcludedId = useCallback((draftId: string) => {
    setExcludedIds((prev) => {
      if (!prev.has(draftId)) return prev;
      const next = new Set(prev);
      next.delete(draftId);
      return next;
    });
  }, []);

  const updateEdit = useCallback(
    (updater: (prev: EditState) => EditState) => {
      if (!currentId) return;
      setStates((prev) => ({
        ...prev,
        [currentId]: updater(prev[currentId] ?? emptyEdit()),
      }));
    },
    [currentId],
  );

  const selectedTextOp: TextEditOp | null = useMemo(() => {
    if (!selectedTextId) return null;
    const found = edit.ops.find((op) => op.id === selectedTextId && op.kind === "text");
    return found && found.kind === "text" ? found : null;
  }, [edit.ops, selectedTextId]);

  const effectiveTextColor = selectedTextOp?.color ?? colors.text;
  const effectiveTextOpacity = selectedTextOp?.opacity ?? opacities.text;
  const effectiveTextBackground: TextBackground = selectedTextOp
    ? normalizeTextBackground(selectedTextOp.background)
    : textBackground;
  const textOpCount = countTextOps(edit.ops);

  const finishTextEditing = useCallback(
    (idToFinish?: string): boolean => {
      const id = idToFinish ?? editingTextId;
      if (!id) return false;
      const state = states[currentId];
      const op = state?.ops.find((o) => o.id === id);
      const isEmpty = op?.kind === "text" && op.text.trim().length === 0;
      if (isEmpty) {
        emptyTextRemovedAtRef.current = Date.now();
        setStates((prev) => {
          const cur = prev[currentId];
          if (!cur) return prev;
          const ops = removeEditOp(cur.ops, id);
          if (ops === cur.ops) return prev;
          return { ...prev, [currentId]: { ...cur, ops } };
        });
        setSelectedTextId((prev) => (prev === id ? null : prev));
      }
      setEditingTextId((prev) => (prev === id ? null : prev));
      return isEmpty;
    },
    [currentId, editingTextId, states],
  );

  const updateText = useCallback(
    (id: string, patch: TextOpPatch) => {
      setStates((prev) => {
        const cur = prev[currentId] ?? emptyEdit();
        const ops = updateTextOp(cur.ops, id, patch);
        if (ops === cur.ops) return prev;
        return { ...prev, [currentId]: { ...cur, ops } };
      });
    },
    [currentId],
  );

  const addTextBlock = useCallback(
    (x = 0.5, y = 0.5) => {
      if (!currentId || isVideo) return;
      const state = states[currentId] ?? emptyEdit();
      if (!canAddTextOp(state.ops)) return;
      const id = makeEditOpId();
      const op = createTextEditOp({
        id,
        x,
        y,
        text: TEXT_DEFAULT_TEXT,
        color: colors.text,
        opacity: opacities.text,
        fontSizeNorm: TEXT_DEFAULT_FONT_SIZE_NORM,
        background: textBackground,
      });
      setStates((prev) => {
        const cur = prev[currentId] ?? emptyEdit();
        if (!canAddTextOp(cur.ops)) return prev;
        return { ...prev, [currentId]: { ...cur, ops: appendEditOp(cur.ops, op) } };
      });
      setSelectedTextId(id);
      setEditingTextId(id);
    },
    [currentId, isVideo, states, colors.text, opacities.text, textBackground],
  );

  const deleteTextBlock = useCallback(
    (id: string) => {
      setStates((prev) => {
        const cur = prev[currentId];
        if (!cur) return prev;
        const ops = removeEditOp(cur.ops, id);
        if (ops === cur.ops) return prev;
        return { ...prev, [currentId]: { ...cur, ops } };
      });
      setSelectedTextId((prev) => (prev === id ? null : prev));
      setEditingTextId((prev) => (prev === id ? null : prev));
    },
    [currentId],
  );

  const setTextColor = useCallback(
    (next: string) => {
      const valid = normalizeHexColor(next);
      if (!valid) return;
      setEditorColor("text", valid);
      if (selectedTextId) updateText(selectedTextId, { color: valid });
    },
    [selectedTextId, setEditorColor, updateText],
  );

  const setTextOpacity = useCallback(
    (next: number) => {
      setEditorOpacity("text", next);
      if (selectedTextId) {
        updateText(selectedTextId, { opacity: normalizeOpacity(next) });
      }
    },
    [selectedTextId, setEditorOpacity, updateText],
  );

  const changeTextBackground = useCallback(
    (next: TextBackground) => {
      setTextBackground(next);
      if (selectedTextId) updateText(selectedTextId, { background: next });
    },
    [selectedTextId, updateText],
  );

  const deactivateTool = useCallback(() => {
    finishTextEditing();
    setActiveTool("none");
    setSelectedTextId(null);
  }, [finishTextEditing]);

  // Выделение и режим редактирования эфемерны: если операцию убрали
  // (Undo/сброс/смена кадра), указатели на неё очищаются.
  useEffect(() => {
    if (
      selectedTextId &&
      !edit.ops.some((op) => op.id === selectedTextId && op.kind === "text")
    ) {
      setSelectedTextId(null);
    }
    if (
      editingTextId &&
      !edit.ops.some((op) => op.id === editingTextId && op.kind === "text")
    ) {
      setEditingTextId(null);
    }
  }, [edit.ops, selectedTextId, editingTextId]);

  const requestClose = useCallback(() => {
    if (exportingRef.current) return;
    if (dirty) {
      const ok = typeof window !== "undefined" ? window.confirm("Отменить изменения?") : true;
      if (!ok) return;
    }
    onClose("close");
  }, [dirty, onClose]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (pickerOpen) {
        setPickerOpen(false);
        return;
      }
      if (menuOpen) {
        setMenuOpen(false);
        return;
      }
      if (emojiOpen) {
        setEmojiOpen(false);
        return;
      }
      if (editingTextId) {
        finishTextEditing();
        return;
      }
      if (activeTool !== "none") {
        finishTextEditing();
        setActiveTool("none");
        setSelectedTextId(null);
        return;
      }
      requestClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [
    open,
    activeTool,
    menuOpen,
    emojiOpen,
    pickerOpen,
    editingTextId,
    finishTextEditing,
    requestClose,
  ]);

  // Android back: инструмент → модалка (верхний слой над шторкой).
  useEffect(() => {
    if (!open) return;
    return registerNavLayer({
      id: "media-preview-modal",
      priority: 82,
      isOpen: () => true,
      close: () => {
        if (pickerOpen) {
          setPickerOpen(false);
          return;
        }
        if (menuOpen) {
          setMenuOpen(false);
          return;
        }
        if (emojiOpen) {
          setEmojiOpen(false);
          return;
        }
        if (editingTextId) {
          finishTextEditing();
          return;
        }
        if (activeTool !== "none") {
          finishTextEditing();
          setActiveTool("none");
          setSelectedTextId(null);
          return;
        }
        requestClose();
      },
    });
  }, [
    open,
    menuOpen,
    emojiOpen,
    pickerOpen,
    activeTool,
    editingTextId,
    finishTextEditing,
    requestClose,
  ]);

  const updateEmojiLayout = useCallback(() => {
    const anchorEl = emojiButtonRef.current;
    if (!anchorEl || typeof window === "undefined") return;
    const rect = anchorEl.getBoundingClientRect();
    setEmojiLayout(
      computeAnchoredPopover({
        anchor: { left: rect.left, top: rect.top, bottom: rect.bottom },
        viewport: { width: window.innerWidth, height: window.innerHeight },
        ...EMOJI_PICKER_SIZE,
        gap: 8,
        margin: 8,
        prefer: "above",
      }),
    );
  }, []);

  // Пикер рендерится в portal: закрываем его по клику снаружи и
  // пересчитываем позицию при изменении viewport (клавиатура/поворот).
  useEffect(() => {
    if (!open || !emojiOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (emojiPopoverRef.current?.contains(target)) return;
      if (emojiButtonRef.current?.contains(target)) return;
      setEmojiOpen(false);
    };
    const onViewportChange = () => updateEmojiLayout();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onViewportChange);
    const vv = window.visualViewport;
    vv?.addEventListener("resize", onViewportChange);
    vv?.addEventListener("scroll", onViewportChange);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onViewportChange);
      vv?.removeEventListener("resize", onViewportChange);
      vv?.removeEventListener("scroll", onViewportChange);
    };
  }, [open, emojiOpen, updateEmojiLayout]);

  const deleteCurrent = () => {
    if (!current) return;
    if (localDrafts.length <= 1) {
      // Локальный снапшот не чистим: модалка должна доиграть exit тем же кадром.
      // Стор и objectURL очищает родитель по onClose (после exit — unmount).
      dropExcludedId(current.draftId);
      onRemoveDraft?.(current.draftId);
      onClose("deleted-last");
      return;
    }
    revokeDraftPreview(current);
    const next = localDrafts.filter((d) => d.draftId !== current.draftId);
    setLocalDrafts(next);
    dropExcludedId(current.draftId);
    setActiveIndex(Math.min(safeIndex, next.length - 1));
    setActiveTool("none");
    setSelectedTextId(null);
    setEditingTextId(null);
    setStates((prev) => {
      const n = { ...prev };
      delete n[current.draftId];
      return n;
    });
    onRemoveDraft?.(current.draftId);
  };

  const undo = () => {
    if (isVideo) return;
    // Undo во время редактирования пустого блока отменяет сам пустой блок,
    // не снимая заодно предыдущую операцию. Учитываем и blur от нажатия на
    // кнопку (textarea теряет фокус и удаляет пустой блок до click).
    if (finishTextEditing()) return;
    if (
      emptyTextRemovedAtRef.current > 0 &&
      Date.now() - emptyTextRemovedAtRef.current < 500
    ) {
      emptyTextRemovedAtRef.current = 0;
      return;
    }
    updateEdit((prev) => {
      if (prev.ops.length > 0) return { ...prev, ops: prev.ops.slice(0, -1) };
      if (prev.crop) return { ...prev, crop: null };
      if (prev.rotation !== 0) return { ...prev, rotation: 0 as const };
      return prev;
    });
  };

  const resetCurrent = () => {
    if (!currentId) return;
    setSelectedTextId(null);
    setEditingTextId(null);
    setStates((prev) => ({ ...prev, [currentId]: emptyEdit() }));
  };

  const openTool = (tool: "crop" | "draw" | "blur" | "text") => {
    if (isVideo) return;
    finishTextEditing();
    setPickerOpen(false);
    setMenuOpen(false);
    setEmojiOpen(false);
    if (tool === "draw") {
      setActiveTool((prev) => (prev === "draw" || prev === "blur" ? "none" : "draw"));
      setBrushMode("draw");
      setSelectedTextId(null);
    } else if (tool === "blur") {
      setActiveTool((prev) => (prev === "blur" ? "none" : "blur"));
      setBrushMode("blur");
      setSelectedTextId(null);
    } else if (tool === "text") {
      setActiveTool((prev) => (prev === "text" ? "none" : "text"));
      setSelectedTextId(null);
    } else {
      setActiveTool((prev) => (prev === "crop" ? "none" : "crop"));
      setSelectedTextId(null);
    }
  };

  const toggleBrushMode = () => {
    finishTextEditing();
    setPickerOpen(false);
    setSelectedTextId(null);
    setBrushMode((m) => (m === "draw" ? "blur" : "draw"));
    setActiveTool((prev) => (prev === "draw" || prev === "blur" ? (brushMode === "draw" ? "blur" : "draw") : "draw"));
  };

  const cycleQuality = () => {
    if (quality === "hd") {
      setQuality("sd");
      setCompression(true);
    } else if (quality === "sd") {
      setQuality("original");
      setCompression(false);
    } else {
      setQuality("hd");
      setCompression(true);
    }
  };

  const rememberCaptionSelection = (el: HTMLTextAreaElement) => {
    captionSelectionRef.current = clampCaptionSelection(
      el.value,
      el.selectionStart,
      el.selectionEnd,
    );
  };

  const autoGrow = (el: HTMLTextAreaElement) => {
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, isMobile ? 112 : 84)}px`;
  };

  const insertEmoji = (emoji: string) => {
    const result = insertCaptionText(
      captionValueRef.current,
      captionSelectionRef.current,
      emoji,
      MAX_CAPTION,
    );
    captionValueRef.current = result.value;
    captionSelectionRef.current = result.selection;
    setCaption(result.value);
    requestAnimationFrame(() => {
      const el = captionRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(result.selection.start, result.selection.end);
      autoGrow(el);
    });
  };

  const send = async () => {
    if (exportingRef.current || sendQueue.length === 0) return;
    setError(null);
    setExporting(true);
    setExportProgress("");
    try {
      const results: EditedMediaItem[] = [];
      for (let i = 0; i < sendQueue.length; i++) {
        const d = sendQueue[i];
        setExportProgress(`Экспорт ${i + 1}/${sendQueue.length}…`);
        if (d.kind === "video") {
          let width = d.width;
          let height = d.height;
          let durationMs = d.durationMs ?? 0;
          if (!width || !height || !durationMs) {
            try {
              const measured = await measureVideoFile(d.file);
              width = width || measured.width;
              height = height || measured.height;
              durationMs = durationMs || measured.durationMs;
            } catch {
              /* размеры неизвестны — отправим как есть */
            }
          }
          results.push({
            draftId: d.draftId,
            blob: d.file,
            file_name: d.fileName,
            mime: d.mime || d.file.type || "video/mp4",
            size: d.file.size,
            width,
            height,
            originalWidth: width,
            originalHeight: height,
            kind: "video",
            durationMs,
            edited: false,
            quality: "original",
            compression: false,
          });
        } else if (d.editable === false) {
          results.push({
            draftId: d.draftId,
            blob: d.file,
            file_name: d.fileName,
            mime: d.mime || d.file.type || "application/octet-stream",
            size: d.file.size,
            width: d.width || 0,
            height: d.height || 0,
            originalWidth: d.width || 0,
            originalHeight: d.height || 0,
            kind: "image",
            edited: false,
            quality: "original",
            compression: false,
          });
        } else {
          const item = await renderEditedImage(d.file, states[d.draftId] ?? emptyEdit(), {
            draftId: d.draftId,
            fileName: d.fileName,
            compression,
            quality,
          });
          results.push(item);
        }
      }
      const finalCaption = caption.trim().length > 0 ? caption.slice(0, MAX_CAPTION) : "";
      await onSend(results, finalCaption);
      setExporting(false);
      setExportProgress("");
    } catch (e: any) {
      console.error("[MEDIA-EDITOR] export failed:", e);
      setExporting(false);
      setExportProgress("");
      setError(e?.message || "Не удалось подготовить файл");
    }
  };

  const onCaptionKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const onStagePointerDown = (e: React.PointerEvent) => {
    touchStartRef.current = { x: e.clientX, y: e.clientY, t: Date.now() };
  };
  const onStagePointerUp = (e: React.PointerEvent) => {
    const st = touchStartRef.current;
    touchStartRef.current = null;
    if (!st || activeTool !== "none" || localDrafts.length < 2) return;
    const dx = e.clientX - st.x;
    const dy = e.clientY - st.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      if (dx < 0 && safeIndex < localDrafts.length - 1) setActiveIndex(safeIndex + 1);
      else if (dx > 0 && safeIndex > 0) setActiveIndex(safeIndex - 1);
    }
  };

  // Точка роста/сворачивания панели инструментов — центр кнопки, открывшей её.
  // Один и тот же origin используется и для входа, и для exit (data-state=closed).
  const updateToolOrigin = useCallback(() => {
    const panel = toolPanelRef.current;
    if (!panel) return;
    const last = lastToolRef.current;
    const key: "crop" | "draw" | "text" =
      last === "crop" ? "crop" : last === "text" ? "text" : "draw";
    const trigger = toolTriggerRefs.current[key];
    if (!trigger) return;
    const panelRect = panel.getBoundingClientRect();
    if (panelRect.width <= 0 || panelRect.height <= 0) return;
    const triggerRect = trigger.getBoundingClientRect();
    const x = triggerRect.left + triggerRect.width / 2 - panelRect.left;
    const y = triggerRect.top + triggerRect.height / 2 - panelRect.top;
    panel.style.setProperty("--motion-origin", `${Math.round(x)}px ${Math.round(y)}px`);
  }, []);

  useLayoutEffect(() => {
    if (!toolActive || !toolMounted) return;
    updateToolOrigin();
  }, [toolActive, toolMounted, shownTool, isMobile, updateToolOrigin]);

  useEffect(() => {
    if (!toolActive || typeof window === "undefined") return;
    const onResize = () => updateToolOrigin();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [toolActive, updateToolOrigin]);

  // Вместо framer-motion: модалка живёт до конца exit-перехода (modalMounted),
  // даже если родитель уже очистил черновики. Уход — тот же CSS-класс
  // .motion-modal-card с data-state="closed" (обратная пространственная логика).
  if (!modalMounted || !current) return null;

  const toolPanelContent = (
    <>
      {shownTool === "crop" ? (
        <>
          <button
            type="button"
            onClick={() => updateEdit((p) => ({ ...p, rotation: ((p.rotation + 90) % 360) as EditState["rotation"], crop: null }))}
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-100 hover:bg-white/10"
          >
            <TbRotateClockwise className="w-4 h-4" />
            Повернуть 90°
          </button>
          <button
            type="button"
            onClick={resetCurrent}
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/10"
          >
            <TbArrowBackUp className="w-4 h-4" />
            Сбросить
          </button>
          <button
            type="button"
            onClick={deactivateTool}
            className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-semibold bg-primary text-primary-foreground"
          >
            <TbCheck className="w-4 h-4" />
            Готово
          </button>
        </>
      ) : shownTool === "text" ? (
        <>
          <ColorPalette
            label="Цвет текста"
            value={effectiveTextColor}
            opacity={effectiveTextOpacity}
            recentColors={recentColors}
            onChange={setTextColor}
            onOpacityChange={setTextOpacity}
            onAddRecent={addRecentColor}
            open={pickerOpen}
            onOpenChange={setPickerOpen}
            isMobile={isMobile}
          />
          <div
            role="group"
            aria-label="Подложка текста"
            className="flex rounded-lg bg-white/5 p-0.5 text-xs"
          >
            {(["none", "soft", "solid"] as const).map((bg) => (
              <button
                key={bg}
                type="button"
                aria-pressed={effectiveTextBackground === bg}
                onClick={() => changeTextBackground(bg)}
                className={cn(
                  "motion-colors rounded-md px-2 py-1",
                  effectiveTextBackground === bg
                    ? "bg-white/15 text-white"
                    : "text-zinc-400 hover:text-zinc-200",
                )}
              >
                {bg === "none" ? "Без фона" : bg === "soft" ? "Мягкая" : "Плотная"}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => addTextBlock(0.5, 0.5)}
            disabled={textOpCount >= TEXT_MAX_OPS}
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-100 bg-white/10 hover:bg-white/15 disabled:opacity-40"
          >
            + Добавить
          </button>
          <button
            type="button"
            onClick={() => selectedTextId && deleteTextBlock(selectedTextId)}
            disabled={!selectedTextOp}
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-red-300 hover:bg-red-500/10 disabled:opacity-40"
          >
            Удалить
          </button>
          <button
            type="button"
            onClick={undo}
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/10"
          >
            Отменить
          </button>
          <button
            type="button"
            onClick={deactivateTool}
            className="rounded-lg px-2.5 py-1.5 text-xs font-semibold bg-primary text-primary-foreground"
          >
            Готово
          </button>
          <span className="w-full text-center text-[11px] text-zinc-400">
            Тапните по фото, чтобы добавить текст; перетаскивайте блок и ручку размера
          </span>
        </>
      ) : (
        <>
          <div className="flex rounded-lg bg-white/5 p-0.5 text-xs">
            <button
              type="button"
              onClick={() => {
                setBrushMode("draw");
                setActiveTool("draw");
              }}
              className={cn("motion-colors rounded-md px-2 py-1", brushMode === "draw" ? "bg-white/15 text-white" : "text-zinc-400")}
            >
              Рисование
            </button>
            <button
              type="button"
              onClick={() => {
                setBrushMode("blur");
                setActiveTool("blur");
              }}
              className={cn("motion-colors rounded-md px-2 py-1", brushMode === "blur" ? "bg-white/15 text-white" : "text-zinc-400")}
            >
              Размытие
            </button>
          </div>
          {brushMode === "draw" && (
            <ColorPalette
              label="Цвет кисти"
              value={colors.draw}
              opacity={opacities.draw}
              recentColors={recentColors}
              onChange={(c) => setEditorColor("draw", c)}
              onOpacityChange={(o) => setEditorOpacity("draw", o)}
              onAddRecent={addRecentColor}
              open={pickerOpen}
              onOpenChange={setPickerOpen}
              isMobile={isMobile}
            />
          )}
          <label className="flex items-center gap-2 text-[11px] text-zinc-400">
            <span>Толщина</span>
            <input
              type="range"
              min={2}
              max={40}
              value={brushSize}
              onChange={(e) => setBrushSize(Number(e.target.value))}
              className="w-20 accent-[var(--primary)]"
            />
          </label>
          <button
            type="button"
            onClick={undo}
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:bg-white/10"
          >
            Отменить
          </button>
          <button
            type="button"
            onClick={deactivateTool}
            className="rounded-lg px-2.5 py-1.5 text-xs font-semibold bg-primary text-primary-foreground"
          >
            Готово
          </button>
        </>
      )}
    </>
  );

  // Панель инструментов — один DOM-узел на все инструменты: при переключении
  // Crop/Draw/Text контейнер не пересоздаётся и не «телепортируется»; меняется
  // только контент (fade-in .motion-tool-content), а origin остаётся у кнопки.
  const renderToolPanel = () =>
    toolMounted ? (
      <div
        ref={toolPanelRef}
        data-state={toolState}
        className="motion-popover pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-2xl bg-zinc-900/95 border border-white/10 backdrop-blur-xl px-3 py-2 shadow-xl"
      >
        <div
          key={shownTool}
          className="motion-tool-content flex max-w-full flex-wrap items-center gap-2"
        >
          {toolPanelContent}
        </div>
      </div>
    ) : null;

  // Emoji-пикер растёт из кнопки-смайлика (точка привязки в координатах поповера).
  const emojiAnchorRect =
    emojiMounted && emojiLayout && emojiButtonRef.current
      ? emojiButtonRef.current.getBoundingClientRect()
      : null;
  const emojiOrigin = emojiLayout
    ? `${Math.round(
        (emojiAnchorRect
          ? emojiAnchorRect.left + emojiAnchorRect.width / 2
          : emojiLayout.left + emojiLayout.width / 2) - emojiLayout.left,
      )}px ${Math.round(
        (emojiAnchorRect ? emojiAnchorRect.bottom : emojiLayout.top + emojiLayout.height) -
          emojiLayout.top,
      )}px`
    : undefined;

  const emojiPopover =
    typeof document !== "undefined"
      ? createPortal(
          emojiMounted && emojiLayout ? (
            <div
              key="caption-emoji-picker"
              ref={emojiPopoverRef}
              data-caption-emoji-picker
              data-state={emojiState}
              style={
                {
                  position: "fixed",
                  left: emojiLayout.left,
                  top: emojiLayout.top,
                  width: emojiLayout.width,
                  height: emojiLayout.height,
                  zIndex: 90,
                  "--motion-origin": emojiOrigin,
                } as React.CSSProperties
              }
              className="motion-popover rounded-2xl shadow-2xl"
            >
              <MediaPicker
                tabs={CAPTION_EMOJI_TABS}
                onEmojiSelect={insertEmoji}
              />
            </div>
          ) : null,
          document.body,
        )
      : null;

  const captionBlock = (
    <>
      <div className={cn("relative flex items-end gap-2", isMobile ? "px-3 pb-2" : "flex-1 min-w-0")}>
        <div className="relative">
          <button
            ref={emojiButtonRef}
            type="button"
            aria-label="Эмодзи"
            aria-haspopup="dialog"
            aria-expanded={emojiOpen}
            onClick={() => {
              if (emojiOpen) {
                setEmojiOpen(false);
                return;
              }
              updateEmojiLayout();
              setEmojiOpen(true);
            }}
            className="w-9 h-9 rounded-xl flex items-center justify-center text-zinc-400 hover:text-primary hover:bg-primary/10"
          >
            <TbMoodSmile className="w-5 h-5" />
          </button>
        </div>
        <div className="flex-1 min-w-0">
          <textarea
            ref={captionRef}
            value={caption}
            maxLength={MAX_CAPTION}
            rows={1}
            placeholder="Add a caption…"
            onChange={(e) => {
              const next = e.target.value;
              captionValueRef.current = next;
              rememberCaptionSelection(e.target);
              setCaption(next);
              autoGrow(e.target);
            }}
            onSelect={(e) => rememberCaptionSelection(e.currentTarget)}
            onKeyUp={(e) => rememberCaptionSelection(e.currentTarget)}
            onBlur={(e) => rememberCaptionSelection(e.currentTarget)}
            onKeyDown={onCaptionKeyDown}
            className={cn(
              "w-full resize-none bg-transparent outline-none text-[14px] leading-snug text-zinc-100 placeholder:text-zinc-500",
              isMobile &&
                "rounded-2xl bg-white/[0.07] border border-white/10 px-3 py-2.5",
            )}
          />
          {caption.length > 900 && (
            <span className="pointer-events-none absolute right-2 bottom-1.5 text-[10px] text-zinc-500 tabular-nums">
              {caption.length}/{MAX_CAPTION}
            </span>
          )}
        </div>
      </div>
      {emojiPopover}
    </>
  );

  const qualityLabel = !compression || quality === "original" ? "ORIG" : quality === "sd" ? "SD" : "HD";

  // ─── Drag&drop дополнительных фото в открытую модалку ───
  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const onRootDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!onAddFiles || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    if (!htmlDragActive) setHtmlDragActive(true);
  };
  const onRootDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (!htmlDragActive) return;
    const next = e.relatedTarget as Node | null;
    if (next && e.currentTarget.contains(next)) return;
    setHtmlDragActive(false);
  };
  const onRootDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    setHtmlDragActive(false);
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length && onAddFiles) void onAddFiles(files);
  };
  const showDropOverlay = htmlDragActive || externalDragOver;
  const dropOverlay = showDropOverlay ? (
    <div className="pointer-events-none absolute inset-0 z-[100] flex items-center justify-center bg-black/65 backdrop-blur-sm">
      <div className="flex flex-col items-center gap-3 rounded-2xl border border-primary/40 bg-zinc-900/90 px-6 py-5 shadow-2xl">
        <div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/15 text-primary">
          <TbPhoto className="h-6 w-6" />
        </div>
        <div className="text-sm font-medium text-zinc-100">Отпустите, чтобы добавить фото</div>
      </div>
    </div>
  ) : null;

  // ─── Mobile fullscreen ───
  if (isMobile) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        data-media-dropzone
        data-state={modalState}
        className="motion-modal-card motion-modal-mobile fixed inset-0 z-[80] bg-black flex flex-col"
        style={{
          paddingTop: "env(safe-area-inset-top)",
        }}
        onDragOver={onRootDragOver}
        onDragLeave={onRootDragLeave}
        onDrop={onRootDrop}
      >
        <div className="h-12 px-2 flex items-center justify-between gap-1 bg-black/80 backdrop-blur shrink-0">
          <button
            type="button"
            aria-label="Закрыть"
            onClick={() => {
              if (activeTool !== "none") deactivateTool();
              else requestClose();
            }}
            className="w-10 h-10 rounded-full flex items-center justify-center text-zinc-200 hover:bg-white/10 shrink-0"
          >
            <TbArrowLeft className="w-5 h-5" />
          </button>
          <div className="truncate text-sm font-semibold text-zinc-100 px-1 min-w-0 flex-1 text-center">
            {chatName || "Медиа"}
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <span
              aria-label={`Просмотр: кадр ${safeIndex + 1} из ${total}`}
              className="rounded-full border border-white/10 bg-white/[0.07] px-2 py-1 text-[11px] leading-none text-zinc-400 tabular-nums"
            >
              {safeIndex + 1}/{total}
            </span>
            {total > 1 && (
              <button
                type="button"
                aria-pressed={!currentExcluded}
                aria-label={
                  currentExcluded
                    ? "Исключён. Вернуть в отправку"
                    : `В очереди отправки, номер ${currentQueueNumber}. Исключить`
                }
                title={
                  currentExcluded
                    ? "Исключён. Вернуть в отправку"
                    : `В очереди отправки, №${currentQueueNumber}. Исключить`
                }
                onClick={() => toggleExcluded(current.draftId)}
                className={cn(
                  "motion-scale w-10 h-10 rounded-full border flex items-center justify-center text-sm font-semibold tabular-nums shrink-0 text-primary-foreground active:scale-95",
                  currentExcluded
                    ? "scale-95 border-white/60 bg-transparent"
                    : "scale-100 border-transparent bg-primary",
                )}
              >
                <span
                  aria-hidden
                  className={cn(
                    "motion-number inline-block leading-none",
                    currentExcluded ? "scale-50 opacity-0" : "scale-100 opacity-100",
                  )}
                >
                  {displayQueueNumber}
                </span>
              </button>
            )}
          </div>
        </div>

        <div
          className="flex-1 min-h-0 relative flex items-center justify-center p-2"
          onPointerDown={onStagePointerDown}
          onPointerUp={onStagePointerUp}
        >
          <EditorStage
            draft={current}
            edit={edit}
            activeTool={activeTool}
            brushMode={brushMode}
            color={colors.draw}
            opacity={opacities.draw}
            brushSize={brushSize}
            selectedTextId={selectedTextId}
            editingTextId={editingTextId}
            onSelectText={setSelectedTextId}
            onStartEditText={setEditingTextId}
            onFinishEditText={finishTextEditing}
            onCreateText={addTextBlock}
            onUpdateText={updateText}
            onEditChange={updateEdit}
          />
          {localDrafts.length > 1 && activeTool === "none" && (
            <div className="absolute bottom-2 inset-x-0 flex justify-center gap-1.5 pointer-events-none">
              {localDrafts.map((d, i) => (
                <span
                  key={d.draftId}
                  className={cn("w-1.5 h-1.5 rounded-full", i === safeIndex ? "bg-white" : "bg-white/30")}
                />
              ))}
            </div>
          )}
        </div>

        {error && (
          <div className="px-3 pb-1 text-center text-xs text-red-400">{error}</div>
        )}

        <div className="relative z-30 shrink-0 border-t border-white/[0.06] bg-black/90">
          {/* Панель инструментов парит над нижним баром (absolute), а не занимает
           * место в flex-колонке: stage/картинка не пересчитывают размер и не
           * дёргаются при открытии/смене Crop / Draw / Text. */}
          {toolMounted && (
            <div className="pointer-events-none absolute inset-x-0 bottom-full z-30 flex justify-center px-3 pb-2">
              {renderToolPanel()}
            </div>
          )}
          {captionBlock}
          <div
            className="px-3 pt-2 flex items-center gap-1"
            style={{ paddingBottom: "calc(env(safe-area-inset-bottom) + 8px)" }}
          >
            <button
              ref={(el) => {
                toolTriggerRefs.current.crop = el;
              }}
              type="button"
              title={isVideo ? "Видео не редактируется" : "Crop/Rotate"}
              aria-label="Crop/Rotate"
              aria-pressed={activeTool === "crop"}
              disabled={isVideo}
              onClick={() => openTool("crop")}
              className={cn(
                "motion-scale h-11 px-2 rounded-xl flex items-center gap-1 text-xs font-medium active:scale-95",
                activeTool === "crop" ? "bg-white/10 text-primary" : "text-zinc-300",
                isVideo && "opacity-40",
              )}
            >
              <TbCrop className="w-5 h-5" />
              Crop
            </button>
            <button
              ref={(el) => {
                toolTriggerRefs.current.draw = el;
              }}
              type="button"
              title={isVideo ? "Видео не редактируется" : "Draw/Blur"}
              aria-label="Draw/Blur"
              aria-pressed={activeTool === "draw" || activeTool === "blur"}
              disabled={isVideo}
              onClick={() => openTool("draw")}
              className={cn(
                "motion-scale h-11 px-2 rounded-xl flex items-center gap-1 text-xs font-medium active:scale-95",
                activeTool === "draw" || activeTool === "blur" ? "bg-white/10 text-primary" : "text-zinc-300",
                isVideo && "opacity-40",
              )}
            >
              <TbBrush className="w-5 h-5" />
              Draw
            </button>
            <button
              ref={(el) => {
                toolTriggerRefs.current.text = el;
              }}
              type="button"
              title={isVideo ? "Видео не редактируется" : "Текст на фото"}
              aria-label="Текст на фото"
              aria-pressed={activeTool === "text"}
              disabled={isVideo}
              onClick={() => openTool("text")}
              className={cn(
                "motion-scale h-11 w-11 rounded-xl flex items-center justify-center text-sm font-semibold active:scale-95",
                activeTool === "text" ? "bg-white/10 text-primary" : "text-zinc-300",
                isVideo && "opacity-40",
              )}
            >
              Aa
            </button>
            <button
              type="button"
              aria-label="Качество"
              onClick={cycleQuality}
              className="h-9 px-2 rounded-full bg-white/10 text-[11px] font-semibold text-zinc-100"
            >
              {qualityLabel}
            </button>
            <div className="flex-1" />
            <button
              type="button"
              aria-label="Удалить"
              onClick={deleteCurrent}
              className="w-11 h-11 rounded-xl flex items-center justify-center text-red-400 hover:bg-red-500/10"
            >
              <TbTrash className="w-5 h-5" />
            </button>
            <button
              type="button"
              aria-label="Отправить"
              title="Отправить"
              disabled={exporting}
              onClick={() => void send()}
              className="h-11 min-w-11 px-3 rounded-full bg-primary text-primary-foreground flex items-center justify-center gap-1.5 text-xs font-semibold disabled:opacity-50"
            >
              {exporting ? (
                <span>{exportProgress || "…"}</span>
              ) : (
                <TbSend className="w-5 h-5" />
              )}
            </button>
          </div>
        </div>
        {dropOverlay}
      </div>
    );
  }

  // ─── Desktop centered modal ───
  return (
    <div
      data-media-dropzone
      data-state={modalState}
      className="motion-modal-backdrop fixed inset-0 z-[80] bg-black/70 backdrop-blur-sm flex items-center justify-center p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
      onDragOver={onRootDragOver}
      onDragLeave={onRootDragLeave}
      onDrop={onRootDrop}
    >
      <div
        role="dialog"
        aria-modal="true"
        data-state={modalState}
        className="motion-modal-card w-[min(92vw,1040px)] h-[min(88dvh,760px)] rounded-2xl bg-zinc-950/95 border border-white/10 shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="h-14 px-3 flex items-center gap-2 border-b border-white/[0.06] shrink-0">
          <button
            type="button"
            aria-label="Закрыть"
            onClick={requestClose}
            className="w-9 h-9 rounded-full flex items-center justify-center text-zinc-300 hover:bg-white/10 hover:text-white"
          >
            <TbX className="w-5 h-5" />
          </button>
          <div className="flex-1 text-center leading-tight">
            <div className="text-sm font-semibold text-zinc-100">
              {total} Media
            </div>
            {total > 1 && (
              <div className="text-[11px] text-zinc-500 tabular-nums">
                {safeIndex + 1}/{total}
              </div>
            )}
          </div>
          <div className="relative w-9 h-9">
            <button
              type="button"
              aria-label="Настройки"
              onClick={() => setMenuOpen((v) => !v)}
              className="w-9 h-9 rounded-full flex items-center justify-center text-zinc-300 hover:bg-white/10 hover:text-white"
            >
              <TbDots className="w-5 h-5" />
            </button>
            {menuMounted && (
              <div
                role="menu"
                aria-label="Настройки отправки"
                data-state={menuState}
                // Растёт из кнопки «…» (её центр: right 18px, top -8px).
                style={{ "--motion-origin": "calc(100% - 18px) -8px" } as React.CSSProperties}
                className="motion-popover absolute right-0 top-11 z-40 w-60 rounded-xl bg-zinc-900 border border-white/10 shadow-2xl p-2 text-sm"
              >
                <div className="flex items-center justify-between px-2 py-2">
                  <span className="text-zinc-200">Сжать</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={compression}
                    onClick={() => {
                      setCompression((v) => {
                        const n = !v;
                        if (n && quality === "original") setQuality("hd");
                        return n;
                      });
                    }}
                    className={cn(
                      "relative w-9 h-5 rounded-full motion-colors",
                      compression ? "bg-primary" : "bg-white/15",
                    )}
                  >
                    {/* Кружок едет через transform (GPU), а не через left (layout). */}
                    <span
                      className={cn(
                        "absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-white motion-transform",
                        compression ? "translate-x-4" : "translate-x-0",
                      )}
                    />
                  </button>
                </div>
                <div className="flex gap-1 px-2 py-1.5">
                  {(["sd", "hd"] as const).map((q) => (
                    <button
                      key={q}
                      type="button"
                      disabled={!compression || isVideo}
                      onClick={() => setQuality(q)}
                      className={cn(
                        "flex-1 rounded-lg py-1.5 text-xs font-semibold uppercase",
                        quality === q && compression
                          ? "bg-primary text-primary-foreground"
                          : "bg-white/5 text-zinc-300 hover:bg-white/10",
                        (!compression || isVideo) && "opacity-40 cursor-not-allowed",
                      )}
                    >
                      {q}
                    </button>
                  ))}
                </div>
                <div className="my-1.5 h-px bg-white/10" />
                <button
                  type="button"
                  onClick={() => {
                    setMenuOpen(false);
                    resetAllAndSendOriginal();
                  }}
                  disabled={exporting}
                  className="w-full text-left rounded-lg px-2 py-2 text-zinc-200 hover:bg-white/10 text-xs disabled:opacity-40"
                >
                  Отправить как файл
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="flex-1 min-h-0 relative bg-black/40 p-4 flex items-center justify-center">
          <EditorStage
            draft={current}
            edit={edit}
            activeTool={activeTool}
            brushMode={brushMode}
            color={colors.draw}
            opacity={opacities.draw}
            brushSize={brushSize}
            selectedTextId={selectedTextId}
            editingTextId={editingTextId}
            onSelectText={setSelectedTextId}
            onStartEditText={setEditingTextId}
            onFinishEditText={finishTextEditing}
            onCreateText={addTextBlock}
            onUpdateText={updateText}
            onEditChange={updateEdit}
          />

          {localDrafts.length > 1 && (
            <div className="absolute bottom-3 left-3 z-30 flex gap-1.5 max-w-[calc(100%-200px)] overflow-x-auto pb-1">
              {localDrafts.map((d, i) => (
                <button
                  key={d.draftId}
                  type="button"
                  onClick={() => {
                    setActiveIndex(i);
                    deactivateTool();
                  }}
                  className={cn(
                    "w-[52px] h-[52px] shrink-0 rounded-lg overflow-hidden bg-black/50",
                    i === safeIndex ? "ring-2 ring-primary" : "opacity-70 hover:opacity-100",
                  )}
                >
                  {d.kind === "image" ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={d.previewUrl} alt="" className="w-full h-full object-cover" draggable={false} />
                  ) : (
                    <span className="w-full h-full flex items-center justify-center text-white/70 text-xs">▶</span>
                  )}
                </button>
              ))}
            </div>
          )}

          <div className="pointer-events-none absolute bottom-4 right-4 z-30 flex max-w-[calc(100%-2rem)] flex-col items-end gap-2">
            {renderToolPanel()}
            <div className="pointer-events-auto flex items-center gap-1 rounded-2xl bg-black/70 backdrop-blur-xl border border-white/10 p-1 shadow-xl">
              <button
                ref={(el) => {
                  toolTriggerRefs.current.crop = el;
                }}
                type="button"
                title={isVideo ? "Видео не редактируется" : "Кроп / Поворот"}
                aria-label="Кроп / Поворот"
                aria-pressed={activeTool === "crop"}
                disabled={isVideo}
                onClick={() => openTool("crop")}
                className={cn(
                  "motion-scale w-9 h-9 rounded-xl flex items-center justify-center active:scale-95",
                  activeTool === "crop" ? "bg-white/10 text-primary" : "text-zinc-300 hover:bg-white/10",
                  isVideo && "opacity-40 cursor-not-allowed",
                )}
              >
                <TbCrop className="w-5 h-5" />
              </button>
              <button
                ref={(el) => {
                  toolTriggerRefs.current.draw = el;
                }}
                type="button"
                title={isVideo ? "Видео не редактируется" : "Кисть / Блюр"}
                aria-label="Кисть / Блюр"
                aria-pressed={activeTool === "draw" || activeTool === "blur"}
                disabled={isVideo}
                onClick={() => openTool("draw")}
                className={cn(
                  "motion-scale w-9 h-9 rounded-xl flex items-center justify-center active:scale-95",
                  activeTool === "draw" || activeTool === "blur"
                    ? "bg-white/10 text-primary"
                    : "text-zinc-300 hover:bg-white/10",
                  isVideo && "opacity-40 cursor-not-allowed",
                )}
              >
                <TbBrush className="w-5 h-5" />
              </button>
              <button
                ref={(el) => {
                  toolTriggerRefs.current.text = el;
                }}
                type="button"
                title={isVideo ? "Видео не редактируется" : "Текст на фото"}
                aria-label="Текст на фото"
                aria-pressed={activeTool === "text"}
                disabled={isVideo}
                onClick={() => openTool("text")}
                className={cn(
                  "motion-scale w-9 h-9 rounded-xl flex items-center justify-center text-sm font-semibold active:scale-95",
                  activeTool === "text"
                    ? "bg-white/10 text-primary"
                    : "text-zinc-300 hover:bg-white/10",
                  isVideo && "opacity-40 cursor-not-allowed",
                )}
              >
                Aa
              </button>
              <button
                type="button"
                title="Удалить"
                aria-label="Удалить"
                onClick={deleteCurrent}
                className="w-9 h-9 rounded-xl flex items-center justify-center text-red-400 hover:bg-white/10"
              >
                <TbTrash className="w-5 h-5" />
              </button>
            </div>
          </div>
        </div>

        {error && (
          <div className="px-4 pb-1 text-xs text-red-400 text-center">{error}</div>
        )}

        <div className="border-t border-white/[0.06] px-3 py-2.5 flex items-center gap-2 shrink-0">
          {captionBlock}
          <button
            type="button"
            aria-label="Отправить"
            title="Отправить"
            disabled={exporting}
            onClick={() => void send()}
            className="h-10 min-w-10 px-1 rounded-xl bg-primary text-primary-foreground flex items-center justify-center disabled:opacity-50 shrink-0"
          >
            {exporting ? (
              <span className="text-[11px] font-medium px-2">{exportProgress || "…"}</span>
            ) : (
              <TbSend className="w-5 h-5" />
            )}
          </button>
        </div>
      </div>
      {dropOverlay}
    </div>
  );

  function resetAllAndSendOriginal() {
    // Быстрый путь: оригиналы без правок и без сжатия, только кадры очереди.
    void (async () => {
      if (exportingRef.current) return;
      const pending = getSendQueue(localDrafts, excludedIds);
      const targets = pending.length > 0 ? pending : current ? [current] : [];
      if (targets.length === 0) return;
      setExporting(true);
      try {
        const results: EditedMediaItem[] = [];
        for (const d of targets) {
          if (d.kind === "video") {
            let width = d.width;
            let height = d.height;
            let durationMs = d.durationMs ?? 0;
            if (!width || !height || !durationMs) {
              try {
                const m = await measureVideoFile(d.file);
                width = width || m.width;
                height = height || m.height;
                durationMs = durationMs || m.durationMs;
              } catch {
                /* ignore */
              }
            }
            results.push({
              draftId: d.draftId,
              blob: d.file,
              file_name: d.fileName,
              mime: d.mime || d.file.type || "video/mp4",
              size: d.file.size,
              width,
              height,
              originalWidth: width,
              originalHeight: height,
              kind: "video",
              durationMs,
              edited: false,
              quality: "original",
              compression: false,
              asDocument: true,
            });
          } else {
            const item = await renderEditedImage(d.file, emptyEdit(), {
              draftId: d.draftId,
              fileName: d.fileName,
              compression: false,
              quality: "original",
            });
            results.push({ ...item, asDocument: true });
          }
        }
        const finalCaption = caption.trim().length > 0 ? caption.slice(0, MAX_CAPTION) : "";
        await onSend(results, finalCaption);
        setExporting(false);
      } catch (e: any) {
        setExporting(false);
        setError(e?.message || "Не удалось подготовить файл");
      }
    })();
  }
}
