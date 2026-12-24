import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Redacted from "effect/Redacted";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { isAgentGitHubSet } from "./AgentGitHubCredentials.ts";
import { SourceControlDrivers } from "./builtInDrivers.ts";

/** What the forge of a checkout adds to the environment of the agents working in it. */
export class AgentSourceControlEnvironment extends Context.Service<
  AgentSourceControlEnvironment,
  {
    readonly forCheckout: (
      cwd: string,
    ) => Effect.Effect<Readonly<Record<string, Redacted.Redacted<string>>>>;
  }
>()("t3/sourceControl/AgentSourceControlEnvironment") {}

const NONE: Readonly<Record<string, Redacted.Redacted<string>>> = {};
const none = AgentSourceControlEnvironment.of({
  forCheckout: Effect.fn("AgentSourceControlEnvironment.none")(function* () {
    return yield* Effect.succeed(NONE);
  }),
});

// Runtimes without source control, such as the CLI's, build the orchestration runtime too, so
// both services are optional here rather than requirements every such runtime must satisfy.
export const layer = Layer.effect(
  AgentSourceControlEnvironment,
  Effect.gen(function* () {
    const identities = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const drivers = yield* Effect.serviceOption(SourceControlDrivers);
    if (Option.isNone(identities) || Option.isNone(drivers)) {
      return none;
    }
    const actsAsApp = isAgentGitHubSet(yield* HostProcess.Environment);
    let saidSo = false;
    return AgentSourceControlEnvironment.of({
      forCheckout: Effect.fn("AgentSourceControlEnvironment.forCheckout")(function* (cwd) {
        // A checkout whose repository cannot be read gets nothing from its forge.
        const identity = yield* identities.value
          .resolve(cwd)
          .pipe(Effect.orElseSucceed(() => null));
        if (identity?.provider === undefined) return NONE;
        const driver = yield* drivers.value.get(identity.provider);
        if (driver?.agentEnvironment === undefined) return NONE;
        const environment = yield* driver.agentEnvironment(cwd);
        // Agents act on GitHub as its app here, which a person's token in their shell would undo.
        if (!actsAsApp || environment["GH_TOKEN"] === undefined) return environment;
        if (!saidSo) {
          saidSo = true;
          yield* Effect.logInfo(
            "Agents act on GitHub as its app, so the login chosen in Settings is not put in their shells",
          );
        }
        const { GH_TOKEN: _, ...rest } = environment;
        return rest;
      }),
    });
  }),
);

/** For runtimes without source control, such as tests and the CLI. */
export const layerNone = Layer.succeed(AgentSourceControlEnvironment, none);
