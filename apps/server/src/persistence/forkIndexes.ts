import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export const isTrailingForkMigration = (
  recorded: ReadonlyArray<{ readonly id: number; readonly name: string }>,
  row: { readonly id: number; readonly name: string },
): boolean => row === recorded.at(-1) && row.name === "QuietContextIndex";

export const ensureForkQuietContextIndexes = Effect.fn("ensureForkQuietContextIndexes")(
  function* () {
    const sql = yield* SqlClient.SqlClient;
    const existing = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master
      WHERE type = 'index'
        AND name IN (
          'orchestration_v2_quiet_context_idx',
          'orchestration_v2_quiet_context_attempts_idx'
        )
    `;
    if (existing.length === 2) return;
    const [queryOnly] = yield* sql<{ readonly query_only: number }>`PRAGMA query_only`;
    if (queryOnly?.query_only) return;
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_quiet_context_idx
      ON orchestration_v2_projection_turn_items(thread_id, ordinal, turn_item_id)
      WHERE type = 'user_message' AND run_id IS NULL AND json_valid(payload_json)
        AND json_extract(payload_json, '$.delivery.wake') = 'next'
    `;
    yield* sql`
      CREATE INDEX IF NOT EXISTS orchestration_v2_quiet_context_attempts_idx
      ON orchestration_v2_projection_run_attempts(thread_id, run_id)
      WHERE json_valid(payload_json) AND json_array_length(payload_json, '$.contextMessageIds') > 0
    `;
  },
);

/** Native HTML-card answers are durable application state, so they are created outside numbered migrations. */
export const ensureHtmlCardAnswersTable = Effect.fn("ensureHtmlCardAnswersTable")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [queryOnly] = yield* sql<{ readonly query_only: number }>`PRAGMA query_only`;
  if (queryOnly?.query_only) return;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_html_card_offers (
      attachment_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      card_ref TEXT NOT NULL,
      actions_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_html_card_offers_thread_idx
    ON orchestration_v2_html_card_offers(thread_id, created_at)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_html_card_answers (
      attachment_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      card_ref TEXT NOT NULL,
      action_index INTEGER NOT NULL,
      label TEXT NOT NULL,
      command_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      answered_by_session_id TEXT,
      answered_by_subject TEXT,
      answered_by_method TEXT,
      answered_by_proof_key_thumbprint TEXT,
      answered_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS orchestration_v2_html_card_answers_thread_idx
    ON orchestration_v2_html_card_answers(thread_id, answered_at)
  `;
});

/** Fork schema has no migration number, so a database already at the build head needs it too. */
export const ensureForkSchema = Effect.fn("ensureForkSchema")(function* () {
  yield* ensureForkQuietContextIndexes();
  yield* ensureHtmlCardAnswersTable();
});
