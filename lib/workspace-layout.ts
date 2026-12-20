/**
 * Адаптивная модель рабочего пространства.
 *
 * Единственный источник чисел для ширины нав-рейла, сайдбара и правой
 * панели. Чистые функции без DOM — используются хуком
 * `useWorkspaceLayout` и тестами.
 */

export const NAV_W = 80;
export const SIDEBAR_MD = 350;
export const SIDEBAR_LG = 390;
export const CHAT_MIN = 440;
export const PROFILE_MIN = 360;
export const PROFILE_PREF = 384;
export const PROFILE_MAX = 400;
export const MOBILE_BREAKPOINT = 768;

/** CSS-ширина правой панели в трёхколоночном режиме. */
export const PROFILE_W = "clamp(360px, 26vw, 400px)";
export const PROFILE_WIDTH_CSS = PROFILE_W;

/** Порог «нав-рейл + сайдбар + чат ≥ 440». */
export const SIDEBAR_CHAT_MIN = NAV_W + SIDEBAR_MD + CHAT_MIN; // 870
/** Порог «нав-рейл + сайдбар + профиль ≥ 360» до 1024px. */
export const SIDEBAR_PROFILE_MIN = NAV_W + SIDEBAR_MD + PROFILE_MIN; // 790
/** Порог трёх колонок: 80 + 390 + 440 + 360. */
export const THREE_COLUMNS_MIN = NAV_W + SIDEBAR_LG + CHAT_MIN + PROFILE_MIN; // 1270

export function sidebarWidthFor(width: number): number {
  return width >= 1024 ? SIDEBAR_LG : SIDEBAR_MD;
}

/**
 * Числовая ширина профиля, соответствующая `clamp(360px, 26vw, 400px)`
 * при ширине рабочей области `width`. Нужна для проверки инвариантов.
 */
export function profileWidthPxFor(width: number): number {
  return Math.min(PROFILE_MAX, Math.max(PROFILE_MIN, width * 0.26));
}

export type WorkspaceMode =
  | "mobile"
  | "single-chat"
  | "single-profile"
  | "sidebar-chat"
  | "sidebar-profile"
  | "three-columns";

export type SidebarMode = "mobile-overlay" | "full" | "column" | "hidden";
export type MainMode = "chat" | "profile" | "hidden";
export type PanelMode = "none" | "column" | "fill" | "mobile-overlay";

/** Единый target правой панели (живёт в `app/app/page.tsx`). */
export type RightPanelTarget =
  | { kind: "user"; userId: string; chatId: string }
  | { kind: "group"; chatId: string }
  | { kind: "channel"; channelId: string }
  | { kind: "media"; chatId: string };

/** Соответствует ли target текущему выбранному чату/каналу. */
export function isRightPanelTargetValid(
  target: RightPanelTarget,
  selectedChat: { id: string; type?: string | null } | null,
  selectedChannel: { id: string } | null,
): boolean {
  switch (target.kind) {
    case "channel":
      return selectedChannel?.id === target.channelId;
    case "group":
      return selectedChat?.id === target.chatId && selectedChat.type === "group";
    case "user":
    case "media":
      return selectedChat?.id === target.chatId;
  }
}

export interface WorkspaceLayoutOptions {
  width: number;
  isMobile: boolean;
  hasConversation: boolean;
  hasRightPanel: boolean;
}

export interface WorkspaceLayout {
  width: number;
  mode: WorkspaceMode;
  showNavRail: boolean;
  sidebar: SidebarMode;
  sidebarWidth: number;
  main: MainMode;
  chatVisible: boolean;
  panel: PanelMode;
  profileWidthCss: string;
  /** Человеческие флаги для классов/условий рендера. */
  chatPaneVisible: boolean;
  sidebarVisible: boolean;
  panelClass: string;
  sidebarClass: string;
}

/**
 * Классы корня правой панели. `single` — fill-режим, где панель занимает
 * всю рабочую область (single-profile), поэтому без разделителя.
 */
export function rightPanelClassFor(
  mode: PanelMode,
  options: { single?: boolean } = {},
): string {
  switch (mode) {
    case "column":
      return "relative z-40 flex shrink-0 flex-col border-l border-white/5";
    case "fill":
      return options.single
        ? "relative z-40 flex min-w-0 flex-1 flex-col w-full"
        : "relative z-40 flex min-w-0 flex-1 flex-col border-l border-white/5";
    case "mobile-overlay":
      return "fixed inset-0 z-40 flex h-full w-full flex-col safe-top safe-bottom bg-[#0a0a0d]";
    default:
      return "";
  }
}

function sidebarClassFor(mode: SidebarMode): string {
  switch (mode) {
    case "column":
      return "min-w-0 shrink-0 h-full relative z-0 flex";
    case "full":
      return "min-w-0 flex-1 w-full h-full relative z-0 flex";
    case "hidden":
      return "hidden";
    case "mobile-overlay":
      return "w-full flex h-full relative z-0";
  }
}

function buildLayout(
  fields: Omit<WorkspaceLayout, "chatPaneVisible" | "sidebarVisible" | "sidebarClass">,
): WorkspaceLayout {
  return {
    ...fields,
    chatPaneVisible: fields.main !== "hidden" && fields.chatVisible,
    sidebarVisible: fields.sidebar !== "hidden",
    sidebarClass: sidebarClassFor(fields.sidebar),
  };
}

export function computeWorkspaceLayout({
  width: rawWidth,
  isMobile,
  hasConversation,
  hasRightPanel,
}: WorkspaceLayoutOptions): WorkspaceLayout {
  const width = Number.isFinite(rawWidth) ? Math.max(0, Math.round(rawWidth)) : 0;
  const mobile = isMobile || width < MOBILE_BREAKPOINT;

  if (mobile) {
    const panel: PanelMode = hasRightPanel ? "mobile-overlay" : "none";
    return buildLayout({
      width,
      mode: "mobile",
      showNavRail: false,
      sidebar: "mobile-overlay",
      sidebarWidth: sidebarWidthFor(width),
      main: hasConversation ? "chat" : "hidden",
      chatVisible: hasConversation,
      panel,
      profileWidthCss: "100%",
      panelClass: rightPanelClassFor(panel),
    });
  }

  if (hasRightPanel) {
    if (width < SIDEBAR_PROFILE_MIN) {
      const panel: PanelMode = "fill";
      return buildLayout({
        width,
        mode: "single-profile",
        showNavRail: false,
        sidebar: "hidden",
        sidebarWidth: sidebarWidthFor(width),
        main: "profile",
        chatVisible: false,
        panel,
        profileWidthCss: "100%",
        panelClass: rightPanelClassFor(panel, { single: true }),
      });
    }

    if (width < THREE_COLUMNS_MIN) {
      const panel: PanelMode = "fill";
      return buildLayout({
        width,
        mode: "sidebar-profile",
        showNavRail: true,
        sidebar: "column",
        sidebarWidth: sidebarWidthFor(width),
        main: "profile",
        chatVisible: false,
        panel,
        profileWidthCss: "100%",
        panelClass: rightPanelClassFor(panel),
      });
    }

    const panel: PanelMode = "column";
    return buildLayout({
      width,
      mode: "three-columns",
      showNavRail: true,
      sidebar: "column",
      sidebarWidth: SIDEBAR_LG,
      main: "chat",
      chatVisible: true,
      panel,
      profileWidthCss: PROFILE_W,
      panelClass: rightPanelClassFor(panel),
    });
  }

  if (width < SIDEBAR_CHAT_MIN) {
    const sidebar: SidebarMode = hasConversation ? "hidden" : "full";
    const main: MainMode = hasConversation ? "chat" : "hidden";
    return buildLayout({
      width,
      mode: "single-chat",
      showNavRail: false,
      sidebar,
      sidebarWidth: sidebarWidthFor(width),
      main,
      chatVisible: hasConversation,
      panel: "none",
      profileWidthCss: "100%",
      panelClass: "",
    });
  }

  return buildLayout({
    width,
    mode: "sidebar-chat",
    showNavRail: true,
    sidebar: "column",
    sidebarWidth: sidebarWidthFor(width),
    main: "chat",
    chatVisible: true,
    panel: "none",
    profileWidthCss: "100%",
    panelClass: "",
  });
}
