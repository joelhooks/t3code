import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";

const decodeRepository = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ private: Schema.Boolean })),
);
const decodeFile = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal("file"),
      encoding: Schema.Literal("base64"),
      content: Schema.String,
    }),
  ),
);

const decodeRef = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ object: Schema.Struct({ sha: Schema.String }) })),
);

const pathOf = (...segments: ReadonlyArray<string>) =>
  segments
    .flatMap((part) => part.split("/"))
    .map(encodeURIComponent)
    .join("/");

/** What GitHub itself says about a repository an agent is about to push to. */
export const make = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  return {
    isPrivate: Effect.fn("GitHubDriver.isPrivate")(
      function* (host: string, repository: string) {
        const response = yield* api.rest({
          host,
          operation: "readRepositoryVisibility",
          path: `repos/${pathOf(repository)}`,
          allowReserve: true,
        });
        return Option.exists(decodeRepository(response.body), (answer) => answer.private);
      },
      Effect.orElseSucceed(() => false),
    ),
    branchHead: Effect.fn("GitHubDriver.branchHead")(function* (input: {
      readonly host: string;
      readonly repository: string;
      readonly branch: string;
    }) {
      const context = { host: input.host, operation: "readBranchHead" };
      const response = yield* api
        .rest({
          ...context,
          path: `repos/${pathOf(input.repository)}/git/ref/heads/${pathOf(input.branch)}`,
          allowReserve: true,
        })
        .pipe(Effect.catchTags({ GitHubApiNotFoundError: () => Effect.succeed(null) }));
      if (response === null) return null;
      const ref = decodeRef(response.body);
      if (Option.isNone(ref)) {
        return yield* new GitHubRequestPolicy.GitHubApiResponseError({
          ...context,
          status: response.status,
        });
      }
      return ref.value.object.sha;
    }),
    readFile: Effect.fn("GitHubDriver.readFile")(function* (input: {
      readonly host: string;
      readonly repository: string;
      readonly path: string;
      readonly ref: string;
    }) {
      const context = { host: input.host, operation: "readRepositoryFile" };
      const response = yield* api
        .rest({
          ...context,
          path: `repos/${pathOf(input.repository)}/contents/${pathOf(input.path)}?ref=${encodeURIComponent(input.ref)}`,
          allowReserve: true,
        })
        .pipe(Effect.catchTags({ GitHubApiNotFoundError: () => Effect.succeed(null) }));
      if (response === null) return null;
      const text = Option.flatMap(decodeFile(response.body), ({ content }) =>
        Result.getSuccess(Base64.decodeString(content.replace(/\s/g, ""))),
      );
      if (Option.isNone(text)) {
        return yield* new GitHubRequestPolicy.GitHubApiResponseError({
          ...context,
          status: response.status,
        });
      }
      return text.value;
    }),
  };
});
