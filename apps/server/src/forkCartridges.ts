import * as Layer from "effect/Layer";

import * as AwakesHttp from "./awakes/http.ts";
import * as DecisionInbox from "./decisionInbox.ts";
import * as HomeSummary from "./homeSummary.ts";
import * as Portfolio from "./portfolio.ts";
import * as ProcessRunner from "./processRunner.ts";

// Provide above orchestration so DecisionInbox resolves optional ThreadManagementService once.
export const layerServices = Layer.mergeAll(
  HomeSummary.layer,
  DecisionInbox.layer.pipe(Layer.provide(ProcessRunner.layer)),
  Portfolio.layer,
);

export const layerHttp = Layer.mergeAll(
  HomeSummary.layerHttp,
  AwakesHttp.layer,
  DecisionInbox.layerHttp,
  Portfolio.layerHttp,
);
