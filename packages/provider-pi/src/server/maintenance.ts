import { ProviderDriverKind } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
  type ProviderMaintenanceResolutionContext,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { piHome } from "./usage.ts";

const DRIVER_KIND = ProviderDriverKind.make("pi");
const NPM_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

const decodePiGlobalSettings = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ selfUpdateCommand: Schema.optional(Schema.Array(Schema.String)) }),
  ),
);

// Pi runs PI_SELF_UPDATE_COMMAND or the global `selfUpdateCommand` setting for any install.
const hasConfiguredSelfUpdateCommand = Effect.fn("PiMaintenance.hasConfiguredSelfUpdateCommand")(
  function* (context: ProviderMaintenanceResolutionContext) {
    if (context.env.PI_SELF_UPDATE_COMMAND?.trim()) return true;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = piHome(context.env, yield* HostProcess.HomeDirectory, context.platform);
    const agentDir = context.env.PI_CODING_AGENT_DIR
      ? expandHomePath(context.env.PI_CODING_AGENT_DIR, home)
      : path.join(home, ".pi", "agent");
    const settings = yield* fileSystem
      .readFileString(path.join(agentDir, "settings.json"))
      .pipe(Effect.orElseSucceed(() => ""));
    const command = Option.getOrUndefined(decodePiGlobalSettings(settings))?.selfUpdateCommand;
    return (command?.length ?? 0) > 0;
  },
);

const resolvePiProviderMaintenance = Effect.fn("resolvePiProviderMaintenance")(function* (
  context: ProviderMaintenanceResolutionContext | null,
) {
  // An installer may own the executable without owning the user's Pi distribution.
  if (!context || !(yield* hasConfiguredSelfUpdateCommand(context))) {
    return makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: NPM_PACKAGE_NAME,
      ...(context ? { installPath: context.realCommandPath } : {}),
    });
  }
  return makeProviderMaintenanceCapabilities({
    provider: DRIVER_KIND,
    packageName: NPM_PACKAGE_NAME,
    updateExecutable: context.resolvedCommandPath,
    updateArgs: ["update", "--self"],
    updateLockKey: `${DRIVER_KIND}-native`,
    env: context.env,
    platform: context.platform,
  });
});

export const PiMaintenanceResolver: ProviderMaintenanceCapabilitiesResolver = {
  resolve: resolvePiProviderMaintenance,
};
