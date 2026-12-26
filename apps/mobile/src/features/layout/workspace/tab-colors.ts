import { HOME_CROWN_COLORS } from "@t3tools/shared/mobileTheme";

/**
 * Tab bar colors that stay the same in every theme: UIKit's badge red for the inbox's urgent dot, and
 * gold for Home's selected crown. The thread list's Home card takes the same gold while Home is open.
 */
export const TAB_COLORS = {
  dark: { inboxDot: "#ff4245", crown: HOME_CROWN_COLORS.dark },
  light: { inboxDot: "#ff383c", crown: HOME_CROWN_COLORS.light },
} as const;
