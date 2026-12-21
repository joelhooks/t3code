// Nitro has no Expo runtime. The packaging overlay supplies the same extra sections.
interface Extra {
  readonly homeThread?: { readonly threadId?: string | null };
  readonly agentAwareness?: { readonly url?: string; readonly token?: string };
}

export function resolveCloudPublicConfig() {
  const extra = (globalThis as { __RATCODE_CONFIG__?: { extra?: Extra } }).__RATCODE_CONFIG__
    ?.extra;
  const url = extra?.agentAwareness?.url?.trim();
  return {
    homeThread: { threadId: extra?.homeThread?.threadId?.trim() || null },
    agentAwareness: {
      url: url && /^https?:\/\/[^@?#]+$/u.test(url) ? url.replace(/\/+$/u, "") : null,
      token: extra?.agentAwareness?.token?.trim(),
    },
  };
}
