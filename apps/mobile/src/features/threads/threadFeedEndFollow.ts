export const THREAD_FEED_MAINTAIN_SCROLL_AT_END = {
  animated: false,
  on: { dataChange: true, itemLayout: true, layout: true },
} as const;

// Re-arm end following only at the end itself: a release short of it, such as pulling to
// load earlier activity, must not snap back to the end.
export const THREAD_FEED_MAINTAIN_SCROLL_AT_END_THRESHOLD = 0;

/**
 * Re-anchors a retained tab's feed to the end when the tab becomes visible again, provided
 * the user had not scrolled away before leaving and no explicit jump owns the viewport.
 */
export function shouldReanchorThreadFeedToEndOnTabActivate(input: {
  readonly wasTabActive: boolean;
  readonly tabActive: boolean;
  readonly wasAtEndWhenActive: boolean;
  readonly hasExplicitJump: boolean;
  readonly listLoaded: boolean;
}): boolean {
  return (
    !input.wasTabActive &&
    input.tabActive &&
    input.wasAtEndWhenActive &&
    !input.hasExplicitJump &&
    input.listLoaded
  );
}
