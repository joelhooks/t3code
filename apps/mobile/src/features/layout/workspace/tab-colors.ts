/**
 * Tab bar colors that stay the same in every theme: UIKit's badge red for the inbox's urgent dot, and
 * gold for Home's selected crown, darker in light mode to hold 3:1 against the selected pill. The
 * thread list's Home card takes the same gold while Home is open.
 */
export const TAB_COLORS = {
  dark: { inboxDot: "#ff4245", crown: "#fbbf24" },
  light: { inboxDot: "#ff383c", crown: "#b27c00" },
} as const;
