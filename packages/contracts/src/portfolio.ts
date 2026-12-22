import * as Schema from "effect/Schema";

const OptionalNullableString = Schema.optionalKey(Schema.NullOr(Schema.String));
const OptionalNullableNumber = Schema.optionalKey(Schema.NullOr(Schema.Number));

export const PortfolioMilestoneStatus = Schema.Literals([
  "done",
  "in_progress",
  "queued",
  "blocked",
]);
export type PortfolioMilestoneStatus = typeof PortfolioMilestoneStatus.Type;

export const PortfolioWorkstreamStatus = Schema.Literals(["active", "blocked", "paused", "done"]);
export type PortfolioWorkstreamStatus = typeof PortfolioWorkstreamStatus.Type;

export const PortfolioMilestone = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: PortfolioMilestoneStatus,
  estLeft: OptionalNullableString,
  basis: OptionalNullableString,
});
export type PortfolioMilestone = typeof PortfolioMilestone.Type;

export const PortfolioManagerLink = Schema.Struct({
  label: Schema.String,
  threadId: OptionalNullableString,
  environmentId: OptionalNullableString,
});
export type PortfolioManagerLink = typeof PortfolioManagerLink.Type;

export const PortfolioModelShare = Schema.Struct({
  model: Schema.String,
  percent: Schema.Number,
});
export type PortfolioModelShare = typeof PortfolioModelShare.Type;

export const PortfolioWorkstream = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  priority: OptionalNullableNumber,
  status: PortfolioWorkstreamStatus,
  goal: OptionalNullableString,
  finishLine: OptionalNullableString,
  runningCount: Schema.Number,
  openCount: Schema.Number,
  activeWatchesCount: Schema.optionalKey(Schema.Number),
  managers: Schema.Array(PortfolioManagerLink),
  progressPercent: OptionalNullableNumber,
  etaLabel: OptionalNullableString,
  /** Daily totals, oldest first. */
  shipped7d: Schema.Array(Schema.Number),
  shipped7dTotal: Schema.optionalKey(Schema.Number),
  agentHours7d: OptionalNullableNumber,
  modelMix: Schema.Array(PortfolioModelShare),
  quotaSharePercent: OptionalNullableNumber,
  milestones: Schema.Array(PortfolioMilestone),
  updatedAt: OptionalNullableString,
});
export type PortfolioWorkstream = typeof PortfolioWorkstream.Type;

export const PortfolioQuotaProvider = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  percentLeft: Schema.Number,
  resetsAt: OptionalNullableString,
  resetsInLabel: OptionalNullableString,
  /** Burn relative to the rate that lasts exactly until the reset; 1 is on budget. */
  paceMultiplier: OptionalNullableNumber,
  /** Evenly spaced samples over the last six hours, oldest first. */
  burn6h: Schema.Array(Schema.Number),
  emptyInLabel: OptionalNullableString,
  /** Whether the remaining quota lasts until the reset at the current burn. */
  clearsReset: Schema.Boolean,
  seatsCount: OptionalNullableNumber,
  bonusNote: OptionalNullableString,
});
export type PortfolioQuotaProvider = typeof PortfolioQuotaProvider.Type;

export const PortfolioSnapshotResponse = Schema.Struct({
  workstreams: Schema.Array(PortfolioWorkstream),
  providers: Schema.Array(PortfolioQuotaProvider),
  observedAt: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
  headline: OptionalNullableString,
});
export type PortfolioSnapshotResponse = typeof PortfolioSnapshotResponse.Type;
