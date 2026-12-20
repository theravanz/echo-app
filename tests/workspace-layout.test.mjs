import test from "node:test";
import assert from "node:assert/strict";
import {
  CHAT_MIN,
  NAV_W,
  PROFILE_MIN,
  PROFILE_W,
  SIDEBAR_CHAT_MIN,
  SIDEBAR_LG,
  SIDEBAR_MD,
  SIDEBAR_PROFILE_MIN,
  THREE_COLUMNS_MIN,
  computeWorkspaceLayout,
  profileWidthPxFor,
  sidebarWidthFor,
} from "../lib/workspace-layout.ts";

function layout(width, overrides = {}) {
  return computeWorkspaceLayout({
    width,
    isMobile: width < 768,
    hasConversation: true,
    hasRightPanel: false,
    ...overrides,
  });
}

test("workspace layout thresholds match the documented widths", () => {
  assert.equal(SIDEBAR_CHAT_MIN, 870);
  assert.equal(SIDEBAR_PROFILE_MIN, 790);
  assert.equal(THREE_COLUMNS_MIN, 1270);
  assert.equal(sidebarWidthFor(1023), SIDEBAR_MD);
  assert.equal(sidebarWidthFor(1024), SIDEBAR_LG);
  assert.equal(PROFILE_W, "clamp(360px, 26vw, 400px)");
});

test("mobile (<768) keeps overlay mechanics", () => {
  for (const hasRightPanel of [false, true]) {
    const result = layout(767, { hasRightPanel });
    assert.equal(result.mode, "mobile");
    assert.equal(result.showNavRail, false);
    assert.equal(result.sidebar, "mobile-overlay");
    assert.equal(result.chatVisible, true);
    assert.equal(result.panel, hasRightPanel ? "mobile-overlay" : "none");
    assert.equal(result.main, "chat");
  }

  const empty = layout(767, { hasConversation: false });
  assert.equal(empty.mode, "mobile");
  assert.equal(empty.main, "hidden");
  assert.equal(empty.chatVisible, false);
});

test("panel closed: single-chat 768–869, sidebar-chat from 870", () => {
  for (const width of [768, 789, 790, 800, 869]) {
    const result = layout(width);
    assert.equal(result.mode, "single-chat", `width ${width}`);
    assert.equal(result.showNavRail, false, `width ${width}`);
    assert.equal(result.sidebar, "hidden", `width ${width}`);
    assert.equal(result.main, "chat", `width ${width}`);
    assert.equal(result.chatVisible, true, `width ${width}`);
    assert.equal(result.panel, "none", `width ${width}`);
  }

  const at870 = layout(870);
  assert.equal(at870.mode, "sidebar-chat");
  assert.equal(at870.showNavRail, true);
  assert.equal(at870.sidebar, "column");
  assert.equal(at870.sidebarWidth, SIDEBAR_MD);
  assert.equal(at870.main, "chat");
  assert.equal(870 - NAV_W - at870.sidebarWidth, CHAT_MIN);

  assert.equal(layout(1023).sidebarWidth, SIDEBAR_MD);
  assert.equal(layout(1024).sidebarWidth, SIDEBAR_LG);
  for (const width of [1024, 1269, 1270, 1280, 1440, 1920]) {
    const result = layout(width);
    assert.equal(result.mode, "sidebar-chat", `width ${width}`);
    assert.equal(result.panel, "none", `width ${width}`);
  }
});

test("panel closed without conversation: single-chat shows full-width sidebar", () => {
  for (const width of [768, 800, 869]) {
    const result = layout(width, { hasConversation: false });
    assert.equal(result.mode, "single-chat", `width ${width}`);
    assert.equal(result.sidebar, "full", `width ${width}`);
    assert.equal(result.main, "hidden", `width ${width}`);
    assert.equal(result.chatVisible, false, `width ${width}`);
    assert.equal(result.showNavRail, false, `width ${width}`);
    assert.equal(result.sidebarVisible, true, `width ${width}`);
  }

  const at870 = layout(870, { hasConversation: false });
  assert.equal(at870.mode, "sidebar-chat");
  assert.equal(at870.sidebar, "column");
  assert.equal(at870.main, "chat");
});

test("panel open: single-profile 768–789, sidebar-profile 790–1269, three-columns from 1270", () => {
  for (const width of [768, 789]) {
    const result = layout(width, { hasRightPanel: true });
    assert.equal(result.mode, "single-profile", `width ${width}`);
    assert.equal(result.showNavRail, false, `width ${width}`);
    assert.equal(result.sidebar, "hidden", `width ${width}`);
    assert.equal(result.main, "profile", `width ${width}`);
    assert.equal(result.chatVisible, false, `width ${width}`);
    assert.equal(result.panel, "fill", `width ${width}`);
    assert.equal(result.panelClass.includes("border-l"), false, `width ${width}`);
  }

  for (const width of [790, 800, 869, 870, 1023]) {
    const result = layout(width, { hasRightPanel: true });
    assert.equal(result.mode, "sidebar-profile", `width ${width}`);
    assert.equal(result.showNavRail, true, `width ${width}`);
    assert.equal(result.sidebar, "column", `width ${width}`);
    assert.equal(result.sidebarWidth, SIDEBAR_MD, `width ${width}`);
    assert.equal(result.main, "profile", `width ${width}`);
    assert.equal(result.chatVisible, false, `width ${width}`);
    assert.equal(result.panel, "fill", `width ${width}`);
    assert.ok(width - NAV_W - result.sidebarWidth >= PROFILE_MIN, `width ${width}`);
  }

  const at790 = layout(790, { hasRightPanel: true });
  assert.equal(790 - NAV_W - at790.sidebarWidth, PROFILE_MIN);

  const at1024 = layout(1024, { hasRightPanel: true });
  assert.equal(at1024.mode, "sidebar-profile");
  assert.equal(at1024.sidebarWidth, SIDEBAR_LG);
  assert.equal(1024 - NAV_W - at1024.sidebarWidth, 554);

  for (const width of [1024, 1269]) {
    const result = layout(width, { hasRightPanel: true });
    assert.equal(result.mode, "sidebar-profile", `width ${width}`);
    assert.equal(result.sidebarWidth, SIDEBAR_LG, `width ${width}`);
    assert.equal(result.main, "profile", `width ${width}`);
    assert.equal(result.chatVisible, false, `width ${width}`);
  }

  for (const width of [1270, 1279, 1280, 1440, 1920]) {
    const result = layout(width, { hasRightPanel: true });
    assert.equal(result.mode, "three-columns", `width ${width}`);
    assert.equal(result.showNavRail, true, `width ${width}`);
    assert.equal(result.sidebar, "column", `width ${width}`);
    assert.equal(result.sidebarWidth, SIDEBAR_LG, `width ${width}`);
    assert.equal(result.main, "chat", `width ${width}`);
    assert.equal(result.chatVisible, true, `width ${width}`);
    assert.equal(result.panel, "column", `width ${width}`);
    assert.equal(result.profileWidthCss, PROFILE_W, `width ${width}`);

    const profileWidth = profileWidthPxFor(width);
    const chatWidth = width - NAV_W - result.sidebarWidth - profileWidth;
    assert.ok(chatWidth >= CHAT_MIN - 1e-9, `width ${width}: chat ${chatWidth}`);
  }

  const at1270 = layout(1270, { hasRightPanel: true });
  assert.equal(profileWidthPxFor(1270), PROFILE_MIN);
  assert.equal(1270 - NAV_W - at1270.sidebarWidth - profileWidthPxFor(1270), CHAT_MIN);

  const at1280 = layout(1280, { hasRightPanel: true });
  assert.equal(1280 - NAV_W - at1280.sidebarWidth - profileWidthPxFor(1280), 450);
});

test("three-columns invariant holds across the whole range", () => {
  for (let width = THREE_COLUMNS_MIN; width <= 2600; width += 1) {
    const result = layout(width, { hasRightPanel: true });
    assert.equal(result.mode, "three-columns", `width ${width}`);
    const chatWidth =
      width - NAV_W - result.sidebarWidth - profileWidthPxFor(width);
    assert.ok(chatWidth >= CHAT_MIN - 1e-9, `width ${width}: chat ${chatWidth}`);
  }
});

test("sidebar-profile invariant holds from 790 up to the 3-column threshold", () => {
  for (let width = SIDEBAR_PROFILE_MIN; width < THREE_COLUMNS_MIN; width += 1) {
    const result = layout(width, { hasRightPanel: true });
    assert.equal(result.mode, "sidebar-profile", `width ${width}`);
    const profileWidth = width - NAV_W - result.sidebarWidth;
    assert.ok(profileWidth >= PROFILE_MIN, `width ${width}: profile ${profileWidth}`);
  }
});
