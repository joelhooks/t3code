import * as Schema from "effect/Schema";

import { NonNegativeInt, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const AWAKES_LIMITS = {
  minIntervalMs: 1_000,
  /** As `until` has it. It also stops most milliseconds that are sent as seconds. */
  maxIntervalMs: 24 * 60 * 60 * 1_000,
  /** Each repeat tick can start an agent turn, so it is held to the scheduled task floor. */
  minRepeatIntervalMs: 60_000,
  maxDurationMs: 366 * 24 * 60 * 60 * 1_000,
  maxCheckTimeoutMs: 10 * 60_000,
  maxCommandChars: 8_000,
  maxInstructionChars: 20_000,
  maxLabelChars: 200,
} as const;

/**
 * `until` runs a shell check until it exits 0, `repeat` follows up on an interval, and `machine`
 * is a state machine whose transitions are shell sensors and timers.
 */
export const AwakesWatchKind = Schema.Literals(["until", "repeat", "machine"]);
export type AwakesWatchKind = typeof AwakesWatchKind.Type;

export const AwakesWatchStatus = Schema.Literals([
  "active",
  "satisfied",
  "completed",
  "expired",
  "cancelled",
  "failed",
]);
export type AwakesWatchStatus = typeof AwakesWatchStatus.Type;

/** `stop` and `person` wait for someone to act. The server tries the rest again by itself. */
export const AwakesWakeWaitReason = Schema.Literals([
  "stop",
  "person",
  "held",
  "idle",
  "failed",
  "usage_limit",
  "refused",
]);
export type AwakesWakeWaitReason = typeof AwakesWakeWaitReason.Type;

export const AwakesWatchRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  threadId: ThreadId,
  projectId: Schema.optionalKey(ProjectId),
  label: Schema.String,
  kind: AwakesWatchKind,
  status: AwakesWatchStatus,
  /** The state a `machine` watch is in. */
  currentState: Schema.optionalKey(Schema.String),
  /** What the watch checks, shortened for display. */
  sensorSummary: Schema.String,
  /** A `machine` watch reports its shortest sensor interval. */
  intervalMs: Schema.Number,
  nextDueAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  expiresAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  lastCheckedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Null before the first check and after one that timed out or could not run. */
  lastExitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /** Messages the thread has received from this watch. */
  deliveries: NonNegativeInt,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  /** A wake this watch raised that is held back, also after the watch ended. */
  waitingWake: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        reason: AwakesWakeWaitReason,
        /** Null when only a person can run it. */
        retryAt: Schema.NullOr(Schema.String),
        /** Since when it waits. Older servers leave it out. */
        since: Schema.optionalKey(Schema.String),
        /** Whether the thread's other wakes wait with it, until a person acts. */
        holdsOthers: Schema.optionalKey(Schema.Boolean),
        /** False while its thread moves to another machine, when nothing can start here. */
        canRun: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  /**
   * Since when it runs no checks, as its thread may not run commands or is moving to another
   * machine. Older servers leave it out.
   */
  pausedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Why the wake waits, why the watch is paused, or why it ended. */
  failureMessage: Schema.optionalKey(Schema.NullOr(Schema.String)),
  wakeInstruction: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type AwakesWatchRecord = typeof AwakesWatchRecord.Type;

export const AwakesListRequest = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  /** Also list finished watches, which the server keeps for a week. */
  includeCompleted: Schema.optionalKey(Schema.Literals(["true", "false"])),
});
export type AwakesListRequest = typeof AwakesListRequest.Type;

export const AwakesListResponse = Schema.Struct({
  watches: Schema.Array(AwakesWatchRecord),
  /** Active watches in the requested scope, whatever `includeCompleted` says. */
  activeCount: NonNegativeInt,
  observedAt: Schema.String,
});
export type AwakesListResponse = typeof AwakesListResponse.Type;

export const AwakesCancelRequest = Schema.Struct({
  watchId: TrimmedNonEmptyString,
  /** Drops only the waiting wake, so an active watch goes on and later wakes still arrive. */
  wakeOnly: Schema.optionalKey(Schema.Boolean),
});
export type AwakesCancelRequest = typeof AwakesCancelRequest.Type;

export const AwakesCompleteRequest = Schema.Struct({ watchId: TrimmedNonEmptyString });
export type AwakesCompleteRequest = typeof AwakesCompleteRequest.Type;

export const AwakesRunRequest = Schema.Struct({ watchId: TrimmedNonEmptyString });
export type AwakesRunRequest = typeof AwakesRunRequest.Type;

export const AwakesMutationResponse = Schema.Struct({ watch: AwakesWatchRecord });
export type AwakesMutationResponse = typeof AwakesMutationResponse.Type;

export class AwakesWatchNotFoundError extends Schema.TaggedError<AwakesWatchNotFoundError>()(
  "AwakesWatchNotFoundError",
  { watchId: Schema.String },
  { httpApiStatus: 404 },
) {
  override get message(): string {
    return `No watch has id ${this.watchId}.`;
  }
}

export class AwakesWatchNotActiveError extends Schema.TaggedError<AwakesWatchNotActiveError>()(
  "AwakesWatchNotActiveError",
  { watchId: Schema.String, status: AwakesWatchStatus },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `Watch ${this.watchId} already ended (${this.status}).`;
  }
}

export class AwakesWakeNotWaitingError extends Schema.TaggedError<AwakesWakeNotWaitingError>()(
  "AwakesWakeNotWaitingError",
  { watchId: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `Watch ${this.watchId} has no wake waiting. It already ran or was dropped.`;
  }
}

export class AwakesWakeRefusedError extends Schema.TaggedError<AwakesWakeRefusedError>()(
  "AwakesWakeRefusedError",
  { watchId: Schema.String, problem: Schema.String },
  { httpApiStatus: 409 },
) {
  override get message(): string {
    return `The wake still waits. ${this.problem}`;
  }
}

const Command = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(AWAKES_LIMITS.maxCommandChars),
);
const Instruction = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(AWAKES_LIMITS.maxInstructionChars),
);
const Label = TrimmedNonEmptyString.check(Schema.isMaxLength(AWAKES_LIMITS.maxLabelChars));
const secondsUpTo = (maximumMs: number) =>
  Schema.Finite.check(
    Schema.isBetween({
      minimum: AWAKES_LIMITS.minIntervalMs / 1_000,
      maximum: maximumMs / 1_000,
    }),
  );
const IntervalSeconds = secondsUpTo(AWAKES_LIMITS.maxIntervalMs);
const TimeoutSeconds = secondsUpTo(AWAKES_LIMITS.maxDurationMs);
const CheckTimeoutSeconds = secondsUpTo(AWAKES_LIMITS.maxCheckTimeoutMs);

const AwakesMachineEntryAction = Schema.Union([
  Schema.Struct({ wake: Instruction }),
  Schema.Struct({ notify: Instruction }),
]);

const AwakesMachineState = Schema.Struct({
  /** Sensor name to target state, taken when that sensor exits 0. */
  on: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  after: Schema.optionalKey(Schema.Struct({ seconds: Schema.Finite, target: Schema.String })),
  entry: Schema.optionalKey(Schema.Array(AwakesMachineEntryAction)),
  final: Schema.optionalKey(Schema.Literal(true)),
});

/** The shape only; the server also checks that targets, sensors and a final state exist. */
export const AwakesMachineDefinition = Schema.Struct({
  initial: Schema.String,
  states: Schema.Record(Schema.String, AwakesMachineState),
  sensors: Schema.Record(
    Schema.String,
    Schema.Struct({ condition: Command, intervalSeconds: Schema.Finite }),
  ),
});
export type AwakesMachineDefinition = typeof AwakesMachineDefinition.Type;

/** What agents type, by the names that `until` has. A watch is saved and shown in milliseconds. */
export const AwakesArmUntilInput = Schema.Struct({
  action: Schema.Literal("start"),
  label: Label,
  condition: Command,
  cwd: Schema.optional(TrimmedNonEmptyString),
  intervalSeconds: Schema.optional(IntervalSeconds),
  checkTimeoutSeconds: Schema.optional(CheckTimeoutSeconds),
  timeoutSeconds: Schema.optional(TimeoutSeconds),
  wake: Schema.optional(Schema.Literals(["agent", "notify"])),
  instruction: Schema.optional(Instruction),
});

export const AwakesArmRepeatInput = Schema.Struct({
  action: Schema.Literal("repeat"),
  label: Label,
  /** The server holds this to `minRepeatIntervalMs`; one schema here keeps the advertised tool small. */
  intervalSeconds: IntervalSeconds,
  timeoutSeconds: TimeoutSeconds,
  instruction: Instruction,
  condition: Schema.optional(Command),
  cwd: Schema.optional(TrimmedNonEmptyString),
  checkTimeoutSeconds: Schema.optional(CheckTimeoutSeconds),
  immediate: Schema.optional(Schema.Boolean),
});

export const AwakesArmMachineInput = Schema.Struct({
  action: Schema.Literal("machine"),
  label: Label,
  definition: AwakesMachineDefinition,
  cwd: Schema.optional(TrimmedNonEmptyString),
  checkTimeoutSeconds: Schema.optional(CheckTimeoutSeconds),
  timeoutSeconds: Schema.optional(TimeoutSeconds),
});

export const AwakesArmInput = Schema.Union([
  AwakesArmUntilInput,
  AwakesArmRepeatInput,
  AwakesArmMachineInput,
]);
export type AwakesArmInput = typeof AwakesArmInput.Type;
