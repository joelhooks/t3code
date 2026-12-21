import {
  normalizeHomeThreadVisualConfig,
  type HomeThreadVisualConfig,
} from "@t3tools/client-runtime/cartridges";

// Nitro has no Expo runtime. The packaging overlay supplies the same extra sections.
interface Extra {
  readonly homeThread?: {
    readonly threadId?: string | null;
    readonly label?: string | null;
    readonly iconSvgPath?: string | null;
    readonly iconViewBox?: string | null;
    readonly iconFillRule?: "evenodd" | "nonzero" | null;
  };
  readonly appearance?: {
    readonly defaultThemeId?: string | null;
  };
  readonly agentAwareness?: { readonly url?: string; readonly token?: string };
}

export function resolveCloudPublicConfig(): {
  readonly homeThread: HomeThreadVisualConfig;
  readonly appearance: { readonly defaultThemeId: string | null };
  readonly agentAwareness: { readonly url: string | null; readonly token: string | undefined };
} {
  const extra = (globalThis as { __RATCODE_CONFIG__?: { extra?: Extra } }).__RATCODE_CONFIG__
    ?.extra;
  const url = extra?.agentAwareness?.url?.trim();
  const defaultThemeId = extra?.appearance?.defaultThemeId?.trim();
  return {
    homeThread: normalizeHomeThreadVisualConfig(extra?.homeThread),
    appearance: {
      defaultThemeId: defaultThemeId || null,
    },
    agentAwareness: {
      url: url && /^https?:\/\/[^@?#]+$/u.test(url) ? url.replace(/\/+$/u, "") : null,
      token: extra?.agentAwareness?.token?.trim(),
    },
  };
}
