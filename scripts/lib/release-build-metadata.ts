// oxlint-disable effecttsgo/node-builtin-import -- Vite needs synchronous build metadata before the Effect runtime exists.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { isRatcodeReleaseVersion } from "@t3tools/shared/cliRelease";

function parseUpstreamBaseSha(value: string | undefined, source: string) {
  const sha = value?.trim();
  if (!sha) return undefined;
  if (!/^[0-9a-f]{7,40}$/i.test(sha) || /^0+$/.test(sha)) {
    throw new Error(
      `Invalid ${source}. Expected a nonzero upstream Git SHA of 7 to 40 hexadecimal characters.`,
    );
  }
  return sha.toLowerCase();
}

export function resolveUpstreamBaseSha(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitSha?: string,
): string | null {
  const flag = parseUpstreamBaseSha(explicitSha, "--upstream-base-sha");
  const supplied = parseUpstreamBaseSha(env.T3CODE_UPSTREAM_BASE_SHA, "T3CODE_UPSTREAM_BASE_SHA");
  if (flag !== undefined) return flag;
  if (supplied !== undefined) return supplied;
  const result = NodeChildProcess.spawnSync("git", ["merge-base", "HEAD", "upstream/main"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const sha = result.stdout?.trim();
  return result.status === 0 && sha && /^[0-9a-f]{40}$/i.test(sha) && !/^0+$/.test(sha)
    ? sha.toLowerCase()
    : null;
}

export function resolveServerMigrationHead(repoRoot: string): number {
  const directory = NodePath.join(repoRoot, "apps/server/src/persistence/Migrations");
  const ids = NodeFS.readdirSync(directory).flatMap((name) => {
    const id = /^(\d+)_\w+\.ts$/.exec(name)?.[1];
    return id === undefined ? [] : [Number(id)];
  });
  return Math.max(0, ...ids);
}

export function resolveReleaseBuildMetadata(
  repoRoot: string,
  input: { readonly version: string; readonly upstreamBaseSha?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
) {
  const upstreamBaseSha = resolveUpstreamBaseSha(repoRoot, env, input.upstreamBaseSha);
  if (upstreamBaseSha === null && isRatcodeReleaseVersion(input.version)) {
    throw new Error(
      `Ratcode ${input.version} requires an upstream base SHA. Fetch upstream/main or supply --upstream-base-sha or T3CODE_UPSTREAM_BASE_SHA.`,
    );
  }
  return {
    version: input.version,
    upstreamBaseSha,
    databaseMigration: resolveServerMigrationHead(repoRoot),
  };
}

// SEA stores the bundle's raw assets, so cross-builds can verify the manifest without executing it.
export function cliReleaseMetadataAsset(metadata: ReturnType<typeof resolveReleaseBuildMetadata>) {
  const { version, upstreamBaseSha, databaseMigration } = metadata;
  return `// t3code-release ${JSON.stringify({ version, upstreamBaseSha, databaseMigration })}\n`;
}
