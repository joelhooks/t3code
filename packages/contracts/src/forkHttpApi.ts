import * as Schema from "effect/Schema";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";

import {
  AwakesCancelRequest,
  AwakesCompleteRequest,
  AwakesListRequest,
  AwakesListResponse,
  AwakesMutationResponse,
  AwakesRunRequest,
  AwakesWakeNotWaitingError,
  AwakesWakeRefusedError,
  AwakesWatchNotActiveError,
  AwakesWatchNotFoundError,
} from "./awakes.ts";
import {
  DecisionInboxAnswerRequest,
  DecisionInboxAnswerResponse,
  DecisionInboxDeferRequest,
  DecisionInboxDeferResponse,
  DecisionInboxListResponse,
  DecisionInboxSleepRequest,
  DecisionInboxSleepResponse,
  DecisionInboxUndoRequest,
  DecisionInboxUndoResponse,
} from "./decisionInbox.ts";
import {
  EnvironmentHttpForbiddenError,
  EnvironmentScopeRequiredError,
} from "./environmentConnectHttp.ts";
import type {
  EnvironmentAuthenticatedAuth,
  EnvironmentInternalError,
  EnvironmentRequestInvalidError,
  EnvironmentResourceNotFoundError,
} from "./environmentHttp.ts";
import { PortfolioSnapshotResponse } from "./portfolio.ts";

export const ForkEnvironmentRequestInvalidReasons = [
  "decision_inbox_not_configured",
  "decision_closed",
  "decision_answer_invalid",
  "decision_defer_invalid",
  "decision_specifics_hash_required",
  "decision_specifics_hash_mismatch",
  "decision_specifics_unhashable",
  "decision_undo_too_late",
  "decision_undo_unsupported",
] as const;

export const ForkEnvironmentInternalErrorReasons = ["decision_inbox_unavailable"] as const;

export const ForkEnvironmentResourceNotFoundReasons = ["decision_not_found"] as const;

export const HomeSummaryCounts = Schema.Struct({
  urgent: Schema.optionalKey(Schema.Number),
  pendingApprovals: Schema.optionalKey(Schema.Number),
  waiting: Schema.optionalKey(Schema.Number),
  running: Schema.optionalKey(Schema.Number),
});
export type HomeSummaryCounts = typeof HomeSummaryCounts.Type;

export const HomeSummaryResponse = Schema.Struct({
  summary: Schema.NullOr(Schema.String),
  observedAt: Schema.NullOr(Schema.String),
  stale: Schema.Boolean,
  counts: Schema.optionalKey(HomeSummaryCounts),
});
export type HomeSummaryResponse = typeof HomeSummaryResponse.Type;

const OptionalBearerHeaders = Schema.Struct({
  authorization: Schema.optionalKey(Schema.String),
  dpop: Schema.optionalKey(Schema.String),
});

// Passed at registration time so environmentHttp.ts and forkHttpApi.ts avoid a runtime import cycle.
export function makeForkEnvironmentHttpApi(shared: {
  readonly auth: typeof EnvironmentAuthenticatedAuth;
  readonly internalError: typeof EnvironmentInternalError;
  readonly requestInvalidError: typeof EnvironmentRequestInvalidError;
  readonly resourceNotFoundError: typeof EnvironmentResourceNotFoundError;
}) {
  const scopedOperationErrors = [EnvironmentScopeRequiredError, shared.internalError] as const;
  const decisionInboxMutationErrors = [
    shared.requestInvalidError,
    shared.resourceNotFoundError,
    ...scopedOperationErrors,
  ] as const;
  const awakesMutationErrors = [
    AwakesWatchNotFoundError,
    AwakesWatchNotActiveError,
    AwakesWakeNotWaitingError,
    ...scopedOperationErrors,
  ] as const;

  const homeSummaryGroup = HttpApiGroup.make("homeSummary").add(
    HttpApiEndpoint.get("get", "/api/home-summary", {
      headers: OptionalBearerHeaders,
      success: HomeSummaryResponse,
      error: scopedOperationErrors,
    }).middleware(shared.auth),
  );

  const awakesGroup = HttpApiGroup.make("awakes")
    .add(
      HttpApiEndpoint.get("list", "/api/awakes", {
        headers: OptionalBearerHeaders,
        query: AwakesListRequest,
        success: AwakesListResponse,
        error: scopedOperationErrors,
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("cancel", "/api/awakes/cancel", {
        headers: OptionalBearerHeaders,
        payload: AwakesCancelRequest,
        success: AwakesMutationResponse,
        error: awakesMutationErrors,
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("run", "/api/awakes/run", {
        headers: OptionalBearerHeaders,
        payload: AwakesRunRequest,
        success: AwakesMutationResponse,
        error: [
          AwakesWatchNotFoundError,
          AwakesWakeNotWaitingError,
          AwakesWakeRefusedError,
          ...scopedOperationErrors,
        ],
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("complete", "/api/awakes/complete", {
        headers: OptionalBearerHeaders,
        payload: AwakesCompleteRequest,
        success: AwakesMutationResponse,
        error: awakesMutationErrors,
      }).middleware(shared.auth),
    );

  const decisionInboxGroup = HttpApiGroup.make("decisionInbox")
    .add(
      HttpApiEndpoint.get("list", "/api/decision-inbox", {
        headers: OptionalBearerHeaders,
        success: DecisionInboxListResponse,
        error: scopedOperationErrors,
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("answer", "/api/decision-inbox/answer", {
        headers: OptionalBearerHeaders,
        payload: DecisionInboxAnswerRequest,
        success: DecisionInboxAnswerResponse,
        error: [...decisionInboxMutationErrors, EnvironmentHttpForbiddenError],
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("defer", "/api/decision-inbox/defer", {
        headers: OptionalBearerHeaders,
        payload: DecisionInboxDeferRequest,
        success: DecisionInboxDeferResponse,
        error: decisionInboxMutationErrors,
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("undo", "/api/decision-inbox/undo", {
        headers: OptionalBearerHeaders,
        payload: DecisionInboxUndoRequest,
        success: DecisionInboxUndoResponse,
        error: [...decisionInboxMutationErrors, EnvironmentHttpForbiddenError],
      }).middleware(shared.auth),
    )
    .add(
      HttpApiEndpoint.post("sleep", "/api/decision-inbox/sleep", {
        headers: OptionalBearerHeaders,
        payload: DecisionInboxSleepRequest,
        success: DecisionInboxSleepResponse,
        error: decisionInboxMutationErrors,
      }).middleware(shared.auth),
    );

  const portfolioGroup = HttpApiGroup.make("portfolio").add(
    HttpApiEndpoint.get("get", "/api/portfolio", {
      headers: OptionalBearerHeaders,
      success: PortfolioSnapshotResponse,
      error: scopedOperationErrors,
    }).middleware(shared.auth),
  );

  return HttpApi.make("forkEnvironment").add(
    homeSummaryGroup,
    awakesGroup,
    decisionInboxGroup,
    portfolioGroup,
  );
}
