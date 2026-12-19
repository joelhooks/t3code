import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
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
});
