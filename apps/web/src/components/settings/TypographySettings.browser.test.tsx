import { DEFAULT_UNIFIED_SETTINGS, type UnifiedSettings } from "@t3tools/contracts/settings";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import {
  applyAppearanceFontVariables,
  GEIST_MONO_HIGHLIGHT_STYLE_ID,
  TYPOGRAPHY_ADVANCED_STORAGE_KEY,
} from "../../appearanceFonts";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { TypographySection } from "./TypographySettings";

const state = vi.hoisted(() => ({
  searchTargetId: null as string | null,
  settings: null as UnifiedSettings | null,
  listeners: new Set<() => void>(),
}));

vi.mock(import("./useScopedSettings"), async (original) => ({
  ...(await original()),
  useScopedSettings: (() =>
    useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.settings ?? DEFAULT_UNIFIED_SETTINGS,
    )) as never,
  useUpdateScopedSettings: (() => (patch: Partial<UnifiedSettings>) => {
    state.settings = { ...(state.settings ?? DEFAULT_UNIFIED_SETTINGS), ...patch };
    for (const listener of state.listeners) listener();
  }) as never,
}));
// The previews mount Ghostty and Shiki, which this test does not exercise.
vi.mock(import("./SettingsFontPreviews"), () => ({
  CodeFontPreview: () => <div />,
  PromptFontPreview: () => <div />,
  TerminalFontPreview: () => <div />,
}));
vi.mock(import("./settingsLayout"), async (original) => ({
  ...(await original()),
  useSettingsSearchTargetId: () => state.searchTargetId,
}));

function setup(searchTargetId: string | null) {
  state.searchTargetId = searchTargetId;
  state.settings = DEFAULT_UNIFIED_SETTINGS;
  state.listeners.clear();
  removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
  return {
    [Symbol.dispose]: () => {
      state.settings = DEFAULT_UNIFIED_SETTINGS;
      state.listeners.clear();
      removeLocalStorageItem(TYPOGRAPHY_ADVANCED_STORAGE_KEY);
    },
  };
}

async function dispatchEscape(input: { element(): Element }) {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  let propagated = false;
  const onDocumentKeyDown = (received: KeyboardEvent) => {
    if (received === event) propagated = true;
  };
  document.addEventListener("keydown", onDocumentKeyDown);
  try {
    await act(() => input.element().dispatchEvent(event));
  } finally {
    document.removeEventListener("keydown", onDocumentKeyDown);
  }
  return { defaultPrevented: event.defaultPrevented, propagated };
}

describe("TypographySection", () => {
  it("trims whitespace from font family input before saving", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);
    using _timers = fakeTimers();
    const input = screen.getByRole("textbox", { name: "Interface font family" });
    const resetButton = screen.getByRole("button", { name: "Reset interface font to default" });

    const initialSettings = state.settings;
    await input.fill("   ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("");
    await expect.element(resetButton).not.toBeInTheDocument();
    expect(state.settings).toBe(initialSettings);

    await input.fill("  monospace  ");
    await userEvent.keyboard("{Enter}");
    await expect.element(input).toHaveValue("monospace");
    expect(state.settings?.fontFamilySans).toBe("monospace");

    // A debounced save of the trimmed value must not strip the space the user is typing.
    const savedSettings = state.settings;
    await userEvent.keyboard(" ");
    await act(() => vi.advanceTimersByTime(400));
    expect(state.settings).toBe(savedSettings);
    await expect.element(input).toHaveValue("monospace ");
    expect(await dispatchEscape(input)).toEqual({ defaultPrevented: false, propagated: true });
    await userEvent.tab();
    await expect.element(input).toHaveValue("monospace");

    await input.fill("  NoSuchFont  ");
    await userEvent.tab();
    await expect.element(input).toHaveValue("  NoSuchFont  ");
    await expect.element(input).toHaveAttribute("aria-invalid", "true");
    expect(state.settings).toBe(savedSettings);
  });

  it("defaults to Geist and Geist Mono and toggles Geist Mono Highlight lazily", async () => {
    using _storage = setup(null);
    await using screen = await render(<TypographySection />);

    const interfaceInput = screen.getByRole("textbox", { name: "Interface font family" });
    const monoInput = screen.getByRole("textbox", { name: "Monospace font family" });
    await expect.element(interfaceInput).toHaveAttribute("placeholder", "Geist");
    await expect.element(monoInput).toHaveAttribute("placeholder", "Geist Mono");

    const toggle = screen.getByRole("switch", { name: "Geist Mono Highlight" });
    const resetButton = screen.getByRole("button", {
      name: "Reset Geist Mono Highlight to default",
    });
    await expect.element(toggle).toHaveAttribute("aria-checked", "false");
    await expect.element(resetButton).not.toBeInTheDocument();
    expect(state.settings?.geistMonoHighlight).toBe(false);

    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-checked", "true");
    await expect.element(resetButton).toBeInTheDocument();
    expect(state.settings?.geistMonoHighlight).toBe(true);

    const root = document.documentElement;
    const basePreferences = {
      sans: "",
      code: "",
      composer: "Geist Mono",
      sizeInterface: 16,
      sizePrompt: 14,
      sizeCode: 13,
      smoothing: true,
      separate: true,
    } as const;
    try {
      applyAppearanceFontVariables(root, { ...basePreferences, geistMonoHighlight: false });
      expect(root.dataset.geistMonoHighlight).toBeUndefined();
      expect(document.getElementById(GEIST_MONO_HIGHLIGHT_STYLE_ID)).toBeNull();
      expect(root.dataset.composerMonospace).toBe("true");

      applyAppearanceFontVariables(root, { ...basePreferences, geistMonoHighlight: true });
      expect(root.dataset.geistMonoHighlight).toBe("true");
      const injectedStyle = document.getElementById(GEIST_MONO_HIGHLIGHT_STYLE_ID);
      expect(injectedStyle?.textContent).toContain('font-family: "Geist Mono Highlight"');
      expect(injectedStyle?.textContent).toContain("/fonts/GeistMonoHighlight.woff2");

      const probe = document.createElement("div");
      probe.className = "chat-markdown";
      probe.innerHTML =
        "<p><code>const x = 1</code></p>" +
        '<div class="chat-markdown-codeblock" data-language="text" data-untagged-code="true"><pre><code>plain</code></pre></div>' +
        '<div class="chat-markdown-codeblock" data-language="ts"><pre><code>tagged</code></pre></div>' +
        '<pre data-geist-highlight-surface="output">shell output</pre>';
      document.body.appendChild(probe);
      try {
        const inlineCode = probe.querySelector("p > code")!;
        const untaggedCode = probe.querySelector('[data-untagged-code="true"] code')!;
        const taggedCode = probe.querySelector('[data-language="ts"] code')!;
        const output = probe.querySelector('[data-geist-highlight-surface="output"]')!;

        expect(getComputedStyle(inlineCode).fontFamily).toContain("Geist Mono Highlight");
        expect(getComputedStyle(untaggedCode).fontFamily).toContain("Geist Mono Highlight");
        expect(getComputedStyle(output).fontFamily).toContain("Geist Mono Highlight");
        expect(getComputedStyle(taggedCode).fontFamily).not.toContain("Geist Mono Highlight");
      } finally {
        probe.remove();
      }

      await resetButton.click();
      await expect.element(toggle).toHaveAttribute("aria-checked", "false");
      await expect.element(resetButton).not.toBeInTheDocument();
      expect(state.settings?.geistMonoHighlight).toBe(false);
    } finally {
      applyAppearanceFontVariables(root, {
        ...basePreferences,
        composer: "",
        separate: false,
        geistMonoHighlight: false,
      });
    }
  });
});
