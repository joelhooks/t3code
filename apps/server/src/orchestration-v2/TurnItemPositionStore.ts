import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { OrchestrationV2TurnItem, isQuietMessage } from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

export class TurnItemPositionStoreError extends Schema.TaggedError<TurnItemPositionStoreError>()(
  "TurnItemPositionStoreError",
  {
    threadId: ThreadId,
    turnItemId: TurnItemId,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const isTurnItemPositionStoreError = Schema.is(TurnItemPositionStoreError);

export interface TurnItemPositionStoreV2Shape {
  readonly allocate: (input: {
    readonly threadId: ThreadId;
    readonly turnItemId: TurnItemId;
    readonly runId: RunId | null;
    readonly runOrdinal?: number;
    // `run_start` takes the run's unused first slot, ahead of its items, and appends once it is taken.
    // `newest_run` puts an item with no run after the items of the newest run that left the queue.
    readonly placement?: "append" | "run_start" | "thread_tail" | "newest_run";
    // Keep an existing position even when it lies outside the run's range.
    readonly keepExisting?: boolean;
    readonly moveToEnd?: boolean;
  }) => Effect.Effect<number, TurnItemPositionStoreError>;
  readonly normalize: (
    item: OrchestrationV2TurnItem,
    runOrdinal?: number,
    moveToEnd?: boolean,
  ) => Effect.Effect<OrchestrationV2TurnItem, TurnItemPositionStoreError>;
}

export class TurnItemPositionStoreV2 extends Context.Service<
  TurnItemPositionStoreV2,
  TurnItemPositionStoreV2Shape
>()("t3/orchestration-v2/TurnItemPositionStore/TurnItemPositionStoreV2") {}

function positionRange(sql: SqlClient.SqlClient, threadId: ThreadId, run: Statement.Fragment) {
  const bounds = sql`WITH bounds AS (SELECT ${run} * 1000000 AS base)`;
  const lo = sql`(SELECT COALESCE(base,0) FROM bounds)`;
  const range = sql`thread_id = ${threadId} AND ordinal BETWEEN ${lo} AND ${lo}+999999`;
  const last = sql`(SELECT MAX(ordinal) FROM orchestration_v2_turn_item_positions WHERE ${range})`;
  const next = sql`COALESCE(${last},${lo})+1`;
  return { bounds, lo, last, next };
}

function threadTailRange(sql: SqlClient.SqlClient, threadId: ThreadId) {
  // Rollback hides a run's items, but runless notes in its range survive. New notes
  // must follow those too, both on the timeline and in the next prompt's context.
  const run = sql`(SELECT COALESCE((
      SELECT ordinal / 1000000 FROM orchestration_v2_projection_turn_items
      INDEXED BY orchestration_v2_projection_turn_items_user_message_idx
      WHERE thread_id = ${threadId} AND type = 'user_message' AND run_id IS NULL
        AND ordinal >= (tail + 1) * 1000000
        AND json_valid(payload_json) AND json_extract(payload_json, '$.delivery.wake') IN ('next', 'never')
      ORDER BY ordinal DESC LIMIT 1
    ), tail) FROM (
      SELECT COALESCE(MAX(ordinal), 0) AS tail FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND status NOT IN ('queued', 'rolled_back')
        AND (status <> 'cancelled' OR json_extract(payload_json, '$.startedAt') IS NOT NULL)
    ))`;
  return positionRange(sql, threadId, run);
}

export function nextThreadTailOrdinal(sql: SqlClient.SqlClient, threadId: ThreadId) {
  const { bounds, next } = threadTailRange(sql, threadId);
  return sql<{ ordinal: number }>`${bounds} SELECT ${next} AS ordinal`;
}

// Standalone allocations and complete provider mutations use the same SQL.
// Keep the range lookup inside SQLite so no writer waits on Node to choose an ordinal.
export function preparePosition(
  sql: SqlClient.SqlClient,
  {
    threadId,
    turnItemId,
    runId,
    runOrdinal,
    placement,
    keepExisting,
    moveToEnd,
  }: Parameters<TurnItemPositionStoreV2Shape["allocate"]>[0],
) {
  const { bounds, lo, last, next } =
    placement === "thread_tail"
      ? threadTailRange(sql, threadId)
      : positionRange(
          sql,
          threadId,
          runOrdinal !== undefined
            ? sql`${runOrdinal}`
            : placement === "newest_run"
              ? sql`(SELECT MAX(ordinal) FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND status <> 'queued')`
              : sql`(SELECT ordinal FROM orchestration_v2_projection_runs
                  WHERE thread_id = ${threadId} AND run_id = ${runId})`,
        );
  const position = sql<{
    readonly ordinal: number;
  }>`SELECT ordinal FROM orchestration_v2_turn_item_positions
    WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId}`;
  const allocate =
    placement === "run_start"
      ? sql`CASE WHEN EXISTS(SELECT 1 FROM orchestration_v2_turn_item_positions WHERE thread_id = ${threadId} AND ordinal = ${lo}) THEN ${next} ELSE ${lo} END`
      : next;
  const writes = [];
  if (moveToEnd || (!keepExisting && (runId !== null || runOrdinal !== undefined))) {
    // A steer that missed its turn moves into the next run's range.
    writes.push(sql`${bounds} UPDATE orchestration_v2_turn_item_positions
      SET ordinal = (${allocate})
      WHERE thread_id = ${threadId} AND turn_item_id = ${turnItemId} AND ${
        moveToEnd
          ? sql`ordinal IS NOT ${last}`
          : sql`ordinal NOT BETWEEN (SELECT base FROM bounds) AND (SELECT base+999999 FROM bounds)`
      }`);
  }
  writes.push(sql`${bounds} INSERT INTO orchestration_v2_turn_item_positions(thread_id,turn_item_id,ordinal)
    SELECT ${threadId},${turnItemId},(${allocate}) WHERE NOT EXISTS (${position})`);
  return { writes, position, ordinal: sql`(${position})` };
}

export const layer: Layer.Layer<TurnItemPositionStoreV2, never, SqlClient.SqlClient> = Layer.effect(
  TurnItemPositionStoreV2,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;

    const allocate: TurnItemPositionStoreV2Shape["allocate"] =
      /* This helper runs for individual orchestration events; the enclosing operation owns the span. */
      Effect.fnUntraced(
        function* (input) {
          const { threadId, turnItemId } = input;
          const { writes, position } = preparePosition(sql, input);
          const results = yield* sql.batch([...writes, position] as const);
          const ordinal = (results.at(-1)?.[0] as { readonly ordinal: number } | undefined)
            ?.ordinal;
          if (ordinal === undefined) {
            return yield* new TurnItemPositionStoreError({
              threadId,
              turnItemId,
              cause: "Position allocation returned no row.",
            });
          }
          return ordinal;
        },
        (effect, { threadId, turnItemId }) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isTurnItemPositionStoreError(cause)
                ? cause
                : new TurnItemPositionStoreError({ threadId, turnItemId, cause }),
            ),
          ),
      );

    return TurnItemPositionStoreV2.of({
      allocate,
      // Per-event normalization shares the enclosing orchestration span.
      normalize: Effect.fnUntraced(function* (item, runOrdinal, moveToEnd = false) {
        const quiet = item.runId === null && isQuietMessage(item);
        return yield* allocate({
          threadId: item.threadId,
          turnItemId: item.id,
          runId: item.runId,
          placement: quiet ? "thread_tail" : "append",
          // Queued steers keep their submission order until their run starts (see Orchestrator).
          keepExisting: quiet || item.status === "pending",
          moveToEnd,
          ...(runOrdinal === undefined ? {} : { runOrdinal }),
          // A request that belongs to no run, its reply, and a failed delivery of that reply are
          // news. Clients would take a position ahead of the first run for history they have not
          // loaded, and drop it.
          ...(item.runId === null &&
          !quiet &&
          item.nodeId !== null &&
          (item.type === "approval_request" ||
            item.type === "user_input_request" ||
            item.type === "user_message" ||
            item.type === "error")
            ? { placement: "newest_run" as const }
            : {}),
        }).pipe(Effect.map((ordinal) => (item.ordinal === ordinal ? item : { ...item, ordinal })));
      }),
    });
  }),
);
