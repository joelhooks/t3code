import { createHtmlCardMovement } from "@t3tools/client-runtime/html-card-actions";

export function createTimelineCardMovement(pinned: () => boolean) {
  const movement = createHtmlCardMovement();
  let rows: readonly { readonly key: string }[] = [];
  let lastOffer = -1;
  return {
    ...movement,
    updateRows(next: typeof rows, lastOfferedIndex: number, changedIndex?: number) {
      rows = next;
      lastOffer = lastOfferedIndex;
      if (lastOffer >= 0 && changedIndex !== undefined) {
        movement.rowChanged(changedIndex, lastOffer, pinned());
      }
    },
    // Streaming cells read their text directly from atoms without replacing the list snapshot.
    textChanged(key: string) {
      if (lastOffer < 0) return;
      const index = rows.findLastIndex((row) => row.key === key);
      if (index >= 0) movement.rowChanged(index, lastOffer, pinned());
    },
  };
}
