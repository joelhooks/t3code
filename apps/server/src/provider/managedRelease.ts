import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { readProviderUpdateCommandOverride } from "@t3tools/provider-core/server/maintenanceResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

// The installer is shared across instances. Only a setup request carries an instance environment.
export const ManagedInstallEnvironment = Context.Reference<
  { readonly env: NodeJS.ProcessEnv; readonly hostEnv: NodeJS.ProcessEnv } | undefined
>("t3/provider/ManagedInstallEnvironment", { defaultValue: () => undefined });

export const managedUpdateOverride = Effect.fn("managedUpdateOverride")(function* (
  driver: ProviderDriverKind,
  hostEnv: NodeJS.ProcessEnv,
) {
  const route = yield* ManagedInstallEnvironment;
  return readProviderUpdateCommandOverride(
    driver,
    route?.env ?? (yield* HostProcess.Environment),
    route?.hostEnv ?? hostEnv,
  );
});

// A non-semver installed version counts any other release as an update.
const isNewer = (candidate: string, current: string) =>
  parseSemver(candidate) && parseSemver(current)
    ? compareSemverVersions(candidate, current) > 0
    : candidate !== current;

/**
 * Picks the release a managed installation's `start` downloads. A fresh install
 * gets T3 Code's pinned release; an existing one moves to the newest known
 * release above it. Null means nothing newer is known, so `start` re-checks the
 * installed runtime instead of downgrading it.
 */
export function selectManagedRelease<Release extends { readonly version: string }>(
  installedVersion: string | null,
  pinned: Release | null,
  upstream: Release | null,
): Release | null {
  if (installedVersion === null) return pinned;
  let selected: Release | null = null;
  for (const candidate of [pinned, upstream]) {
    if (candidate && isNewer(candidate.version, selected?.version ?? installedVersion)) {
      selected = candidate;
    }
  }
  return selected;
}
