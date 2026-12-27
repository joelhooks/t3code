import { createContext, type Dispatch, type SetStateAction } from "react";
import type { TextInputInstance } from "react-native";

/** A vertical span in window coordinates. */
interface VerticalSpan {
  readonly top: number;
  readonly bottom: number;
}

/**
 * How far the feed has to scroll so `input` lies inside `visible`, or 0 when it already does. Typing
 * happens at the bottom of the input, so that edge wins when the input is taller than the room.
 */
export function feedInputRevealDelta(input: VerticalSpan, visible: VerticalSpan): number {
  const below = input.bottom - visible.bottom;
  const above = input.top - visible.top;
  const delta = below > 0 ? below : Math.max(Math.min(above, 0), below);
  return Math.abs(delta) < 1 ? 0 : delta;
}

/** Scrolls the thread feed so a text field in one of its rows clears the header, composer and keyboard. */
export const RevealFeedInputContext = createContext<(input: TextInputInstance) => void>(() => {});

export const SetFocusedInlineNoteContext = createContext<Dispatch<SetStateAction<string | null>>>(
  () => {},
);

export function shouldShowScrollToEnd(input: {
  readonly feedReady: boolean;
  readonly isAtEnd: boolean;
  readonly inlineNoteFocused: boolean;
  readonly keyboardVisible: boolean;
}) {
  return input.feedReady && !input.isAtEnd && !(input.inlineNoteFocused && input.keyboardVisible);
}
