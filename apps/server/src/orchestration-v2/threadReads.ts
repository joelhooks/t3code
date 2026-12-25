import { TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** What a stored `t3_thread_read` call showed its caller. */
export interface StoredThreadRead {
  readonly textOffset: number | null;
  /** The call's output as JSON: the result itself, or the MCP envelope around it. */
  readonly output: string | null;
}

const ReadItems = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      itemId: TurnItemId,
      status: Schema.String,
      text: Schema.NullOr(Schema.String),
      textTruncated: Schema.Boolean,
    }),
  ),
});
const Envelope = Schema.Union([
  Schema.Struct({ structuredContent: ReadItems }),
  Schema.Struct({ content: Schema.Array(Schema.Struct({ text: Schema.String })) }),
]);
const decodeRead = Schema.decodeUnknownOption(Schema.fromJsonString(ReadItems));
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

const itemsOf = (output: string): (typeof ReadItems.Type)["items"] =>
  Option.match(decodeRead(output), {
    onSome: ({ items }) => items,
    onNone: () =>
      Option.match(decodeEnvelope(output), {
        onNone: () => [],
        onSome: (envelope) =>
          "structuredContent" in envelope
            ? envelope.structuredContent.items
            : envelope.content.flatMap(({ text }) =>
                Option.match(decodeRead(text), { onNone: () => [], onSome: ({ items }) => items }),
              ),
      }),
  });

/**
 * The finished items these reads showed from their first character to their last, in one read or
 * in parts. An item a read cut off, or that some text only names, is not one of them.
 */
export function itemsReadWhole(
  reads: ReadonlyArray<StoredThreadRead>,
  itemIds: ReadonlyArray<TurnItemId>,
): ReadonlySet<TurnItemId> {
  const wanted = new Set(itemIds);
  const parts = new Map<TurnItemId, Array<{ readonly from: number; readonly to: number }>>();
  for (const { output, textOffset } of reads) {
    for (const item of output === null ? [] : itemsOf(output)) {
      if (!wanted.has(item.itemId) || item.text === null || item.status === "running") continue;
      const from = textOffset ?? 0;
      const to = item.textTruncated ? from + item.text.length : Number.POSITIVE_INFINITY;
      parts.set(item.itemId, [...(parts.get(item.itemId) ?? []), { from, to }]);
    }
  }
  return new Set(
    itemIds.filter((itemId) => {
      let readTo = 0;
      for (const { from, to } of (parts.get(itemId) ?? []).toSorted((a, b) => a.from - b.from)) {
        if (from > readTo) return false;
        readTo = Math.max(readTo, to);
      }
      return readTo === Number.POSITIVE_INFINITY;
    }),
  );
}
